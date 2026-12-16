#!/usr/bin/env node
/* BOUAZIZ AUTO — one server, two faces (zero dependencies, Node >= 18)
 *   /        → customer website  (public/client.html)   — reads the live car list, sends inquiries
 *   /admin   → manager dashboard (auto-picks PC or Mobile) — login = email + password + monthly code
 * One shared database: cars added / edited / deleted in the dashboard appear on the customer site by themselves,
 * and every inquiry sent from the customer site lands in the dashboard's «الطلبات» section.
 */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'salaheddinebouaziz@gmail.com').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'bouaziz.Autodz03';
const DEFAULT_ADMIN_CODE = '003916A';
const RESET_ADMIN_CODE = process.env.RESET_ADMIN_CODE || '';     // emergency: set + restart → admin code = this value for the current month
const MAX_BODY = 40 * 1024 * 1024;
fs.mkdirSync(DATA_DIR, { recursive: true });
const file = n => path.join(DATA_DIR, n);


/* ---------- free persistence: automatic backup to a PRIVATE GitHub repository ----------
 * Render's free plan wipes the disk on every restart. Set these environment variables and the server
 * saves its data files to your repo and restores them by itself at start-up:
 *   GITHUB_TOKEN  a token with "Contents: read & write" on that repo     GITHUB_REPO  owner/name   (e.g. salah/bouaziz-data)
 *   GITHUB_BRANCH (optional, default main)                               GITHUB_DIR   (optional, default bouaziz-data)
 */
const GH = { token: process.env.GITHUB_TOKEN || '', repo: (process.env.GITHUB_REPO || '').trim(), branch: process.env.GITHUB_BRANCH || 'main', dir: (process.env.GITHUB_DIR || 'bouaziz-data').replace(/^\/+|\/+$/g, ''), api: (process.env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '') };
const BACKUP_FILES = { 'state.json': 20000, 'inquiries.json': 4000, 'secrets.json': 4000, 'codes.json': 4000 };   // file → debounce (ms)
const Backup = {
  on: !!(GH.token && GH.repo), timers: {}, shas: {}, chain: Promise.resolve(), last: '',
  async call(method, url, body, accept) {
    const r = await fetch(GH.api + url, { method, headers: Object.assign({ Authorization: 'Bearer ' + GH.token, 'User-Agent': 'bouaziz-auto', 'X-GitHub-Api-Version': '2022-11-28', Accept: accept || 'application/vnd.github+json' }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    return r;
  },
  async list() {         // sha of every file already in the repo folder
    const r = await Backup.call('GET', '/repos/' + GH.repo + '/contents/' + GH.dir + '?ref=' + encodeURIComponent(GH.branch));
    if (r.status === 404) return {};
    if (!r.ok) throw new Error('list ' + r.status);
    const out = {}; (await r.json()).forEach(x => { out[x.name] = x.sha; }); return out;
  },
  async restore() {
    if (!Backup.on) return;
    try {
      Backup.shas = await Backup.list(); let n = 0;
      for (const f of Object.keys(BACKUP_FILES)) {
        if (!Backup.shas[f] || fs.existsSync(file(f))) continue;      // never overwrite files that are already on disk
        const r = await Backup.call('GET', '/repos/' + GH.repo + '/contents/' + GH.dir + '/' + f + '?ref=' + encodeURIComponent(GH.branch), null, 'application/vnd.github.raw+json');
        if (!r.ok) throw new Error('get ' + f + ' ' + r.status);
        fs.writeFileSync(file(f), Buffer.from(await r.arrayBuffer())); n++;
      }
      console.log('[backup] GitHub connected (' + GH.repo + ') — restored ' + n + ' file(s)');
    } catch (e) { Backup.last = String(e.message || e); console.error('[backup] restore failed: ' + Backup.last + ' — check GITHUB_TOKEN / GITHUB_REPO'); }
  },
  queue(name) {
    if (!Backup.on || !(name in BACKUP_FILES)) return;
    clearTimeout(Backup.timers[name]);
    Backup.timers[name] = setTimeout(() => Backup.push(name), BACKUP_FILES[name]);
  },
  push(name) {
    delete Backup.timers[name];
    Backup.chain = Backup.chain.then(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          let content; try { content = fs.readFileSync(file(name)); } catch (e) { return; }
          const body = { message: 'backup ' + name + ' ' + new Date().toISOString(), content: content.toString('base64'), branch: GH.branch };
          if (Backup.shas[name]) body.sha = Backup.shas[name];
          const r = await Backup.call('PUT', '/repos/' + GH.repo + '/contents/' + GH.dir + '/' + name, body);
          if (r.ok) { Backup.shas[name] = (await r.json()).content.sha; Backup.last = ''; return; }
          if (r.status === 409 || r.status === 422) { Backup.shas = await Backup.list(); continue; }   // stale sha → refresh and retry
          throw new Error('put ' + name + ' ' + r.status);
        } catch (e) { Backup.last = String(e.message || e); console.error('[backup] ' + Backup.last); await new Promise(ok => setTimeout(ok, 3000)); }
      }
    });
    return Backup.chain;
  },
  async flush() { const names = Object.keys(Backup.timers); names.forEach(n => clearTimeout(Backup.timers[n])); await Promise.all(names.map(n => Backup.push(n))); await Backup.chain; }
};
let shuttingDown = false;
['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, async () => {
  if (shuttingDown) return; shuttingDown = true;
  const t = setTimeout(() => process.exit(0), 9000); try { await Backup.flush(); } catch (e) {} clearTimeout(t); process.exit(0);
}));

