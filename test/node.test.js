'use strict';
// Offline tests of the built node (dist/) against test/mock_skavio.js. No key, no network.
// The IExecuteFunctions stand-in implements only what the node uses, with n8n's semantics for
// returnFullResponse / ignoreHttpStatusErrors / disableFollowRedirect / encoding: 'arraybuffer'.
// Run: npm test   (builds first)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mock = require('./mock_skavio');
const { Skavio } = require('../dist/nodes/Skavio/Skavio.node.js');
const { SkavioApi } = require('../dist/credentials/SkavioApi.credentials.js');

const shared = path.join(__dirname, '..', '..', 'test', 'zapier_mock_skavio.js');

async function n8nRequest(opts, auth) {
	const headers = { ...(opts.headers || {}) };
	if (auth) headers.Authorization = `Bearer ${auth}`;
	let body = opts.body;
	if (body !== undefined && !Buffer.isBuffer(body) && typeof body === 'object') body = JSON.stringify(body);
	const res = await fetch(opts.url, {
		method: opts.method || 'GET',
		headers,
		body,
		redirect: opts.disableFollowRedirect ? 'manual' : 'follow',
	});
	const buf = Buffer.from(await res.arrayBuffer());
	let parsed = buf;
	if (opts.encoding !== 'arraybuffer') {
		const text = buf.toString('utf8');
		parsed = (res.headers.get('content-type') || '').includes('json') && text ? JSON.parse(text) : text;
	}
	if (!opts.ignoreHttpStatusErrors && res.status >= 400) throw new Error(`HTTP ${res.status}`);
	if (!opts.returnFullResponse) return parsed;
	return { statusCode: res.status, headers: Object.fromEntries(res.headers.entries()), body: parsed };
}

function context({ items, params, creds, continueOnFail = false }) {
	const node = { name: 'Skavio', type: 'n8n-nodes-skavio.skavio', typeVersion: 1, parameters: params };
	const ctx = {
		getInputData: () => items,
		getNode: () => node,
		continueOnFail: () => continueOnFail,
		getCredentials: async () => creds,
		// Like n8n: an unset parameter resolves to the default of the property that is visible for these params.
		getNodeParameter: (name, _i, fallback) => {
			if (name in params) return params[name];
			const visible = (p) => Object.entries(p.displayOptions?.show || {}).every(([k, v]) => v.includes(params[k]))
				&& !Object.entries(p.displayOptions?.hide || {}).some(([k, v]) => v.includes(params[k]));
			const prop = new Skavio().description.properties.find((p) => p.name === name && visible(p));
			return prop ? prop.default : fallback;
		},
		helpers: {
			httpRequestWithAuthentication: async (type, opts) => {
				assert.equal(type, 'skavioApi');
				return n8nRequest(opts, creds.apiKey);
			},
			httpRequest: async (opts) => n8nRequest(opts),
			assertBinaryData: (i, name) => {
				const b = items[i].binary?.[name];
				if (!b) throw new Error(`This operation expects the node's input data to contain a binary file '${name}'`);
				return b;
			},
			getBinaryDataBuffer: async (i, name) => Buffer.from(items[i].binary[name].data, 'base64'),
			prepareBinaryData: async (buf, fileName, mimeType) => ({ data: buf.toString('base64'), fileName, mimeType }),
		},
	};
	return ctx;
}

const file = (name, mimeType = 'application/pdf') => ({
	data: Buffer.from(`SYNTHETIC INPUT ${name}`).toString('base64'),
	fileName: name,
	mimeType,
});

let m;
const node = new Skavio();
const creds = () => ({ apiKey: mock.KEY, baseUrl: m.api });
const run = (params, binary = { data: file('invoice.pdf') }, extra = {}) =>
	node.execute.call(context({ items: [{ json: {}, binary }], params, creds: creds(), ...extra })).then((r) => r[0]);

test.before(async () => {
	m = await mock.start();
});
test.after(() => m.close());

test('mock copy matches the shared integrations mock', { skip: !fs.existsSync(shared) }, () => {
	const strip = (s) => s.split('\n').slice(2).join('\n');
	assert.equal(strip(fs.readFileSync(path.join(__dirname, 'mock_skavio.js'), 'utf8')), strip(fs.readFileSync(shared, 'utf8')));
});

