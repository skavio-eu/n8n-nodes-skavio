import type {
	IBinaryKeyData,
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import type { InputFile, OperationResult, RunSettings } from './GenericFunctions';
import { apiRequest, collectResult, mimeFor, runOperation } from './GenericFunctions';

// Programmatic style: every action uploads binary files, creates a job capped at the price estimate, polls
// it and downloads result files from a signed URL without the API key. That chain of dependent calls does
// not fit the declarative one-request-per-operation routing.

interface FileOperation {
	files: [number, number];
	apiOperation: (ctx: IExecuteFunctions, itemIndex: number) => string;
	options?: (ctx: IExecuteFunctions, itemIndex: number) => IDataObject;
	extra?: (ctx: IExecuteFunctions, itemIndex: number) => IDataObject;
}

const DEFAULT_INVOICE_FIELDS = 'supplier, invoice_number, issue_date, due_date, currency, net_total, vat_total, total';

const FILE_OPERATIONS: Record<string, Record<string, FileOperation>> = {
	invoice: {
		extractData: {
			files: [1, 1],
			apiOperation: () => 'flow-extract',
			extra: (ctx, i) => {
				const raw = ctx.getNodeParameter('invoiceFields', i, DEFAULT_INVOICE_FIELDS) as string;
				const fields = raw
					.split(',')
					.map((f) => f.trim())
					.filter(Boolean);
				const bad = fields.filter((f) => !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(f));
				if (!fields.length || fields.length > 30 || bad.length) {
					throw new NodeOperationError(
						ctx.getNode(),
						`Fields to Extract needs 1 to 30 names made of letters, digits and underscores${bad.length ? ` (check: ${bad.join(', ')})` : ''}`,
						{ itemIndex: i },
					);
				}
				const instructions = (ctx.getNodeParameter('instructions', i, '') as string).trim();
				return { fields, ...(instructions ? { instructions } : {}) };
			},
		},
	},
	document: {
		recognizeText: {
			files: [1, 1],
			apiOperation: (ctx, i) =>
				({ text: 'ocr-txt', pdf: 'ocr-pdf', docx: 'ocr-docx' })[
					ctx.getNodeParameter('ocrOutputFormat', i, 'text') as 'text' | 'pdf' | 'docx'
				],
		},
		convertToPdf: { files: [1, 1], apiOperation: () => 'pdf' },
	},
	pdf: {
		convertToWord: { files: [1, 1], apiOperation: () => 'docx' },
		merge: { files: [2, 20], apiOperation: () => 'pdf-merge' },
		compress: { files: [1, 1], apiOperation: () => 'pdf-compress' },
	},
	image: {
		compress: {
			files: [1, 1],
			apiOperation: () => 'image-compress',
			options: (ctx, i) => ({
				level: ctx.getNodeParameter('compressionLevel', i, 'balanced') as string,
				format: ctx.getNodeParameter('imageFormat', i, 'webp') as string,
			}),
		},
		convertToPdf: { files: [1, 1], apiOperation: () => 'pdf' },
	},
	media: {
		transcribe: {
			files: [1, 1],
			apiOperation: () => 'transcribe',
			options: (ctx, i) => ({
				output_format: ctx.getNodeParameter('transcriptFormat', i, 'txt') as string,
			}),
		},
		createMeetingMinutes: { files: [1, 1], apiOperation: () => 'meeting' },
	},
};

const show = (resource: string[], operation?: string[]) => ({
	show: { resource, ...(operation ? { operation } : {}) },
});

const fileResources = Object.keys(FILE_OPERATIONS);
const singleFileShow = {
	show: { resource: fileResources },
	hide: { operation: ['merge'] },
};

const properties: INodeProperties[] = [
	{
		displayName: 'Resource',
		name: 'resource',
		type: 'options',
		noDataExpression: true,
		options: [
			{ name: 'Audio and Video', value: 'media' },
			{ name: 'Document', value: 'document' },
			{ name: 'Image', value: 'image' },
			{ name: 'Invoice', value: 'invoice' },
			{ name: 'Job', value: 'job' },
			{ name: 'PDF', value: 'pdf' },
			{ name: 'Wallet', value: 'wallet' },
		],
		default: 'invoice',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: show(['invoice']),
		options: [
			{
				name: 'Extract Data',
				value: 'extractData',
				description: 'Extract supplier, number, dates, totals and VAT from an invoice or receipt',
				action: 'Extract data from an invoice',
			},
		],
		default: 'extractData',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: show(['document']),
		options: [
			{
				name: 'Convert Office File to PDF',
				value: 'convertToPdf',
				description: 'Convert DOC, DOCX, ODT, RTF, XLS, XLSX, ODS, PPT, PPTX or ODP to PDF',
				action: 'Convert an office file to PDF',
			},
			{
				name: 'Recognize Text (OCR)',
				value: 'recognizeText',
				description: 'Recognize text in a scanned PDF or image',
				action: 'Recognize text in a document',
			},
		],
		default: 'recognizeText',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: show(['pdf']),
		options: [
			{ name: 'Compress', value: 'compress', description: 'Reduce PDF file size', action: 'Compress a PDF' },
			{
				name: 'Convert to Word',
				value: 'convertToWord',
				description: 'Convert a PDF into an editable DOCX',
				action: 'Convert a PDF to word',
			},
			{
				name: 'Merge',
				value: 'merge',
				description: 'Merge 2 to 20 PDFs into one, in the given order',
				action: 'Merge PDF files',
			},
		],
		default: 'convertToWord',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: show(['image']),
		options: [
			{
				name: 'Compress',
				value: 'compress',
				description: 'Compress JPG, PNG, WEBP, HEIC, TIFF and other images',
				action: 'Compress an image',
			},
			{
				name: 'Convert to PDF',
				value: 'convertToPdf',
				description: 'Convert an image to PDF',
				action: 'Convert an image to PDF',
			},
		],
		default: 'compress',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: show(['media']),
		options: [
			{
				name: 'Create Meeting Minutes',
				value: 'createMeetingMinutes',
				description: 'Transcribe a meeting recording and write minutes with decisions and action items',
				action: 'Create meeting minutes from a recording',
			},
			{
				name: 'Transcribe',
				value: 'transcribe',
				description: 'Convert speech in an audio or video file to text or subtitles',
				action: 'Transcribe an audio or video file',
			},
		],
		default: 'transcribe',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: show(['job']),
		options: [
			{
				name: 'Get Result',
				value: 'getResult',
				description: 'Get the status and result files of a job that was still processing',
				action: 'Get a job result',
			},
		],
		default: 'getResult',
	},
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: show(['wallet']),
		options: [
			{
				name: 'Get Balance',
				value: 'getBalance',
				description: 'Get the credit balance of the company wallet',
				action: 'Get the wallet balance',
			},
		],
		default: 'getBalance',
	},
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		default: 'data',
		required: true,
		displayOptions: singleFileShow,
		hint: 'The name of the input field containing the file',
		description: 'Name of the binary field of the input item that holds the file to process',
	},
	{
		displayName: 'Input Binary Fields',
		name: 'binaryPropertyNames',
		type: 'string',
		default: 'data',
		required: true,
		displayOptions: show(['pdf'], ['merge']),
		placeholder: 'e.g. data, data_1, data_2',
		description:
			'Comma-separated names of the binary fields that hold the PDFs, in merge order. Leave "data" to merge all binary fields of the item in their order.',
	},
	{
		displayName: 'Fields to Extract',
		name: 'invoiceFields',
		type: 'string',
		default: DEFAULT_INVOICE_FIELDS,
		displayOptions: show(['invoice'], ['extractData']),
		description: 'Comma-separated field names (up to 30). Add your own, e.g. order_number.',
	},
	{
		displayName: 'Instructions',
		name: 'instructions',
		type: 'string',
		typeOptions: { rows: 3 },
		default: '',
		displayOptions: show(['invoice'], ['extractData']),
		placeholder: 'e.g. Dates as YYYY-MM-DD, amounts without currency symbols',
		description: 'Optional extraction instructions (up to 1,500 characters)',
	},
	{
		displayName: 'Output Format',
		name: 'ocrOutputFormat',
		type: 'options',
		options: [
			{ name: 'Plain Text', value: 'text' },
			{ name: 'Searchable PDF', value: 'pdf' },
			{ name: 'Word (DOCX)', value: 'docx' },
		],
		default: 'text',
		displayOptions: show(['document'], ['recognizeText']),
	},
	{
		displayName: 'Output Format',
		name: 'transcriptFormat',
		type: 'options',
		options: [
			{ name: 'Text (TXT)', value: 'txt' },
			{ name: 'Subtitles (SRT)', value: 'srt' },
		],
		default: 'txt',
		displayOptions: show(['media'], ['transcribe']),
	},
	{
		displayName: 'Compression Level',
		name: 'compressionLevel',
		type: 'options',
		options: [
			{ name: 'Balanced', value: 'balanced' },
			{ name: 'Strong', value: 'strong' },
		],
		default: 'balanced',
		displayOptions: show(['image'], ['compress']),
	},
	{
		displayName: 'Output Format',
		name: 'imageFormat',
		type: 'options',
		options: [
			{ name: 'JPG', value: 'jpg' },
			{ name: 'PNG', value: 'png' },
			{ name: 'WEBP', value: 'webp' },
		],
		default: 'webp',
		displayOptions: show(['image'], ['compress']),
	},
	{
		displayName: 'Job ID',
		name: 'jobId',
		type: 'string',
		default: '',
		required: true,
		displayOptions: show(['job'], ['getResult']),
		description: 'The job_id returned by an operation that was still processing',
	},
	{
		displayName: 'Download Result Files',
		name: 'downloadFiles',
		type: 'boolean',
		default: true,
		displayOptions: show(['job'], ['getResult']),
		description: 'Whether to attach the result files as binary data',
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: { resource: fileResources } },
		options: [
			{
				displayName: 'Delete From Skavio After Download',
				name: 'deleteAfter',
				type: 'boolean',
				default: true,
				description:
					'Whether to delete the job and the uploaded files from Skavio storage once the results are downloaded',
			},
			{
				displayName: 'Download Result Files',
				name: 'downloadFiles',
				type: 'boolean',
				default: true,
				description: 'Whether to attach the result files as binary data',
			},
			{
				displayName: 'Idempotency Key',
				name: 'idempotencyKey',
				type: 'string',
				default: '',
				description:
					'Optional key that prevents a retried execution from creating and charging a second job. By default it is derived from the uploaded files.',
			},
			{
				displayName: 'Max Wait (Minutes)',
				name: 'maxWaitMinutes',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 60 },
				default: 10,
				description:
					'How long to wait for the job. A job still processing after that returns its job_id for Job → Get Result.',
			},
			{
				displayName: 'Wait for Completion',
				name: 'waitForCompletion',
				type: 'boolean',
				default: true,
				description: 'Whether to wait for the result. If off, the node returns the job_id right away.',
			},
		],
	},
];