async function main() {
await Backup.restore();
/* ---------- tiny JSON store (atomic writes) ---------- */
function readJSON(n, d) { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch (e) { return d; } }
function writeJSON(n, v) { const tmp = file(n) + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(v)); fs.renameSync(tmp, file(n)); Backup.queue(n); }
let DB = readJSON('state.json', { rev: 0, state: null });
let SECRETS = readJSON('secrets.json', {});
let SESSIONS = readJSON('sessions.json', {});
let INQ = readJSON('inquiries.json', []);        // customer inquiries (separate from the dashboard state)
let CODES = readJSON('codes.json', {});          // { employeeId: { code, month:'YYYY-MM' } }  — never sent to ordinary clients
const HITS = new Map();

/* ---------- months (Algeria time) & codes ---------- */
function monthNow(d) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Algiers', year: 'numeric', month: '2-digit' }).formatToParts(d || new Date());
  return p.find(x => x.type === 'year').value + '-' + p.find(x => x.type === 'month').value;
}
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function genCode() {            // 6 digits + 1 letter, e.g. 482915K (unique among all codes)
  for (;;) {
    const c = String(crypto.randomInt(0, 1e6)).padStart(6, '0') + ALPHA[crypto.randomInt(0, ALPHA.length)];
    if (!Object.values(CODES).some(x => x.code === c)) return c;
  }
}
const saveCodes = () => writeJSON('codes.json', CODES);
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

