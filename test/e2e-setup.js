'use strict';
// Helper of test/e2e-docker.sh. Without --check: starts the mock and writes the credential + 3 workflows.
// With --check: reads the n8n execution outputs and the mock state and exits 1 on any mismatch.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const [, , E, mode] = process.argv;
const home = `${E}/home`;
const IDS = { wallet: 'wfWallet000001', invoice: 'wfInvoice00001', transcribe: 'wfTranscr00001' };

if (mode === '--check') {
	const out = (id) => {
		const raw = fs.readFileSync(`${home}/.n8n/out-${id}.json`, 'utf8');
		const j = JSON.parse(raw.slice(raw.indexOf('{')));
		assert.equal(j.status, 'success', `${id}: ${raw.slice(0, 500)}`);
		return j.data.resultData.runData.Skavio[0].data.main[0][0];
	};
	assert.deepEqual(out(IDS.wallet).json, { company_id: 5, balance: 1000 });
	const inv = out(IDS.invoice);
	assert.equal(inv.json.fields.supplier, 'Synthetic Supplier s.r.o.');
	assert.deepEqual(Object.keys(inv.binary), ['data', 'data_1', 'data_2']);
	const tr = out(IDS.transcribe);
	assert.equal(tr.json.text, 'SYNTHETIC transcribe TEXT');
	assert.equal(tr.binary.data.fileName, 'transcript.srt');
	const st = JSON.parse(fs.readFileSync(`${E}/state.json`, 'utf8'));
	assert.deepEqual(st.leaks, [], 'API key sent to storage');
	assert.deepEqual([...new Set(st.requests.map((r) => r.ua))], ['skavio-n8n-node/0.1.0']);
	assert.ok(st.jobs.every((j) => j.idem.startsWith('n8n-node-')));
	console.log('n8n E2E OK: wallet, invoice extract (3 files), transcribe (SRT, polling); no key leak; UA + idempotency prefix');
	process.exit(0);
}

require('./mock_skavio')
	.start()
	.then((m) => {
		const save = () => fs.writeFileSync(`${E}/state.json`, JSON.stringify({ leaks: m.st.leaks, requests: m.st.requests, jobs: m.st.jobsCreated }));
		setInterval(save, 500);
		const cred = { skavioApi: { id: 'skvMock0000001', name: 'Skavio mock' } };
		fs.writeFileSync(`${home}/creds.json`.replace('creds', 'creds.tmp'), JSON.stringify([
			{ id: 'skvMock0000001', name: 'Skavio mock', type: 'skavioApi', data: { apiKey: 'test-key', baseUrl: m.api } },
		]));
		const trig = { id: 't1', name: 'Start', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} };
		const http = (url) => ({ id: 'h1', name: 'Get File', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [200, 0],
			parameters: { url, options: { response: { response: { responseFormat: 'file' } } } } });
		const sk = (parameters) => ({ id: 's1', name: 'Skavio', type: 'n8n-nodes-skavio.skavio', typeVersion: 1, position: [400, 0], parameters, credentials: cred });
		const wf = (id, nodes) => ({ id, name: id, active: false, nodes, settings: {}, pinData: {},
			connections: Object.fromEntries(nodes.slice(0, -1).map((n, i) => [n.name, { main: [[{ node: nodes[i + 1].name, type: 'main', index: 0 }]] }])) });
		const flows = [
			wf(IDS.wallet, [trig, sk({ resource: 'wallet', operation: 'getBalance' })]),
			wf(IDS.invoice, [trig, http(m.file('invoice.pdf')), sk({ resource: 'invoice', operation: 'extractData' })]),
			wf(IDS.transcribe, [trig, http(m.file('talk.mp3')), sk({ resource: 'media', operation: 'transcribe', transcriptFormat: 'srt' })]),
		];
		for (const f of flows) fs.writeFileSync(`${home}/${f.id}.json`, JSON.stringify(f));
		fs.renameSync(`${home}/creds.tmp.json`, `${home}/creds.json`); // signals "ready" to the shell script
	});