function sortedBinaryKeys(binary: IBinaryKeyData | undefined): string[] {
	return Object.keys(binary ?? {});
}

export class Skavio implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Skavio',
		name: 'skavio',
		icon: { light: 'file:skavio.svg', dark: 'file:skavio.svg' },
		group: ['transform'],
		version: [1],
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Extract invoice data, run OCR, transcribe audio, write meeting minutes and convert PDF, Office and image files with the Skavio API',
		defaults: {
			name: 'Skavio',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'skavioApi',
				required: true,
			},
		],
		properties,
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				let result: OperationResult;

				if (resource === 'wallet') {
					result = { json: await apiRequest.call(this, 'GET', '/v1/wallet', i), files: [] };
				} else if (resource === 'job') {
					const jobId = (this.getNodeParameter('jobId', i) as string).trim();
					if (!/^[A-Za-z0-9_-]{1,128}$/.test(jobId)) {
						throw new NodeOperationError(this.getNode(), 'Enter the job_id returned by an earlier Skavio step', {
							itemIndex: i,
						});
					}
					const job = await apiRequest.call(this, 'GET', `/v1/jobs/${jobId}`, i);
					if (job.status === 'completed') {
						const downloadFiles = this.getNodeParameter('downloadFiles', i, true) as boolean;
						result = await collectResult.call(this, job, downloadFiles, i);
					} else {
						result = { json: { job_id: job.id, status: job.status, error: job.error ?? null }, files: [] };
					}
				} else {
					const def = FILE_OPERATIONS[resource]?.[operation];
					if (!def) {
						throw new NodeOperationError(this.getNode(), `The operation "${operation}" is not supported`, {
							itemIndex: i,
						});
					}
					let names: string[];
					if (operation === 'merge') {
						const raw = (this.getNodeParameter('binaryPropertyNames', i) as string).trim();
						names =
							raw === 'data' || raw === ''
								? sortedBinaryKeys(items[i].binary)
								: raw
										.split(',')
										.map((n) => n.trim())
										.filter(Boolean);
					} else {
						names = [this.getNodeParameter('binaryPropertyName', i) as string];
					}
					const [min, max] = def.files;
					if (names.length < min || names.length > max) {
						throw new NodeOperationError(
							this.getNode(),
							`This operation needs ${min === max ? min : `${min} to ${max}`} file(s), the item has ${names.length}`,
							{ itemIndex: i },
						);
					}
					const files: InputFile[] = [];
					for (const name of names) {
						const binary = this.helpers.assertBinaryData(i, name);
						files.push({
							name: binary.fileName || `${name}.bin`,
							contentType: binary.mimeType || 'application/octet-stream',
							data: await this.helpers.getBinaryDataBuffer(i, name),
						});
					}
					const options = this.getNodeParameter('options', i, {}) as IDataObject;
					const settings: RunSettings = {
						waitForCompletion: options.waitForCompletion !== false,
						maxWaitMinutes: Number(options.maxWaitMinutes ?? 10),
						downloadFiles: options.downloadFiles !== false,
						deleteAfter: options.deleteAfter !== false,
						idempotencyKey: String(options.idempotencyKey ?? ''),
					};
					const spec: IDataObject = {
						operation: def.apiOperation(this, i),
						options: def.options ? def.options(this, i) : {},
						...(def.extra ? def.extra(this, i) : {}),
					};
					result = await runOperation.call(this, i, files, spec, settings);
				}

				const binary: IBinaryKeyData = {};
				let n = 0;
				for (const file of result.files) {
					if (!file.data) continue;
					binary[n === 0 ? 'data' : `data_${n}`] = await this.helpers.prepareBinaryData(
						file.data,
						file.name,
						mimeFor(file.name),
					);
					n++;
				}
				returnData.push({
					json: result.json,
					...(n ? { binary } : {}),
					pairedItem: { item: i },
				});
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				// Both constructors hand back an error that is already a NodeApiError / NodeOperationError.
				if (error instanceof NodeApiError) {
					throw new NodeApiError(this.getNode(), error as unknown as JsonObject, { itemIndex: i });
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}