/* ---------- passwords (scrypt) ---------- */
function mkSecret(pw) { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') }; }
function okSecret(sec, pw) { if (!sec) return false; const h = crypto.scryptSync(String(pw), sec.salt, 64); const b = Buffer.from(sec.hash, 'hex'); return b.length === h.length && crypto.timingSafeEqual(b, h); }
if (!SECRETS.e1) { SECRETS.e1 = mkSecret(ADMIN_PASSWORD); writeJSON('secrets.json', SECRETS); }
if (!CODES.e1) { CODES.e1 = { code: DEFAULT_ADMIN_CODE, month: monthNow() }; saveCodes(); }
if (RESET_ADMIN_CODE) { CODES.e1 = { code: RESET_ADMIN_CODE.trim(), month: monthNow() }; saveCodes(); console.log('[codes] admin code reset from RESET_ADMIN_CODE — remove that variable now.'); }

/* ---------- helpers ---------- */
const empByEmail = em => DB.state && (DB.state.employees || []).find(e => String(e.email).toLowerCase() === em);
const empById = id => DB.state ? (DB.state.employees || []).find(e => e.id === id) : (id === 'e1' ? { id: 'e1', email: ADMIN_EMAIL, active: true, role: 'admin', name: 'Admin' } : null);
function limited(key, max, ms) { const now = Date.now(), a = (HITS.get(key) || []).filter(t => now - t < ms); a.push(now); HITS.set(key, a); return a.length > max; }
function send(res, code, obj, headers) { const b = JSON.stringify(obj); res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers)); res.end(b); }
function body(req, max) {
  const LIM = max || MAX_BODY;
  return new Promise((ok, no) => { let n = 0; const ch = []; req.on('data', c => { n += c.length; if (n > LIM) { no(new Error('too large')); req.destroy(); } else ch.push(c); }); req.on('end', () => { try { ok(ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : {}); } catch (e) { no(new Error('bad json')); } }); req.on('error', no); });
}
function authUser(req) {
  const m = /^Bearer (\w{32,})$/.exec(req.headers.authorization || ''); if (!m) return null;
  const s = SESSIONS[m[1]]; if (!s || s.exp < Date.now()) return null;
  const e = empById(s.uid); return e && e.active !== false ? Object.assign({ token: m[1] }, e) : null;
}
function saveSessions() { const now = Date.now(); Object.keys(SESSIONS).forEach(k => SESSIONS[k].exp < now && delete SESSIONS[k]); writeJSON('sessions.json', SESSIONS); }
const isAdmin = u => u && u.role === 'admin';
const REQ_DEF = { admin: 3, manager: 3, sales: 2 };
const reqLevel = u => { const r = DB.state && DB.state.roles && DB.state.roles[u.role]; if (r && r.requests !== undefined) return r.requests | 0; return REQ_DEF[u.role] || 0; };
const TYPES = ['car', 'price', 'visit', 'services', 'general'], ISTATUS = ['new', 'progress', 'done'];
let pubCache = { rev: -1, json: '' };
function publicCars() {          // whitelist only: never cost, VIN, buyers, notes…
  if (pubCache.rev === DB.rev && pubCache.json) return pubCache.json;
  const st = DB.state || {}, pick = (o, ks) => Object.fromEntries(ks.map(k => [k, o[k]]));
  const out = { cars: (st.cars || []).filter(c => c && c.status !== 'sold').map(c => pick(c, ['id', 'brand', 'model', 'edition', 'year', 'colors', 'price', 'status', 'img'])), customBrands: (st.customBrands || []).map(x => pick(x, ['key', 'name', 'img'])) };
  pubCache = { rev: DB.rev, json: JSON.stringify(out) }; return pubCache.json;
}
const codeRows = () => ((DB.state && DB.state.employees) || [{ id: 'e1', name: 'Admin', email: ADMIN_EMAIL, role: 'admin', active: true }]).map(e => {
  const c = CODES[e.id] || {}; return { id: e.id, name: e.name, email: e.email, role: e.role, active: e.active !== false, code: c.code || '', month: c.month || '', valid: !!c.code && c.month === monthNow() };
});

