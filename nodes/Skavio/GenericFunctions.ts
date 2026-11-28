import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestMethods,
	IHttpRequestOptions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError, sleep } from 'n8n-workflow';

// Lets Skavio count API usage per channel (see the channel report in skavio-web-utilities).
export const USER_AGENT = 'skavio-n8n-node/0.1.0';
const UTM = 'utm_source=n8n&utm_medium=community_node';

export interface InputFile {
	name: string;
	data: Buffer;
	contentType: string;
}

export interface ResultFile {
	name: string;
	sizeBytes?: number;
	data?: Buffer;
}

export interface OperationResult {
	json: IDataObject;
	files: ResultFile[];
}

interface FullResponse {
	statusCode: number;
	headers: IDataObject;
	body: unknown;
}

export async function getBaseUrl(this: IExecuteFunctions): Promise<string> {
	const credentials = await this.getCredentials('skavioApi');
	const base = String(credentials.baseUrl || 'https://getskavio.com').replace(/\/+$/, '');
	let url: URL;
	try {
		url = new URL(base);
	} catch {
		throw new NodeOperationError(this.getNode(), `The Base URL "${base}" in the Skavio credential is not a valid URL`);
	}
	const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if (url.protocol !== 'https:' && !local) {
		throw new NodeOperationError(this.getNode(), 'The Base URL in the Skavio credential must start with https://');
	}
	return base;
}

function parseBody(body: unknown): IDataObject {
	if (body === undefined || body === null || body === '') return {};
	if (Buffer.isBuffer(body)) return parseBody(body.toString('utf8'));
	if (typeof body === 'string') {
		try {
			return JSON.parse(body) as IDataObject;
		} catch {
			return { raw: body.slice(0, 500) };
		}
	}
	return body as IDataObject;
}

async function send(this: IExecuteFunctions, options: IHttpRequestOptions): Promise<FullResponse> {
	// 429/503: wait (Retry-After) and repeat. Safe for job creation because it carries an Idempotency-Key.
	for (let attempt = 0; ; attempt++) {
		const response = (await this.helpers.httpRequestWithAuthentication.call(this, 'skavioApi', {
			...options,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
		})) as FullResponse;
		if (![429, 503].includes(response.statusCode) || attempt >= 4) return response;
		const retryAfter = Number(response.headers['retry-after']);
		await sleep(Math.min(30000, retryAfter > 0 ? retryAfter * 1000 : 5000 * 2 ** attempt));
	}
}

function apiError(
	ctx: IExecuteFunctions,
	statusCode: number,
	data: IDataObject,
	method: string,
	path: string,
	itemIndex: number,
): NodeApiError {
	const d = data as Record<string, IDataObject | string | undefined> & { detail?: IDataObject | string; error?: IDataObject | string };
	const pick = (v: IDataObject | string | undefined) => (typeof v === 'object' && v !== null ? (v.message ?? v) : v);
	const detail = pick(d.detail) ?? pick(d.error) ?? d.message ?? d.raw ?? '';
	const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
	const hints: Record<number, string> = {
		401: 'Check the API key in the Skavio credential',
		402: `Top up credits at https://getskavio.com/pricing/?${UTM}`,
		429: 'Too many requests for this API key, try again in a minute',
	};
	return new NodeApiError(ctx.getNode(), data as JsonObject, {
		message: `Skavio API ${method} ${path} returned ${statusCode}${text ? `: ${text}` : ''}`,
		description: hints[statusCode],
		httpCode: String(statusCode),
		itemIndex,
	});
}

export async function apiRequest(
	this: IExecuteFunctions,
	method: IHttpRequestMethods,
	path: string,
	itemIndex: number,
	extra: { body?: IDataObject | Buffer; headers?: IDataObject } = {},
): Promise<IDataObject> {
	const base = await getBaseUrl.call(this);
	const isJson = extra.body !== undefined && !Buffer.isBuffer(extra.body);
	const response = await send.call(this, {
		method,
		url: base + path,
		headers: {
			'User-Agent': USER_AGENT,
			...(isJson ? { 'Content-Type': 'application/json' } : {}),
			...extra.headers,
		},
		body: extra.body,
		json: isJson ? true : undefined,
	});
	const data = parseBody(response.body);
	if (response.statusCode >= 400) throw apiError(this, response.statusCode, data, method, path, itemIndex);
	return data;
}

/** multipart/form-data body built by hand: verified community nodes may not have runtime dependencies. */
export function multipartBody(files: InputFile[]): { body: Buffer; contentType: string } {
	const boundary = `----skavio${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
	const safe = (value: string) => value.replace(/["\r\n\\]/g, '_');
	const chunks: Buffer[] = [];
	for (const file of files) {
		chunks.push(
			Buffer.from(
				`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${safe(file.name)}"\r\n` +
					`Content-Type: ${safe(file.contentType || 'application/octet-stream')}\r\n\r\n`,
			),
			file.data,
			Buffer.from('\r\n'),
		);
	}
	chunks.push(Buffer.from(`--${boundary}--\r\n`));
	return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

export async function download(this: IExecuteFunctions, path: string, itemIndex: number): Promise<Buffer> {
	const base = await getBaseUrl.call(this);
	const response = await send.call(this, {
		method: 'GET',
		url: base + path,
		headers: { 'User-Agent': USER_AGENT },
		disableFollowRedirect: true,
		encoding: 'arraybuffer',
	});
	if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
		// Signed storage URL: fetched WITHOUT the API key.
		const signed = new URL(String(response.headers.location), base).toString();
		const file = (await this.helpers.httpRequest({
			method: 'GET',
			url: signed,
			headers: { 'User-Agent': USER_AGENT },
			encoding: 'arraybuffer',
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
		})) as FullResponse;
		if (file.statusCode >= 400) {
			throw new NodeOperationError(this.getNode(), `Downloading the result file returned ${file.statusCode}`, {
				itemIndex,
			});
		}
		return Buffer.from(file.body as ArrayBuffer);
	}
	if (response.statusCode >= 400) {
		throw apiError(this, response.statusCode, parseBody(response.body), 'GET', path, itemIndex);
	}
	return Buffer.from(response.body as ArrayBuffer);
}

