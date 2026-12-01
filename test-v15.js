#!/usr/bin/env node
// v15 test: (1) Saad delete — sirf Pending order; (2) avgTimes — provider
// average_time, public action, 10-min cache; (3) client render — Saad list
// mein Delete button + average time line.
// Run: node test-v15.js (from ~/workspace/smm-v13-work)
const crypto = require('crypto');
const Module = require('module');

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const fakeSA = {
  type: 'service_account',
  project_id: 'saad-smm-panel',
  private_key_id: 'testkeyid',
  private_key: pem,
  client_email: 'test@saad-smm-panel.iam.gserviceaccount.com',
  client_id: '123',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token'
};
process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify(fakeSA);
process.env.MASTER_ADMIN_PASS = 'MasterPass123';
process.env.SAAD_ADMIN_PASS = 'SaadPass123';
process.env.FASTSMM_API_KEY = 'GOODKEY';
process.env.FASTSMM_API_URL = 'https://fastsmmstore.com/api/v2';

const fakeAdmin = {
  apps: [],
  initializeApp: () => {},
  app: () => ({ options: { credential: { getAccessToken: async () => ({ access_token: 'fake-token', expires_in: 3600 }) } } }),
  credential: { cert: (sa) => sa },
  database: () => { throw new Error('Admin SDK database() must NOT be used in v14'); }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'firebase-admin') return fakeAdmin;
  return origLoad.apply(this, arguments);
};

// ---- in-memory RTDB (ETag ke saath) ----
const DB = {
  'smmOrders': {
    'SM-6778': { id: 'SM-6778', service: 'TikTok Followers', serviceId: 'tt-fol', fsId: 10029, qty: 1000, total: 650, status: 'Pending', link: 'https://www.tiktok.com/t/ZPNaJdxCk/', name: 'Saad jutt', phone: '03000851638' },
    'SM-9536': { id: 'SM-9536', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
    'SM-1589': { id: 'SM-1589', service: 'TikTok Saves', serviceId: 'tt-save', fsId: 10362, qty: 100, total: 3, status: 'Completed', providerOrderId: 3371587, link: 'https://www.tiktok.com/t/ZPNaRkAcx/', name: 'Sajeel Raza', phone: '03061601587' }
  },
  'saadWallet': { balance: 100 },
  'saadAdmin': { enabled: true },
  'priceOverrides': {}
};
const ETAGS = new Map();
function getNode(path) {
  const parts = path.split('/').filter(Boolean);
  let cur = DB;
  for (const p of parts) {
    if (cur === null || typeof cur !== 'object' || !(p in cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}
function setNode(path, value) {
  const parts = path.split('/').filter(Boolean);
  let cur = DB;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  if (value === null || value === undefined) delete cur[parts[parts.length - 1]];
  else cur[parts[parts.length - 1]] = value;
  ETAGS.set(path, (ETAGS.get(path) || 0) + 1);
}
function etagFor(path) { return '"v' + (ETAGS.get(path) || 0) + '"'; }
function resp(status, body, etag) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => (String(n).toLowerCase() === 'etag' ? (etag || null) : null) },
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  };
}
let servicesCalls = 0;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  if (u.startsWith('https://fastsmmstore.com/api/v2')) {
    const params = new URLSearchParams(opts.body || '');
    const action = params.get('action');
    if (action === 'services') {
      servicesCalls++;
      if (params.get('key') !== 'GOODKEY') return resp(200, { error: 'incorrect API key' });
      return resp(200, [
        { service: 10029, name: 'TikTok Followers', average_time: '108' },
        { service: 9679, name: 'TikTok Likes', average_time: '22' },
        { service: 10362, name: 'TikTok Saves', average_time: '13' },
        { service: 9754, name: 'No Time Service' }
      ]);
    }
    return resp(200, { error: 'unknown action' });
  }
  if (u.startsWith('https://saad-smm-panel-default-rtdb.firebaseio.com/')) {
    const q = new URL(u).searchParams;
    if (q.get('access_token') !== 'fake-token') return resp(401, { error: 'Unauthorized request.' });
    const path = decodeURIComponent(u.replace('https://saad-smm-panel-default-rtdb.firebaseio.com/', '').split('?')[0].replace(/\.json$/, ''));
    if (method === 'GET') {
      const v = getNode(path);
      return resp(200, v === undefined ? null : v, etagFor(path));
    }
    if (method === 'PUT') {
      const val = JSON.parse(opts.body);
      setNode(path, val);
      return resp(200, val, etagFor(path));
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(opts.body);
      const cur = getNode(path) || {};
      setNode(path, { ...cur, ...patch });
      return resp(200, getNode(path));
    }
    if (method === 'DELETE') {
      setNode(path, null);
      return resp(200, null);
    }
  }
  return resp(404, { error: 'not found: ' + u });
};