/* ---------- routes ---------- */
async function api(req, res, url) {
  const ip = req.socket.remoteAddress || '?';
  const p = url.pathname;
  if (p === '/api/ping') return send(res, 200, { ok: true, server: true, rev: DB.rev, codes: true, backup: Backup.on });

  /* ---- public (customer site) ---- */
  if (p === '/api/ba/ping') return send(res, 200, { service: 'bouaziz-inquiries' });
  if (p === '/api/ba/cars' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(publicCars()); }
  if (p === '/api/ba/inquiries' && req.method === 'POST') {
    if (limited('i:' + ip, 20, 10 * 60e3)) return send(res, 429, { error: 'too many requests' });
    const b = await body(req, 20000), s = (k, max) => String(b[k] == null ? '' : b[k]).trim().slice(0, max);
    const r = { name: s('name', 120), phone: s('phone', 30), email: s('email', 160), type: s('type', 20), carId: s('carId', 80), carLabel: s('carLabel', 400), subject: s('subject', 160), message: s('message', 3000), lang: b.lang === 'fr' ? 'fr' : 'ar' };
    if (r.name.length < 3 || !/^[+\d][\d\s().-]{7,}$/.test(r.phone) || !TYPES.includes(r.type) || r.subject.length < 2 || r.message.length < 10 || (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(r.email)))
      return send(res, 422, { error: 'invalid fields' });
    const rec = Object.assign({ id: 'BA-' + crypto.randomBytes(4).toString('hex').toUpperCase() }, r, { status: 'new', createdAt: new Date().toISOString() });
    INQ = [rec].concat(INQ).slice(0, 5000); writeJSON('inquiries.json', INQ);
    return send(res, 201, { id: rec.id });
  }
  if (p === '/api/rev') { const u = authUser(req); return u ? send(res, 200, { rev: DB.rev }) : send(res, 401, { err: 'auth' }); }

  if (p === '/api/login' && req.method === 'POST') {
    const b = await body(req), em = String(b.email || '').trim().toLowerCase();
    if (limited('l:' + ip, 30, 15 * 60e3) || limited('l:' + em, 10, 15 * 60e3)) return send(res, 429, { err: 'tooMany' });
    const e = DB.state ? empByEmail(em) : (em === ADMIN_EMAIL ? empById('e1') : null);
    if (!e || !okSecret(SECRETS[e.id], b.password)) return send(res, 401, { err: 'badCreds' });
    if (e.active === false) return send(res, 403, { err: 'inactive' });
    const c = CODES[e.id], given = String(b.code || '').trim();
    if (!c || !given || !safeEq(given.toUpperCase(), String(c.code).toUpperCase()) || c.month !== monthNow()) return send(res, 401, { err: 'badCode' });
    const token = crypto.randomBytes(32).toString('hex'); SESSIONS[token] = { uid: e.id, exp: Date.now() + 30 * 864e5 }; saveSessions();
    return send(res, 200, { token, uid: e.id });
  }
  const u = authUser(req);
  if (!u) return send(res, 401, { err: 'auth' });
  if (p === '/api/me') return send(res, 200, { uid: u.id });
  if (p === '/api/logout' && req.method === 'POST') { delete SESSIONS[u.token]; saveSessions(); return send(res, 200, { ok: true }); }
  if (p === '/api/state' && req.method === 'GET') return send(res, 200, { rev: DB.rev, state: DB.state });
  if (p === '/api/state' && req.method === 'PUT') {
    const b = await body(req);
    if (b.baseRev !== DB.rev) return send(res, 409, { err: 'conflict', rev: DB.rev, state: DB.state });
    const st = b.state; if (!st || typeof st !== 'object' || !Array.isArray(st.employees) || !Array.isArray(st.cars)) return send(res, 400, { err: 'badState' });
    if (!st.employees.some(e => e.role === 'admin' && e.active !== false)) return send(res, 400, { err: 'noAdmin' });
    if (!st.employees.some(e => e.id === u.id && e.active !== false) && DB.state) return send(res, 400, { err: 'selfLock' });
    const ids = new Set(st.employees.map(e => e.id)), newCodes = {};
    st.employees.forEach(e => {
      if (typeof e.pass === 'string' && e.pass.startsWith('plain:') && e.pass.length > 6) SECRETS[e.id] = mkSecret(e.pass.slice(6));
      delete e.pass;
      if (!CODES[e.id]) { CODES[e.id] = { code: genCode(), month: monthNow() }; newCodes[e.id] = CODES[e.id].code; }   // new employee → monthly code generated automatically
    });
    Object.keys(SECRETS).forEach(k => { if (!ids.has(k)) delete SECRETS[k]; });
    Object.keys(CODES).forEach(k => { if (!ids.has(k)) delete CODES[k]; });
    if (!SECRETS.e1 && ids.has('e1')) SECRETS.e1 = mkSecret(ADMIN_PASSWORD);
    DB = { rev: DB.rev + 1, state: st }; writeJSON('state.json', DB); writeJSON('secrets.json', SECRETS); saveCodes();
    Object.keys(SESSIONS).forEach(k => { if (!ids.has(SESSIONS[k].uid)) delete SESSIONS[k]; }); saveSessions();
    return send(res, 200, { rev: DB.rev, newCodes: isAdmin(u) && Object.keys(newCodes).length ? newCodes : undefined });
  }
  if (p === '/api/password' && req.method === 'POST') {
    const b = await body(req);
    if (!okSecret(SECRETS[u.id], b.old)) return send(res, 403, { err: 'badOld' });
    if (String(b.new || '').length < 8) return send(res, 400, { err: 'short' });
    SECRETS[u.id] = mkSecret(String(b.new)); writeJSON('secrets.json', SECRETS); return send(res, 200, { ok: true });
  }

  /* ---- customer requests (dashboard «الطلبات») ---- */
  if (p === '/api/inquiries/summary' && req.method === 'GET') { if (reqLevel(u) < 1) return send(res, 403, { err: 'forbidden' }); return send(res, 200, { new: INQ.filter(x => x.status === 'new').length, total: INQ.length }); }
  if (p === '/api/inquiries' && req.method === 'GET') { if (reqLevel(u) < 1) return send(res, 403, { err: 'forbidden' }); return send(res, 200, { items: INQ }); }
  const im = /^\/api\/inquiries\/([\w-]+)$/.exec(p);
  if (im) {
    const i = INQ.findIndex(x => x.id === im[1]); if (i < 0) return send(res, 404, { err: 'notFound' });
    if (req.method === 'PATCH') {
      if (reqLevel(u) < 2) return send(res, 403, { err: 'forbidden' });
      const b = await body(req, 2000); if (!ISTATUS.includes(b.status)) return send(res, 422, { err: 'badStatus' });
      INQ = INQ.map((x, j) => j === i ? Object.assign({}, x, { status: b.status, updatedAt: new Date().toISOString(), updatedBy: u.name || '' }) : x); writeJSON('inquiries.json', INQ); return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') {
      if (reqLevel(u) < 3) return send(res, 403, { err: 'forbidden' });
      INQ = INQ.filter((_, j) => j !== i); writeJSON('inquiries.json', INQ); return send(res, 200, { ok: true });
    }
  }

  /* ---- monthly codes: administrator only ---- */
  if (p.startsWith('/api/codes')) {
    if (!isAdmin(u)) return send(res, 403, { err: 'forbidden' });
    if (p === '/api/codes' && req.method === 'GET') return send(res, 200, { month: monthNow(), rows: codeRows() });
    const b = await body(req);
    if (p === '/api/codes/set' && req.method === 'POST') {          // generate (no code given) or set a custom code for one employee
      const e = empById(b.id); if (!e) return send(res, 404, { err: 'notFound' });
      let code = String(b.code || '').trim().toUpperCase();
      if (code) {
        if (!/^[A-Z0-9]{4,16}$/.test(code)) return send(res, 400, { err: 'badFormat' });
        if (Object.entries(CODES).some(([k, x]) => k !== e.id && String(x.code).toUpperCase() === code)) return send(res, 409, { err: 'dupe' });
      } else code = genCode();
      CODES[e.id] = { code, month: monthNow() }; saveCodes(); return send(res, 200, { month: monthNow(), rows: codeRows() });
    }
    if (p === '/api/codes/renew-all' && req.method === 'POST') {    // new random code for every active employee, valid for the current month
      codeRows().forEach(r => { if (r.active) CODES[r.id] = { code: genCode(), month: monthNow() }; });
      saveCodes(); return send(res, 200, { month: monthNow(), rows: codeRows() });
    }
    return send(res, 404, { err: 'notFound' });
  }
  return send(res, 404, { err: 'notFound' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
    const mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(req.headers['user-agent'] || '');
    const pth = url.pathname.replace(/\/+$/, '') || '/';
    if (pth === '/demandes') { res.writeHead(302, { Location: '/admin#/requests' }); return res.end(); }
    const f = pth === '/' || pth === '/client' ? 'client.html'
      : pth === '/admin' ? (mobile ? 'mobile.html' : 'pc.html')
      : pth === '/admin/pc' || pth === '/pc' ? 'pc.html' : pth === '/admin/mobile' || pth === '/mobile' ? 'mobile.html' : null;
    if (!f) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Vary': 'User-Agent', 'X-Robots-Tag': f === 'client.html' ? 'all' : 'noindex' });
    fs.createReadStream(path.join(PUB, f)).pipe(res);
  } catch (err) { send(res, err.message === 'too large' ? 413 : 400, { err: err.message }); }
});
server.listen(PORT, () => console.log('BOUAZIZ AUTO  →  customers: http://localhost:' + PORT + '   |   manager: http://localhost:' + PORT + '/admin   |   month ' + monthNow()));
}
main();