export interface RunSettings {
	waitForCompletion: boolean;
	maxWaitMinutes: number;
	downloadFiles: boolean;
	deleteAfter: boolean;
	idempotencyKey: string;
}

export async function collectResult(
	this: IExecuteFunctions,
	job: IDataObject,
	downloadFiles: boolean,
	itemIndex: number,
): Promise<OperationResult> {
	const result = (job.result as IDataObject | null) || {};
	const meta = ((result.files as IDataObject[]) || []).map((f) => ({
		name: String(f.name),
		sizeBytes: f.size_bytes as number | undefined,
		path: String(f.download_path),
	}));
	const files: ResultFile[] = [];
	for (const f of meta) {
		files.push({
			name: f.name,
			sizeBytes: f.sizeBytes,
			data: downloadFiles ? await download.call(this, f.path, itemIndex) : undefined,
		});
	}
	const json: IDataObject = {
		job_id: job.id,
		status: job.status,
		charged_credits: job.charged_credits,
		files: files.map((f) => ({ name: f.name, size_bytes: f.sizeBytes })),
	};
	const dataJson = files.find((f) => f.name === 'data.json' && f.data);
	if (dataJson?.data) {
		const parsed = parseBody(dataJson.data);
		json.data = parsed;
		const documents = (parsed.documents as IDataObject[]) || [];
		const first = documents[0]?.data as IDataObject | undefined;
		if (first) {
			// Flat fields for easy mapping, without the evidence block.
			const fields = { ...first };
			delete fields.evidence;
			json.fields = fields;
		}
	}
	const text = files.find((f) => /\.(txt|srt)$/i.test(f.name) && f.data);
	if (text?.data) json.text = text.data.toString('utf8');
	return { json, files };
}

export async function runOperation(
	this: IExecuteFunctions,
	itemIndex: number,
	inputFiles: InputFile[],
	spec: IDataObject,
	settings: RunSettings,
): Promise<OperationResult> {
	const { body, contentType } = multipartBody(inputFiles);
	const uploaded = await apiRequest.call(this, 'POST', '/v1/uploads', itemIndex, {
		body,
		headers: { 'Content-Type': contentType },
	});
	const uploadIds = ((uploaded.uploads as IDataObject[]) || []).map((u) => String(u.id));
	if (uploadIds.length !== inputFiles.length) {
		throw new NodeOperationError(this.getNode(), 'Skavio did not accept all input files', { itemIndex });
	}
	const request = { ...spec, upload_ids: uploadIds };
	const estimate = await apiRequest.call(this, 'POST', '/v1/estimate', itemIndex, { body: request });
	const credits = Math.max(1, Number(estimate.estimated_credits || estimate.reservation_required || 1));
	const idempotencyKey = (
		settings.idempotencyKey || `n8n-node-${String(spec.operation)}-${uploadIds.join('-')}`
	).slice(0, 120);
	let job = await apiRequest.call(this, 'POST', '/v1/jobs', itemIndex, {
		body: { ...request, max_credits: credits },
		headers: { 'Idempotency-Key': idempotencyKey },
	});
	if (!settings.waitForCompletion) {
		return { json: { job_id: job.id, status: job.status, estimated_credits: credits }, files: [] };
	}
	const deadline = Date.now() + Math.max(1, settings.maxWaitMinutes) * 60000;
	let wait = 3000;
	while (!['completed', 'failed', 'cancelled'].includes(String(job.status))) {
		if (Date.now() > deadline) {
			return {
				json: {
					job_id: job.id,
					status: job.status,
					estimated_credits: credits,
					message: 'Still processing. Fetch the result later with Job → Get Result and this job ID.',
				},
				files: [],
			};
		}
		await sleep(wait);
		wait = Math.min(Math.round(wait * 1.5), 15000);
		job = await apiRequest.call(this, 'GET', `/v1/jobs/${job.id}`, itemIndex);
	}
	if (job.status !== 'completed') {
		const reason = (job.error as IDataObject | undefined)?.message ?? JSON.stringify(job.error ?? '');
		throw new NodeOperationError(this.getNode(), `Skavio job ${job.id} ended as ${job.status}: ${reason}`, {
			itemIndex,
			description: 'Credits reserved for a job that does not complete are released',
		});
	}
	const out = await collectResult.call(this, job, settings.downloadFiles, itemIndex);
	out.json.estimated_credits = credits;
	if (settings.deleteAfter && settings.downloadFiles) {
		// Results are already downloaded; remove them and the sources from Skavio storage.
		await apiRequest.call(this, 'DELETE', `/v1/jobs/${job.id}`, itemIndex).catch(() => undefined);
		for (const id of uploadIds) {
			await apiRequest.call(this, 'DELETE', `/v1/uploads/${id}`, itemIndex).catch(() => undefined);
		}
	}
	return out;
}

const MIME: Record<string, string> = {
	pdf: 'application/pdf',
	docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
	xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
	csv: 'text/csv',
	json: 'application/json',
	txt: 'text/plain',
	srt: 'application/x-subrip',
	webp: 'image/webp',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	png: 'image/png',
};

export function mimeFor(name: string): string {
	return MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}
