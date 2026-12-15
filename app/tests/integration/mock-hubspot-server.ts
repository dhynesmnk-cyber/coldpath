import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MockHubSpot } from './mock-hubspot.js';

/**
 * Serves the HubSpot stand-in over real HTTP on this machine, for local runs.
 *
 *   /crm/v3/...      the stand-in's API, unchanged: same token rule, same strict
 *                    validation, same 207/400/429 answers. The real client talks to it.
 *   GET  /           a page that plays the HubSpot screen: the companies and their
 *                    fields, refreshed every second, and a form to edit a field the
 *                    way a person would in HubSpot.
 *   GET  /__mock/state   the same data as JSON.
 *   POST /__mock/edit    {id, property, value}: a person's edit in HubSpot.
 *
 * It listens on 127.0.0.1 only. It is not HubSpot and nothing it holds leaves the machine.
 */
export interface ServedMockHubSpot {
  readonly url: string;
  close(): Promise<void>;
}

const MAX_BODY = 1_000_000;

async function readBody(req: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > MAX_BODY) throw new Error('body too large');
  }
  return body;
}

function send(res: ServerResponse, status: number, body: string, type = 'application/json'): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

export function mockState(hub: MockHubSpot): { companies: { id: string; properties: Record<string, string> }[]; properties: string[]; writes: number } {
  return {
    companies: [...hub.companies].map(([id, properties]) => ({ id, properties: { ...properties } })),
    properties: [...hub.properties.keys()],
    writes: hub.writes().length,
  };
}