test('package.json: verified community node rules', () => {
	const p = require('../package.json');
	assert.match(p.name, /^n8n-nodes-/);
	assert.ok(p.keywords.includes('n8n-community-node-package'));
	assert.equal(p.license, 'MIT');
	assert.equal(p.dependencies, undefined, 'no runtime dependencies');
	assert.deepEqual(Object.keys(p.peerDependencies), ['n8n-workflow']);
	for (const f of [...p.n8n.nodes, ...p.n8n.credentials]) assert.ok(fs.existsSync(path.join(__dirname, '..', f)), f);
	assert.ok(fs.existsSync(path.join(__dirname, '..', 'dist/nodes/Skavio/skavio.svg')), 'icon copied to dist');
});

test('no environment or filesystem access in the shipped code', () => {
	const dist = path.join(__dirname, '..', 'dist');
	const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
	for (const f of walk(dist).filter((f) => f.endsWith('.js'))) {
		const src = fs.readFileSync(f, 'utf8');
		assert.doesNotMatch(src, /process\.env|require\(["'](fs|node:fs|child_process)["']\)/, f);
	}
});

test('credential: bearer auth and wallet test request', () => {
	const c = new SkavioApi();
	assert.equal(c.authenticate.properties.headers.Authorization, '=Bearer {{$credentials.apiKey}}');
	assert.equal(c.test.request.url, '/v1/wallet');
	assert.equal(c.properties.find((p) => p.name === 'apiKey').typeOptions.password, true);
});

test('wallet: get balance', async () => {
	const [out] = await run({ resource: 'wallet', operation: 'getBalance' }, undefined);
	assert.deepEqual(out.json, { company_id: 5, balance: 1000 });
	assert.deepEqual(out.pairedItem, { item: 0 });
	const r = m.st.requests.at(-1);
	assert.equal(r.ua, 'skavio-n8n-node/0.1.0');
});

test('invoice: extract data -> fields, files, cap = estimate, idempotency, cleanup', async () => {
	const before = m.st.jobsCreated.length;
	const [out] = await run({ resource: 'invoice', operation: 'extractData', invoiceFields: 'supplier, total, order_number' });
	assert.equal(out.json.status, 'completed');
	assert.equal(out.json.fields.supplier, 'Synthetic Supplier s.r.o.');
	assert.equal(out.json.fields.evidence, undefined);
	assert.deepEqual(Object.keys(out.binary), ['data', 'data_1', 'data_2']);
	assert.equal(out.binary.data.fileName, 'data.json');
	assert.equal(out.binary.data_1.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
	const job = m.st.jobsCreated[before];
	assert.equal(job.spec.operation, 'flow-extract');
	assert.deepEqual(job.spec.fields, ['supplier', 'total', 'order_number']);
	assert.equal(job.spec.max_credits, out.json.estimated_credits);
	assert.match(job.idem, /^n8n-node-flow-extract-up_/);
	assert.ok(m.st.deleted.includes(job.id), 'job deleted after download');
	assert.ok(m.st.requests.some((x) => x.m === 'DELETE' && x.p.startsWith('/v1/uploads/')));
});

test('invoice: invalid field names are rejected before any upload', async () => {
	const n = m.st.requests.length;
	await assert.rejects(run({ resource: 'invoice', operation: 'extractData', invoiceFields: 'total, bad-name' }), /bad-name/);
	assert.equal(m.st.requests.length, n);
});

test('document: OCR to searchable PDF', async () => {
	const [out] = await run({ resource: 'document', operation: 'recognizeText', ocrOutputFormat: 'pdf' }, { data: file('scan.png', 'image/png') });
	assert.equal(m.st.jobsCreated.at(-1).spec.operation, 'ocr-pdf');
	assert.equal(out.binary.data.fileName, 'searchable.pdf');
});

test('document: OCR to text returns text', async () => {
	const [out] = await run({ resource: 'document', operation: 'recognizeText' }, { data: file('scan.png', 'image/png') });
	assert.equal(out.json.text, 'SYNTHETIC ocr-txt TEXT');
});

test('pdf: merge keeps the binary field order', async () => {
	const binary = { data: file('a.pdf'), data_1: file('b.pdf'), data_2: file('c.pdf') };
	const [out] = await run({ resource: 'pdf', operation: 'merge', binaryPropertyNames: 'data_2, data, data_1' }, binary);
	assert.equal(Buffer.from(out.binary.data.data, 'base64').toString(), 'RESULT pdf-merge c.pdf+a.pdf+b.pdf');
	const [all] = await run({ resource: 'pdf', operation: 'merge', binaryPropertyNames: 'data' }, binary);
	assert.equal(Buffer.from(all.binary.data.data, 'base64').toString(), 'RESULT pdf-merge a.pdf+b.pdf+c.pdf');
});

test('pdf: merge with one file is refused with a clear message', async () => {
	await assert.rejects(run({ resource: 'pdf', operation: 'merge', binaryPropertyNames: 'data' }), /needs 2 to 20 file\(s\), the item has 1/);
});

test('image: compress sends level and format', async () => {
	await run({ resource: 'image', operation: 'compress', compressionLevel: 'strong', imageFormat: 'png' }, { data: file('p.jpg', 'image/jpeg') });
	assert.deepEqual(m.st.jobsCreated.at(-1).spec.options, { level: 'strong', format: 'png' });
});

test('media: transcribe to SRT waits for a long-running job', async () => {
	const [out] = await run({ resource: 'media', operation: 'transcribe', transcriptFormat: 'srt' }, { data: file('talk.mp3', 'audio/mpeg') });
	assert.deepEqual(m.st.jobsCreated.at(-1).spec.options, { output_format: 'srt' });
	assert.equal(out.json.text, 'SYNTHETIC transcribe TEXT');
});

test('no wait -> job id, then Job → Get Result downloads the files', async () => {
	const [first] = await run({ resource: 'pdf', operation: 'compress', options: { waitForCompletion: false } });
	assert.ok(first.json.job_id);
	assert.equal(first.binary, undefined);
	const [res] = await run({ resource: 'job', operation: 'getResult', jobId: first.json.job_id }, undefined);
	assert.equal(res.json.status, 'completed');
	assert.equal(res.binary.data.fileName, 'compressed.pdf');
});

test('result downloads never send the API key to storage', () => {
	assert.deepEqual(m.st.leaks, []);
});

test('custom idempotency key is passed through', async () => {
	await run({ resource: 'pdf', operation: 'convertToWord', options: { idempotencyKey: 'n8n-my-key-1' } });
	assert.equal(m.st.jobsCreated.at(-1).idem, 'n8n-my-key-1');
});

test('wrong API key -> 401 with a hint; continueOnFail returns the message', async () => {
	const ctx = (cof) => context({ items: [{ json: {} }], params: { resource: 'wallet', operation: 'getBalance' }, creds: { apiKey: 'wrong', baseUrl: m.api }, continueOnFail: cof });
	await assert.rejects(node.execute.call(ctx(false)), (e) => /returned 401: Invalid API key/.test(e.message) && /API key/.test(e.description));
	const [[out]] = await node.execute.call(ctx(true));
	assert.match(out.json.error, /401/);
});

test('not enough credits -> 402 with a top-up link', async () => {
	await assert.rejects(run({ resource: 'pdf', operation: 'compress' }, { data: file('nocredit.pdf') }), (e) => /402/.test(e.message) && /utm_source=n8n/.test(e.description));
});

test('failed job -> clear message', async () => {
	await assert.rejects(run({ resource: 'pdf', operation: 'compress' }, { data: file('failjob.pdf') }), /ended as failed: Synthetic failure/);
});

test('plain-http Base URL outside localhost is refused', async () => {
	const ctx = context({ items: [{ json: {} }], params: { resource: 'wallet', operation: 'getBalance' }, creds: { apiKey: 'x', baseUrl: 'http://example.com' } });
	await assert.rejects(node.execute.call(ctx), /must start with https/);
});

test('missing binary field -> clear message', async () => {
	await assert.rejects(run({ resource: 'pdf', operation: 'compress', binaryPropertyName: 'file' }), /binary file 'file'/);
});