const adminApi = require('./api/admin.js');

let pass = 0, fail = 0;
function t(name, cond, extra) { if (cond) { pass++; console.log('PASS — ' + name); } else { fail++; console.log('FAIL — ' + name + (extra ? ' (' + extra + ')' : '')); } }

function mockRes() {
  const r = { _code: null, _body: null, setHeader() {}, status(c) { this._code = c; return this; }, json(b) { this._body = b; return this; }, end() { return this; } };
  return r;
}
async function callApi(api, body, token) {
  const req = {
    method: 'POST',
    headers: { 'x-forwarded-for': '1.2.3.4', authorization: token ? 'Bearer ' + token : '' },
    socket: { remoteAddress: '1.2.3.4' },
    body
  };
  const res = mockRes();
  await api(req, res);
  return { status: res._code, body: res._body };
}

(async () => {
  // --- login tokens ---
  let sok = await callApi(adminApi, { action: 'login', email: 'sjut9753@gmail.com', password: 'SaadPass123' });
  const saadTok = sok.body.token;
  let mok = await callApi(adminApi, { action: 'login', email: 'razasajeel52@gmail.com', password: 'MasterPass123' });
  const masterTok = mok.body.token;
  t('login tokens issued', !!saadTok && !!masterTok);

  // --- avgTimes: no key -> 503 (cache khali hai abhi) ---
  delete process.env.FASTSMM_API_KEY;
  let noKey = await callApi(adminApi, { action: 'avgTimes' });
  t('avgTimes no key -> 503', noKey.status === 503, noKey.status + ' ' + JSON.stringify(noKey.body));
  process.env.FASTSMM_API_KEY = 'GOODKEY';

  // --- avgTimes: public (no token) -> 200, map has formatted times ---
  // Provider minute mein number deta hai ("108") — server usay "1 hour 48 minutes" banata hai.
  let av = await callApi(adminApi, { action: 'avgTimes' });
  t('avgTimes public -> 200 + formatted map', av.status === 200 && av.body.avgTimes['10029'] === '1 hour 48 minutes' && av.body.avgTimes['9679'] === '22 minutes' && av.body.avgTimes['10362'] === '13 minutes', JSON.stringify(av.body));
  t('avgTimes skips service without average_time', av.status === 200 && !('9754' in (av.body.avgTimes || {})), JSON.stringify(av.body));
  t('avgTimes called provider once', servicesCalls === 1, 'calls=' + servicesCalls);

  // --- avgTimes: second call served from cache (no new provider call) ---
  let av2 = await callApi(adminApi, { action: 'avgTimes' }, saadTok);
  t('avgTimes cached -> 200, provider not called again', av2.status === 200 && servicesCalls === 1, 'calls=' + servicesCalls);

  // --- deleteOrder: no token -> 401 ---
  let d401 = await callApi(adminApi, { action: 'deleteOrder', id: 'SM-6778' });
  t('deleteOrder no token -> 401', d401.status === 401, d401.status);

  // --- deleteOrder: saad on SENT order -> 403, order stays ---
  let dSent = await callApi(adminApi, { action: 'deleteOrder', id: 'SM-1589' }, saadTok);
  t('deleteOrder saad on sent order -> 403', dSent.status === 403, dSent.status + ' ' + JSON.stringify(dSent.body));
  t('sent order still in DB after blocked delete', !!DB.smmOrders['SM-1589']);

  // --- deleteOrder: saad on missing order -> 404 ---
  let d404 = await callApi(adminApi, { action: 'deleteOrder', id: 'SM-0000' }, saadTok);
  t('deleteOrder saad on missing order -> 404', d404.status === 404, d404.status);

  // --- deleteOrder: saad on Pending order -> 200, order gone ---
  let dOk = await callApi(adminApi, { action: 'deleteOrder', id: 'SM-6778' }, saadTok);
  t('deleteOrder saad on Pending -> 200', dOk.status === 200 && !DB.smmOrders['SM-6778'], JSON.stringify(dOk.body));

  // --- deleteOrder: master on sent order -> 200 (master can delete anything) ---
  let dMaster = await callApi(adminApi, { action: 'deleteOrder', id: 'SM-1589' }, masterTok);
  t('deleteOrder master on sent order -> 200', dMaster.status === 200 && !DB.smmOrders['SM-1589'], JSON.stringify(dMaster.body));

  // --- client render (jsdom): Saad list + avg line + Delete button rules ---
  const fs = require('fs');
  const { JSDOM } = require('/home/hatch/workspace/.tools/jsdom-test/node_modules/jsdom');
  const html = fs.readFileSync('/home/hatch/workspace/smm-v13-work/index.html', 'utf8');
  let confirms = [];
  const dom = new JSDOM(html, {
    url: 'https://saad-jutt-smm-panel.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.confirm = (msg) => { confirms.push(msg); return true; };
      window.alert = () => {};
      window.fetch = async (url, opts = {}) => {
        const b = JSON.parse((opts && opts.body) || '{}');
        if (b.action === 'avgTimes') {
          return { json: async () => ({ avgTimes: { '10029': '1 hour 48 minutes', '9679': '22 minutes' } }) };
        }
        return { json: async () => ({}) };
      };
      window.localStorage.setItem('smmOrders', JSON.stringify({
        'SM-6778': { id: 'SM-6778', service: 'TikTok Followers', serviceId: 'tt-fol', fsId: 10029, qty: 1000, total: 650, status: 'Pending', link: 'https://www.tiktok.com/t/ZPNaJdxCk/', name: 'Saad jutt', phone: '03000851638' },
        'SM-9536': { id: 'SM-9536', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
        'SM-1589': { id: 'SM-1589', service: 'TikTok Saves', serviceId: 'tt-save', fsId: 10362, qty: 100, total: 3, status: 'Completed', providerOrderId: 3371587, link: 'https://www.tiktok.com/t/ZPNaRkAcx/', name: 'Sajeel Raza', phone: '03061601587' }
      }));
    }
  });
  const d = dom.window.document;
  // wait for async loadAvgTimes -> renderServices re-render
  await new Promise(r => setTimeout(r, 300));
  const w = dom.window;
  t('page script loads without crash', !!d.getElementById('saadAdminList'));
  t('service card shows avg time (tt-fol)', d.body.textContent.includes('Average time: ~1 hour 48 minutes'));
  // Saad list
  w.loadSaadAdmin();
  const saadHtml = d.getElementById('saadAdminList').innerHTML;
  t('saad list shows avg line for SM-6778', saadHtml.includes('SM-6778') && saadHtml.includes('Average time: ~1 hour 48 minutes'));
  t('saad list shows avg line for SM-9536', saadHtml.includes('Average time: ~22 minutes'));
  t('saad list: Pending order has Delete button', saadHtml.includes("deleteOrder('SM-6778', true)"));
  t('saad list: sent order has NO Delete button', !saadHtml.includes("deleteOrder('SM-1589'"));
  t('saad list: sent order still shows provider order', saadHtml.includes('#3371587'));
  t('saad list hides cost/provider details', !saadHtml.includes('Service ID:') && !saadHtml.includes('450.78'));
  // Master list
  w.loadAdmin();
  const adminHtml = d.getElementById('adminList').innerHTML;
  t('master list shows avg line', adminHtml.includes('Average time: ~1 hour 48 minutes'));
  t('master list keeps its Delete button', adminHtml.includes("deleteOrder('SM-6778')"));
  // Track order (v15: phone bhi zaroori hai)
  d.getElementById('trackId').value = 'SM-6778';
  d.getElementById('trackPhone').value = '03000851638';
  w.trackOrder();
  t('track order shows avg line', d.getElementById('trackResult').innerHTML.includes('Average time: ~1 hour 48 minutes'));
  // Saad confirm text (deleteOrder with saad=true)
  confirms = [];
  w.deleteOrder('SM-6778', true);
  t('saad delete confirm mentions Pending only', confirms.length === 1 && confirms[0].includes('Sirf Pending order delete hota hai'), confirms[0] || 'no confirm');
  // Order modal shows avg time
  w.openOrder('tt-fol');
  t('order modal subtitle shows avg time', d.getElementById('mSub').textContent.includes('Average time: ~1 hour 48 minutes'));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