export async function serveMockHubSpot(hub: MockHubSpot, port = 8099): Promise<ServedMockHubSpot> {
  const handle = async (req: IncomingMessage, res: ServerResponse, base: string): Promise<void> => {
    const url = new URL(req.url ?? '/', base);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && url.pathname === '/') { send(res, 200, PAGE, 'text/html; charset=utf-8'); return; }
    if (method === 'GET' && url.pathname === '/__mock/state') { send(res, 200, JSON.stringify(mockState(hub))); return; }
    if (method === 'POST' && url.pathname === '/__mock/edit') {
      const b = JSON.parse(await readBody(req)) as { id?: unknown; property?: unknown; value?: unknown };
      const { id, property, value } = b;
      if (typeof id !== 'string' || typeof property !== 'string' || typeof value !== 'string') {
        send(res, 400, JSON.stringify({ message: 'id, property and value must be strings' })); return;
      }
      if (!hub.companies.has(id)) { send(res, 404, JSON.stringify({ message: `no company ${id}` })); return; }
      if (!hub.properties.has(property)) { send(res, 400, JSON.stringify({ message: `property ${property} is not defined on this portal` })); return; }
      hub.humanEdit(id, property, value);
      send(res, 200, JSON.stringify({ ok: true }));
      return;
    }

    const body = method === 'GET' ? '' : await readBody(req);
    const headers = new Headers();
    const auth = req.headers.authorization;
    if (auth) headers.set('authorization', auth);
    headers.set('content-type', 'application/json');
    const r = await hub.fetch(url.href, { method, headers, ...(body ? { body } : {}) });
    const out: Record<string, string> = { 'content-type': r.headers.get('content-type') ?? 'application/json' };
    const retryAfter = r.headers.get('retry-after');
    if (retryAfter) out['retry-after'] = retryAfter;
    res.writeHead(r.status, out);
    res.end(await r.text());
  };

  const server = createServer((req, res) => {
    const base = `http://${req.headers.host ?? `127.0.0.1:${port}`}`;
    handle(req, res, base).catch((e: unknown) => {
      if (!res.headersSent) send(res, 500, JSON.stringify({ message: e instanceof Error ? e.message : 'error' }));
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { resolve(); });
  });
  const { port: bound } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${bound}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }),
  };
}

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Local HubSpot mock</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  body { font: 14px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; margin: 0; background: #f5f8fa; color: #33475b; }
  header { background: #fff; border-bottom: 1px solid #dfe3eb; padding: 14px 24px; display: flex; gap: 16px; align-items: baseline; flex-wrap: wrap; }
  h1 { font-size: 17px; margin: 0; }
  .note { font-size: 12px; color: #7c98b6; }
  .badge { font: 600 11px/1 ui-monospace, Menlo, monospace; letter-spacing: .04em; padding: 4px 7px; border-radius: 4px; background: #fef6e7; color: #b36b00; border: 1px solid #f5c26b; }
  main { padding: 20px 24px; display: grid; gap: 20px; }
  table { border-collapse: collapse; width: 100%; background: #fff; border: 1px solid #dfe3eb; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eaf0f6; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #516f90; background: #f5f8fa; }
  td.cp { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
  td.empty { color: #b0c1d4; }
  tr.flash td.cp { background: #e5f8f6; transition: background 1.2s; }
  form { background: #fff; border: 1px solid #dfe3eb; padding: 14px; display: flex; gap: 10px; flex-wrap: wrap; align-items: end; }
  label { display: grid; gap: 4px; font-size: 12px; color: #516f90; }
  select, input, button { font: inherit; padding: 6px 8px; border: 1px solid #cbd6e2; border-radius: 3px; background: #fff; }
  button { background: #1f4e79; color: #fff; border-color: #1f4e79; cursor: pointer; }
  #msg { font-size: 12px; }
</style></head>
<body>
<header>
  <h1>Local HubSpot mock</h1><span class="badge">NOT HUBSPOT · NOTHING LEAVES THIS MACHINE</span>
  <span class="note" id="meta"></span>
</header>
<main>
  <table><thead id="head"></thead><tbody id="rows"></tbody></table>
  <form id="edit">
    <strong style="width:100%">Edit a field as a person in HubSpot would</strong>
    <label>Company <select id="company"></select></label>
    <label>Property <select id="property"></select></label>
    <label>Value <input id="value" placeholder="e.g. P1"></label>
    <button type="submit">Save edit</button>
    <span id="msg"></span>
  </form>
</main>
<script>
const NATIVE = ['name', 'lifecyclestage'];
let last = '';
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
async function refresh() {
  const s = await (await fetch('/__mock/state')).json();
  const sync = s.properties.filter((p) => p.startsWith('coldpath_'));
  const cols = [...NATIVE, ...sync];
  document.getElementById('meta').textContent = s.writes + ' write request(s) received · ' + sync.length + ' coldpath properties defined';
  const head = document.getElementById('head'); head.replaceChildren();
  const hr = el('tr'); hr.append(el('th', 'id')); cols.forEach((c) => hr.append(el('th', c))); head.append(hr);
  const prev = last ? JSON.parse(last) : {};
  const rows = document.getElementById('rows'); rows.replaceChildren();
  for (const c of s.companies) {
    const tr = el('tr'); tr.append(el('td', c.id));
    for (const col of cols) {
      const v = c.properties[col];
      tr.append(el('td', v === undefined || v === '' ? '—' : v, (col.startsWith('coldpath_') ? 'cp' : '') + (v ? '' : ' empty')));
    }
    if (prev[c.id] !== undefined && prev[c.id] !== JSON.stringify(c.properties)) tr.className = 'flash';
    rows.append(tr);
  }
  last = JSON.stringify(Object.fromEntries(s.companies.map((c) => [c.id, JSON.stringify(c.properties)])));
  const co = document.getElementById('company'), pr = document.getElementById('property');
  if (co.options.length !== s.companies.length) { co.replaceChildren(...s.companies.map((c) => { const o = el('option', c.id + ' · ' + (c.properties.name || '')); o.value = c.id; return o; })); }
  if (pr.options.length !== cols.length) { const keep = pr.value; pr.replaceChildren(...cols.map((p) => { const o = el('option', p); o.value = p; return o; })); if (keep) pr.value = keep; }
}
document.getElementById('edit').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/__mock/edit', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: document.getElementById('company').value, property: document.getElementById('property').value, value: document.getElementById('value').value }) });
  const b = await r.json();
  const prop = document.getElementById('property').value;
  document.getElementById('msg').textContent = !r.ok ? b.message
    : prop.startsWith('coldpath_') ? 'Saved. If the sync wrote this field before, the next preview flags it as a conflict and holds it.'
    : 'Saved. The sync never reads or writes this field.';
  refresh();
});
refresh(); setInterval(refresh, 1000);
</script>
</body></html>`;
