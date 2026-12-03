#!/usr/bin/env node
// v19 test (v15.5): Saad ko panel se koi profit nahi — wallet se POORI price kat-ti hai.
// saadCharge = full price, saadProfit = 0, "Meri Kamai" box hata diya, Master stats
// mein sirf "Tumhara Faida". Saad apni kamai apne customer se karta hai (WhatsApp markup).
// Run: node test-v19.js (from ~/workspace/smm-v13-work)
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
process.env.FASTSMM_API_KEY='GOOD' + 'KEY';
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
    'SM-6778': { id: 'SM-6778', service: 'TikTok Followers', serviceId: 'tt-fol', fsId: 10029, qty: 1000, total: 650, status: 'Pending', paid: false, link: 'https://www.tiktok.com/t/ZPNaJdxCk/', name: 'Saad jutt', phone: '03000851638' },
    'SM-9536': { id: 'SM-9536', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', paid: true, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
    'SM-9633': { id: 'SM-9633', service: 'TikTok Video Views — Non Drop, 20M/Day', serviceId: 'tt-9633', fsId: 9633, qty: 2000, total: 50, status: 'Pending', paid: true, link: 'https://www.tiktok.com/@banti.mayo/video/7714582410266037587', name: 'Saad jutt', phone: '03000851638' }
  },
  'saadWallet': { balance: 1000 },
  'saadAdmin': { enabled: true },
  'priceOverrides': {},
  'adminLog': {}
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
let addCalls = 0;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  if (u.startsWith('https://fastsmmstore.com/api/v2')) {
    const params = new URLSearchParams(opts.body || '');
    const action = params.get('action');
    if (action === 'services') {
      if (params.get('key') !== 'GOODKEY') return resp(200, { error: 'incorrect API key' });
      return resp(200, [
        { service: 10029, name: 'TikTok Followers', rate: '2.50', average_time: '108' },
        { service: 9679, name: 'TikTok Likes', rate: '0.70', average_time: '22' },
        { service: 9633, name: 'TikTok Views', rate: '0.047', average_time: '12' },
        { service: 10362, name: 'TikTok Saves', rate: '0.007', average_time: '13' }
      ]);
    }
    if (action === 'add') {
      addCalls++;
      if (params.get('key') !== 'GOODKEY') return resp(200, { error: 'incorrect API key' });
      return resp(200, { order: 3373000 });
    }
    if (action === 'status') return resp(200, { status: 'In progress', remains: '0' });
    if (action === 'balance') return resp(200, { balance: '2.19', currency: 'USD' });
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
    if (method === 'POST') {
      const val = JSON.parse(opts.body);
      const key = '-N' + Math.random().toString(36).slice(2, 10);
      setNode(path + '/' + key, val);
      return resp(200, { name: key });
    }
    if (method === 'DELETE') {
      setNode(path, null);
      return resp(200, null);
    }
  }
  return resp(404, { error: 'not found: ' + u });
};

