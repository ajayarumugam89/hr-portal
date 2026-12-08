// HR Portal demo app server. Zero dependencies (Node 18+).
// - Serves the portal and control panel
// - /health returns 200 when "on", 503 when "off" (this is what ITOM sees)
// - A monitor probes /health on this server's own public URL and posts events to ServiceNow
// - A watcher restores the app once ServiceNow reports the HR Portal CI as up again
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const SN_INSTANCE = (process.env.SN_INSTANCE || '').replace(/\/$/, '');
const SN_USER = process.env.SN_USER || '';
const SN_PASSWORD = process.env.SN_PASSWORD || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const NODE_NAME = process.env.EVENT_NODE || 'hrportal-app01';
const MESSAGE_KEY = 'hrportal-availability';
const PROBE_MS = 2000;

const state = {
  up: true,
  lastChange: new Date().toISOString(),
  snStatus: null,       // last status read from ServiceNow
  incident: null,
  sawDown: false,       // ServiceNow has acknowledged the outage since we went off
  lastEvent: null,
  lastEmail: null
};

const snConfigured = () => SN_INSTANCE && SN_USER && SN_PASSWORD;
const snAuth = () => 'Basic ' + Buffer.from(`${SN_USER}:${SN_PASSWORD}`).toString('base64');

function log(...a) { console.log(new Date().toISOString(), ...a); }

// ---------- ServiceNow ----------
async function sendEvent(severity, description) {
  const body = {
    records: [{
      source: 'HRPortalMonitor',
      node: NODE_NAME,
      type: 'Availability',
      resource: 'HR Portal',
      severity: String(severity),
      description,
      message_key: MESSAGE_KEY,
      additional_info: JSON.stringify({ app: 'HR Portal', url: PUBLIC_URL })
    }]
  };
  state.lastEvent = { severity, description, at: new Date().toISOString() };
  if (!snConfigured()) { log('[dry-run] event', severity, description); return; }
  const r = await fetch(`${SN_INSTANCE}/api/global/em/jsonv2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: snAuth() },
    body: JSON.stringify(body)
  });
  log('event sent', severity, 'HTTP', r.status);
}

async function pollServiceNow() {
  if (!SN_INSTANCE) return;
  try {
    const r = await fetch(`${SN_INSTANCE}/api/global/hrdemo/status`);
    const j = (await r.json()).result;
    state.snStatus = j.status;
    state.incident = j.incident;
    if (!state.up) {
      if (j.status === 'down') state.sawDown = true;
      if (state.sawDown && j.status === 'up') { log('ServiceNow reports restored: restarting app'); setUp(true); }
    }
  } catch (e) { log('status poll failed', e.message); }
}

// ---------- state ----------
function setUp(up) {
  if (state.up === up) return;
  state.up = up;
  state.lastChange = new Date().toISOString();
  state.sawDown = false;
  log('app state ->', up ? 'UP' : 'DOWN');
}

// ---------- monitor (probes the public URL, like an external health check) ----------
let lastProbeOk = true;
async function probe() {
  let ok = false;
  try {
    const r = await fetch(`${PUBLIC_URL}/health`, { signal: AbortSignal.timeout(1500) });
    ok = r.status === 200;
  } catch (e) { ok = false; }
  if (ok !== lastProbeOk) {
    lastProbeOk = ok;
    try {
      if (ok) await sendEvent(0, 'HR Portal health check passing');
      else await sendEvent(1, 'HR Portal health check failing (HTTP 503)');
    } catch (e) { log('event send failed', e.message); }
  }
}

// ---------- http ----------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}
function authed(req) { return ADMIN_TOKEN && req.headers['x-admin-token'] === ADMIN_TOKEN; }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type,x-admin-token', 'Access-Control-Allow-Methods': 'GET,POST' });
    return res.end();
  }
  if (url.pathname === '/health') {
    res.writeHead(state.up ? 200 : 503, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: state.up ? 'up' : 'down' }));
  }
  if (url.pathname === '/api/state') {
    return json(res, 200, { up: state.up, since: state.lastChange, sn: state.snStatus, incident: state.incident, lastEvent: state.lastEvent, lastEmail: state.lastEmail });
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    if (!authed(req)) return json(res, 401, { error: 'bad token' });
    if (url.pathname === '/api/off') {
      setUp(false);
      // Mark the Tomcat CI Non-Operational so ServiceNow's status (and the restart watcher) reflect the outage.
      // The monitor still raises the real critical event from the health probe.
      if (snConfigured()) {
        try { await fetch(`${SN_INSTANCE}/api/global/hrdemo/toggle`, { method: 'POST', headers: { Authorization: snAuth(), 'Content-Type': 'application/json' }, body: JSON.stringify({ state: 'down' }) }); }
        catch (e) { log('toggle call failed', e.message); }
      }
      return json(res, 200, { up: false });
    }
    if (url.pathname === '/api/on') { setUp(true); return json(res, 200, { up: true }); }
    if (url.pathname === '/api/reset') {
      setUp(true);
      if (snConfigured()) {
        try { await fetch(`${SN_INSTANCE}/api/global/hrdemo/reset`, { method: 'POST', headers: { Authorization: snAuth(), 'Content-Type': 'application/json' }, body: '{}' }); }
        catch (e) { log('reset call failed', e.message); }
      }
      return json(res, 200, { up: true, reset: true });
    }
  }
  // static
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  const full = path.join(__dirname, 'public', path.normalize(file));
  if (!full.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(full)] || 'text/plain' });
    res.end(data);
  });
});

server.listen(PORT, () => {
  log(`HR Portal on :${PORT}  public=${PUBLIC_URL}  servicenow=${snConfigured() ? SN_INSTANCE : 'NOT CONFIGURED (dry-run)'}`);
  setInterval(probe, PROBE_MS);
  setInterval(pollServiceNow, PROBE_MS);
});
