'use strict';
// Mock of the Skavio Processing API (no network, no key). Copy of integrations/test/zapier_mock_skavio.js (test/node.test.js checks they match). Three origins:
//   api     – /v1/* (Bearer test-key), results answer 307 to the storage origin
//   storage – signed result URLs; records any Authorization header it receives (must never happen)
//   files   – input files the way Zapier hands them over (URLs); records any Authorization header too
// Copied by build.mjs to zapier/test/mock_skavio.js.
const http = require('http');

const KEY = 'test-key';
const LONG = new Set(['transcribe', 'meeting']); // stay "processing" for SLOW_POLLS polls
const SLOW_POLLS = 3;

function start() {
  const st = { uploads: {}, jobs: {}, n: 0, leaks: [], requests: [], estimates: [], jobsCreated: [] };
  const listen = (handler) => new Promise((res) => { // Connection: close – node-fetch 2.7 (zapier-platform-core) fails with "Premature close" on keep-alive chunked
    // responses under Node 20.19 (skavio-worker-01); the real API is not affected by this mock setting.
    const s = http.createServer((q, r) => { r.shouldKeepAlive = false; handler(q, r); }); s.listen(0, '127.0.0.1', () => res(s)); });
  const body = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
  const json = (res, code, obj, h = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(obj)); };
  let api, storage, files;
  const origin = (s) => `http://127.0.0.1:${s.address().port}`;

  const resultFiles = (op) => ({
    'flow-extract': ['data.json', 'data.xlsx', 'data.csv'], 'ocr-txt': ['text.txt'], 'ocr-pdf': ['searchable.pdf'], 'ocr-docx': ['text.docx'],
    transcribe: ['transcript.srt'], meeting: ['meeting-report.txt', 'meeting-report.docx', 'meeting-report.pdf'], docx: ['result.docx'],
    pdf: ['result.pdf'], 'pdf-merge': ['merged.pdf'], 'pdf-compress': ['compressed.pdf'], 'image-compress': ['image.webp'],
  }[op] || ['result.bin']);
  const content = (name, job) => {
    if (name === 'data.json') return JSON.stringify({ documents: [{ data: { supplier: 'Synthetic Supplier s.r.o.', invoice_number: 'INV-1', total: 121, currency: 'EUR', items: [{ d: 'x' }], evidence: {}, warnings: [] } }] });
    if (/\.(txt|srt)$/.test(name)) return `SYNTHETIC ${job.op} TEXT`;
    return `RESULT ${job.op} ${job.uploads.map((u) => st.uploads[u].name).join('+')}`;
  };

  return Promise.all([
    listen(async (req, res) => { // api
      const url = new URL(req.url, 'http://x');
      st.requests.push({ m: req.method, p: url.pathname, ua: req.headers['user-agent'], auth: !!req.headers.authorization, idem: req.headers['idempotency-key'] });
      if (req.headers.authorization !== `Bearer ${KEY}`) return json(res, 401, { detail: 'Invalid API key' });
      if (req.method === 'GET' && url.pathname === '/v1/wallet') return json(res, 200, { company_id: 5, balance: 1000 });
      if (req.method === 'POST' && url.pathname === '/v1/uploads') {
        const raw = (await body(req)).toString('latin1');
        const names = [...raw.matchAll(/filename="([^"]+)"/g)].map((m) => m[1]);
        const ids = names.map((name) => { const id = `up_${++st.n}`; st.uploads[id] = { name }; return id; });
        return json(res, 200, { uploads: ids.map((id) => ({ id })) });
      }
      if (req.method === 'POST' && (url.pathname === '/v1/estimate' || url.pathname === '/v1/jobs')) {
        const spec = JSON.parse((await body(req)).toString());
        const ups = spec.upload_ids || [];
        if (!ups.length || ups.some((u) => !st.uploads[u])) return json(res, 404, { detail: 'upload not found' });
        if (spec.operation === 'pdf-merge' && (ups.length < 2 || ups.length > 20)) return json(res, 422, { detail: 'Choose 2 to 20 PDFs to merge.' });
        const credits = 3 * ups.length;
        if (url.pathname === '/v1/estimate') { st.estimates.push(spec); return json(res, 200, { estimated_credits: credits }); }
        if (!req.headers['idempotency-key']) return json(res, 400, { detail: 'Idempotency-Key required' });
        if (st.uploads[ups[0]].name.includes('nocredit')) return json(res, 402, { detail: 'Not enough credits.' });
        if (spec.max_credits < credits) return json(res, 402, { detail: 'max_credits below estimate' });
        const id = `job_${++st.n}`;
        st.jobs[id] = { id, op: spec.operation, uploads: ups, options: spec.options, polls: 0, status: 'queued' };
        if (st.uploads[ups[0]].name.includes('failjob')) st.jobs[id].fail = true;
        st.jobsCreated.push({ id, spec, idem: req.headers['idempotency-key'] });
        return json(res, 200, { id, status: 'queued' });
      }
      const m = url.pathname.match(/^\/v1\/jobs\/([^/]+)(?:\/results\/(\d+))?$/);
      if (m && !m[2] && req.method === 'DELETE') {
        if (!st.jobs[m[1]]) return json(res, 404, { detail: 'job not found' });
        st.deleted = (st.deleted || []).concat(m[1]); return json(res, 200, { id: m[1], deleted: true });
      }
      if (m && req.method === 'GET') {
        const j = st.jobs[m[1]];
        if (!j) return json(res, 404, { detail: 'job not found' });
        if (m[2] !== undefined) { res.writeHead(307, { location: `${origin(storage)}/signed/${j.id}/${m[2]}?sig=abc` }); return res.end(); }
        j.polls++;
        if (j.fail) return json(res, 200, { id: j.id, status: 'failed', error: { message: 'Synthetic failure' }, result: null });
        const need = st.uploads[j.uploads[0]].name.includes('verylong') ? 30 : LONG.has(j.op) ? SLOW_POLLS : 1;
        if (j.polls >= need) j.status = 'completed';
        const done = j.status === 'completed';
        return json(res, 200, { id: j.id, status: j.status, charged_credits: done ? 3 * j.uploads.length : 0,
          result: done ? { files: resultFiles(j.op).map((name, i) => ({ name, download_path: `/v1/jobs/${j.id}/results/${i}` })) } : null });
      }
      // products read API (Inbox na faktury, Meeting pro týmy) for the polling triggers
      if (req.method === 'GET' && url.pathname === '/v1/inbox/documents') {
        st.lastQuery = Object.fromEntries(url.searchParams);
        const status = url.searchParams.get('status') || 'approved';
        return json(res, 200, { documents: [2, 1].map((n) => ({ id: `doc_${n}`, status, supplier: 'Synthetic Supplier s.r.o.', invoice_number: `INV-${n}`,
          currency: 'EUR', total: '121.00', items: [{ description: 'Service', quantity: 1, total: 100 }], item_count: 1, updated_at: `2026-11-28T1${n}:00:00+00:00` })) });
      }
      if (req.method === 'GET' && url.pathname === '/v1/meeting-minutes') {
        st.lastQuery = Object.fromEntries(url.searchParams);
        return json(res, 200, { meetings: [{ id: 'mj_1', name: 'Weekly sync', summary: 'Budget agreed.', decisions: ['Hire 2 developers'],
          action_items: ['Anna: job ad by Friday', 'Bob: QA plan'], action_items_text: 'Anna: job ad by Friday\nBob: QA plan', updated_at: '2026-11-28T10:00:00+00:00' }] });
      }
      // new products (Domain Watch, accounting package, Maya e-mail) – web-utilities #38
      if (req.method === 'GET' && url.pathname === '/v1/domain-watch/checks') {
        st.lastQuery = Object.fromEntries(url.searchParams);
        return json(res, 200, { checks: [{ id: 42, domain_id: 7, domain: 'example.com', source: 'schedule', fails: 1, warns: 1, failing_checks: ['dmarc'],
          warning_checks: ['ssl_expiry'], problems_text: 'dmarc, ssl_expiry', checked_at: '2026-11-29T08:00:00+00:00' }] });
      }
      if (req.method === 'GET' && url.pathname === '/v1/accounting/documents') {
        st.lastQuery = Object.fromEntries(url.searchParams);
        return json(res, 200, { documents: [{ id: 'ad_1', status: url.searchParams.get('status') || 'approved', client_id: url.searchParams.get('client_id') || 'cl_1',
          client_name: 'Bakery LLC', accounting_system: 'quickbooks', supplier: 'Flour Inc', total: '49.90', currency: 'USD', updated_at: '2026-11-29T09:00:00+00:00' }] });
      }
      if (req.method === 'GET' && url.pathname === '/v1/maya-mail/messages') {
        st.lastQuery = Object.fromEntries(url.searchParams);
        return json(res, 200, { messages: [{ id: 'mm_1', status: url.searchParams.get('status') || 'drafted', mailbox: 'office@example.com',
          subject: 'Opening hours?', summary: 'Asks for opening hours.', draft_body: 'We are open 9-12.', updated_at: '2026-11-29T10:00:00+00:00' }] });
      }
      return json(res, 404, { detail: 'not found' });
    }),
    listen((req, res) => { // storage
      if (req.headers.authorization) st.leaks.push({ origin: 'storage', path: req.url });
      const [, , jid, idx] = new URL(req.url, 'http://x').pathname.split('/');
      const j = st.jobs[jid];
      if (!j) { res.writeHead(404); return res.end(); }
      const name = resultFiles(j.op)[Number(idx)];
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(content(name, j));
    }),
    listen((req, res) => { // files
      if (req.headers.authorization) st.leaks.push({ origin: 'files', path: req.url });
      const name = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(1));
      const noName = name.startsWith('noname/');
      res.writeHead(200, noName ? {} : { 'content-disposition': `attachment; filename="${name}"` });
      res.end(`SYNTHETIC INPUT ${name}`);
    }),
  ]).then(([a, s, f]) => {
    api = a; storage = s; files = f;
    return { st, api: origin(a), file: (n) => `${origin(f)}/${encodeURIComponent(n).replace('%2F', '/')}`, close: () => [a, s, f].forEach((x) => x.close()) };
  });
}

module.exports = { start, KEY };