let adminApi = require('./api/admin.js');
let orderApi = require('./api/order.js');
let lib = require('./lib/admin.js');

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

  // --- v15.5: charge = FULL price, profit 0 ---
  t('saadChargeFor tt-like x1000 = 250 (full price)', (await lib.saadChargeFor('tt-like', 1000, undefined)) === 250);
  t('saadChargeFor tt-9633 x2000 = 50 (full price)', (await lib.saadChargeFor('tt-9633', 2000, undefined)) === 50);
  t('saadChargeFor unknown service -> null', (await lib.saadChargeFor('no-such', 1000, undefined)) === null);
  let sp = await callApi(adminApi, { action: 'setPrices', overrides: { 'tt-like': 300 } }, masterTok);
  t('setPrices override 300 -> 200', sp.status === 200, JSON.stringify(sp.body));
  t('saadChargeFor uses priceOverrides (300 = full override price)', (await lib.saadChargeFor('tt-like', 1000, undefined)) === 300);
  await callApi(adminApi, { action: 'setPrices', overrides: { 'tt-like': 250 } }, masterTok);

  // --- add: paid order -> charge = total, saadProfit 0 ---
  let addOk = await callApi(orderApi, { action: 'add', orderId: 'SM-9536' }, saadTok);
  t('add paid order -> 200, charge 250, balance 750, profit 0', addOk.status === 200 && addOk.body.charge === 250 && addOk.body.newBalance === 750 && addOk.body.providerOrderId === 3373000, JSON.stringify(addOk.body));
  t('add paid: order record updated, saadCharge 250, saadProfit 0', DB.smmOrders['SM-9536'].status === 'In Progress' && DB.smmOrders['SM-9536'].saadCharge === 250 && DB.smmOrders['SM-9536'].saadProfit === 0, JSON.stringify(DB.smmOrders['SM-9536']));
  let add9633 = await callApi(orderApi, { action: 'add', orderId: 'SM-9633' }, saadTok);
  t('add tt-9633 x2000 -> charge 50, balance 700, profit 0', add9633.status === 200 && add9633.body.charge === 50 && add9633.body.newBalance === 700, JSON.stringify(add9633.body));
  t('add tt-9633: record saadCharge 50, saadProfit 0', DB.smmOrders['SM-9633'].saadCharge === 50 && DB.smmOrders['SM-9633'].saadProfit === 0, JSON.stringify(DB.smmOrders['SM-9633']));
  let unpaid = await callApi(orderApi, { action: 'add', orderId: 'SM-6778' }, saadTok);
  t('add unpaid order -> 400, wallet untouched, provider not called', unpaid.status === 400 && DB.saadWallet.balance === 700 && addCalls === 2, 'bal=' + DB.saadWallet.balance + ' calls=' + addCalls);

  // --- client (jsdom) ---
  const fs = require('fs');
  const { JSDOM } = require('/home/hatch/workspace/.tools/jsdom-test/node_modules/jsdom');
  const html = fs.readFileSync('/home/hatch/workspace/smm-v13-work/index.html', 'utf8');
  const dom = new JSDOM(html, {
    url: 'https://saad-jutt-smm-panel.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.confirm = () => true;
      window.alert = () => {};
      window.fetch = async (url, opts = {}) => {
        const b = JSON.parse((opts && opts.body) || '{}');
        if (b.action === 'avgTimes') {
          return { json: async () => ({ avgTimes: { '10029': '1 hour 48 minutes', '9679': '22 minutes' } }) };
        }
        return { json: async () => ({}) };
      };
      window.localStorage.setItem('smmOrders', JSON.stringify({
        'SM-9536': { id: 'SM-9536', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', paid: true, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
        'SM-1589': { id: 'SM-1589', service: 'TikTok Saves', serviceId: 'tt-save', fsId: 10362, qty: 100, total: 3, status: 'Completed', paid: true, providerOrderId: 3371587, saadCharge: 206, saadProfit: 44, link: 'https://www.tiktok.com/t/ZPNaRkAcx/', name: 'Sajeel Raza', phone: '03061601587' },
        'SM-9633': { id: 'SM-9633', service: 'TikTok Video Views — Non Drop, 20M/Day', serviceId: 'tt-9633', fsId: 9633, qty: 2000, total: 50, status: 'Completed', paid: false, providerOrderId: 3372882, saadCharge: 50, saadProfit: 0, link: 'https://www.tiktok.com/@banti.mayo/video/7714582410266037587', name: 'Saad jutt', phone: '03000851638' }
      }));
    }
  });
  const d = dom.window.document;
  const w = dom.window;
  await new Promise(r => setTimeout(r, 300));

  t('page script loads without crash', !!d.getElementById('saadAdminList'));
  t('saad earning box REMOVED from Saad Admin', !d.getElementById('saadMyEarningBox'));
  t('saad balance box still there', !!d.getElementById('saadMyBalanceBox'));
  t('client saadChargeFor tt-like x1000 = 250', w.saadChargeFor({ serviceId: 'tt-like', qty: 1000 }) === 250);
  t('client saadChargeFor tt-9633 x2000 = 50', w.saadChargeFor({ serviceId: 'tt-9633', qty: 2000 }) === 50);

  w.loadAdmin();
  const stats = d.getElementById('adminStats').textContent;
  t('master stats: Tumhara Faida = Rs 228 (206 old + 22 new)', stats.includes('Tumhara Faida: Rs 228'), stats);
  t('master stats: no Saad ka Faida anymore', !stats.includes('Saad ka Faida'), stats);

  w.loadSaadAdmin();
  const saadHtml = d.getElementById('saadAdminList').innerHTML;
  t('saad list still renders (Video kholo + pill regression)', saadHtml.includes('Video kholo') && saadHtml.includes('stpill'));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
