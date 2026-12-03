#!/usr/bin/env node
// v16 test (v15 features): Paid gate, Partial refund, unique IDs, link check,
// Track Order phone gate, updateOrder role hardening, rateCheck, refill,
// activity log, service search, refill button.
// (Provider URL ab env var FASTSMM_API_URL se aati hai — v15.2, Vercel mein set.)
// Run: node test-v16.js (from ~/workspace/smm-v13-work)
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
    'SM-6778': { id: 'SM-6778', service: 'TikTok Followers', serviceId: 'tt-fol', fsId: 10029, qty: 1000, total: 650, status: 'Pending', paid: false, link: 'https://www.tiktok.com/t/ZPNaJdxCk/', name: 'Saad jutt', phone: '03000851638' },
    'SM-9536': { id: 'SM-9536', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', paid: true, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
    'SM-1589': { id: 'SM-1589', service: 'TikTok Saves', serviceId: 'tt-save', fsId: 10362, qty: 100, total: 3, status: 'Completed', paid: true, providerOrderId: 3371587, link: 'https://www.tiktok.com/t/ZPNaRkAcx/', name: 'Sajeel Raza', phone: '03061601587' },
    'SM-PART': { id: 'SM-PART', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'In Progress', paid: true, providerOrderId: 3372000, saadCharge: 206, saadProfit: 44, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
    'SM-CANC': { id: 'SM-CANC', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'In Progress', paid: true, providerOrderId: 3372001, saadCharge: 206, saadProfit: 44, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
    'SM-EDIT': { id: 'SM-EDIT', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 100, total: 25, status: 'Pending', paid: false, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Test', phone: '03001112233' }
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
let lastAddParams = null;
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
        { service: 10362, name: 'TikTok Saves', rate: '0.007', average_time: '13' },
        { service: 9754, name: 'No Time Service', rate: '0.023' }
      ]);
    }
    if (action === 'add') {
      addCalls++;
      lastAddParams = Object.fromEntries(params.entries());
      if (params.get('key') !== 'GOODKEY') return resp(200, { error: 'incorrect API key' });
      return resp(200, { order: 3373000 });
    }
    if (action === 'status') {
      const o = params.get('order');
      if (o === '3372000') return resp(200, { status: 'Partial', remains: '400' });
      if (o === '3372001') return resp(200, { status: 'Canceled', remains: '500' });
      if (o === '3373000') return resp(200, { status: 'Completed', remains: '0' });
      return resp(200, { status: 'In progress', remains: '0' });
    }
    if (action === 'refill') {
      if (params.get('order') === '3371587') return resp(200, { refill: 3374000 });
      return resp(200, { error: 'refill not available' });
    }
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
function logEntries() { return Object.values(DB.adminLog || {}); }

(async () => {
  // --- login tokens ---
  let sok = await callApi(adminApi, { action: 'login', email: 'sjut9753@gmail.com', password: 'SaadPass123' });
  const saadTok = sok.body.token;
  let mok = await callApi(adminApi, { action: 'login', email: 'razasajeel52@gmail.com', password: 'MasterPass123' });
  const masterTok = mok.body.token;
  t('login tokens issued', !!saadTok && !!masterTok);

  // --- add: no orderId -> 400 ---
  let noId = await callApi(orderApi, { action: 'add', service: 9679, quantity: 1000, link: 'https://x', serviceId: 'tt-like' }, saadTok);
  t('add without orderId -> 400', noId.status === 400, JSON.stringify(noId.body));

  // --- add: unpaid order -> 400, wallet untouched, provider NOT called ---
  let unpaid = await callApi(orderApi, { action: 'add', orderId: 'SM-6778' }, saadTok);
  t('add unpaid order -> 400', unpaid.status === 400 && /Payment confirm/.test(unpaid.body.error || ''), JSON.stringify(unpaid.body));
  t('add unpaid: wallet untouched + provider not called', DB.saadWallet.balance === 1000 && addCalls === 0, 'bal=' + DB.saadWallet.balance + ' calls=' + addCalls);

  // --- add: paid order -> 200, charge 250 (full price, v15.5), balance 750, order updated, log ---
  let addOk = await callApi(orderApi, { action: 'add', orderId: 'SM-9536' }, saadTok);
  t('add paid order -> 200, charge 250, balance 750', addOk.status === 200 && addOk.body.charge === 250 && addOk.body.newBalance === 750 && addOk.body.providerOrderId === 3373000, JSON.stringify(addOk.body));
  t('add paid: order record updated server-side', DB.smmOrders['SM-9536'].status === 'In Progress' && DB.smmOrders['SM-9536'].providerOrderId === 3373000 && DB.smmOrders['SM-9536'].saadCharge === 250 && DB.smmOrders['SM-9536'].saadProfit === 0, JSON.stringify(DB.smmOrders['SM-9536']));
  t('add paid: adminLog has send entry', logEntries().some(e => e.action === 'send' && e.orderId === 'SM-9536'), JSON.stringify(logEntries()));

  // --- add: same order again -> 400 ---
  let addAgain = await callApi(orderApi, { action: 'add', orderId: 'SM-9536' }, saadTok);
  t('add same order again -> 400', addAgain.status === 400, JSON.stringify(addAgain.body));

  // --- add: tampered body ignored — server uses ORDER fields ---
  DB.smmOrders['SM-TAMPER'] = { id: 'SM-TAMPER', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', paid: true, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'T', phone: '03001112233' };
  let tamper = await callApi(orderApi, { action: 'add', orderId: 'SM-TAMPER', service: 99999, quantity: 5000, link: 'https://evil.example/x', serviceId: 'tt-fol' }, saadTok);
  t('add tampered body -> still order fields, charge 250', tamper.status === 200 && tamper.body.charge === 250 && lastAddParams.service === '9679' && lastAddParams.quantity === '1000' && lastAddParams.link === 'https://vt.tiktok.com/ZSsfsN6Tr/', JSON.stringify(tamper.body) + ' params=' + JSON.stringify(lastAddParams));

  // --- syncStatus: Partial -> refund 82 (206 * 400/1000), once only ---
  let part = await callApi(orderApi, { action: 'syncStatus', orderId: 'SM-PART' }, saadTok);
  t('syncStatus Partial -> refund 82, status Partial', part.status === 200 && part.body.refunded === 82 && part.body.status === 'Partial', JSON.stringify(part.body));
  t('syncStatus Partial: wallet 582, partialRefunded set', DB.saadWallet.balance === 582 && DB.smmOrders['SM-PART'].partialRefunded === true && DB.smmOrders['SM-PART'].partialRefund === 82 && DB.smmOrders['SM-PART'].status === 'Partial', 'bal=' + DB.saadWallet.balance);
  let part2 = await callApi(orderApi, { action: 'syncStatus', orderId: 'SM-PART' }, saadTok);
  t('syncStatus Partial again -> no double refund', part2.status === 200 && part2.body.refunded === 0 && DB.saadWallet.balance === 582, JSON.stringify(part2.body) + ' bal=' + DB.saadWallet.balance);

  // --- syncStatus: Cancelled -> refund 103 (206 * 500/1000) ---
  let canc = await callApi(orderApi, { action: 'syncStatus', orderId: 'SM-CANC' }, saadTok);
  t('syncStatus Cancelled -> refund 103', canc.status === 200 && canc.body.refunded === 103 && canc.body.status === 'Cancelled' && DB.saadWallet.balance === 685, JSON.stringify(canc.body) + ' bal=' + DB.saadWallet.balance);

  // --- syncStatus: Completed order -> refunded 0 ---
  let comp = await callApi(orderApi, { action: 'syncStatus', orderId: 'SM-1589' }, saadTok);
  t('syncStatus Completed -> refunded 0', comp.status === 200 && comp.body.refunded === 0, JSON.stringify(comp.body));

  // --- refill: refillable order -> 200; non-refillable -> 502 ---
  let refOk = await callApi(orderApi, { action: 'refill', orderId: 'SM-1589' }, saadTok);
  t('refill refillable order -> 200', refOk.status === 200 && refOk.body.refill === 3374000, JSON.stringify(refOk.body));
  let refNo = await callApi(orderApi, { action: 'refill', orderId: 'SM-9536' }, saadTok);
  t('refill non-refillable -> 502', refNo.status === 502, JSON.stringify(refNo.body));

  // --- updateOrder hardening ---
  let uCharge = await callApi(adminApi, { action: 'updateOrder', id: 'SM-6778', patch: { saadCharge: 1 } }, saadTok);
  t('updateOrder saad sets saadCharge -> 403', uCharge.status === 403, JSON.stringify(uCharge.body));
  let uStatus = await callApi(adminApi, { action: 'updateOrder', id: 'SM-6778', patch: { status: 'Completed' } }, saadTok);
  t('updateOrder saad sets status Completed -> 403', uStatus.status === 403, JSON.stringify(uStatus.body));
  let uPaid = await callApi(adminApi, { action: 'updateOrder', id: 'SM-6778', patch: { paid: true } }, saadTok);
  t('updateOrder saad sets paid -> 200', uPaid.status === 200 && DB.smmOrders['SM-6778'].paid === true, JSON.stringify(uPaid.body));
  let uLinkSent = await callApi(adminApi, { action: 'updateOrder', id: 'SM-1589', patch: { link: 'https://x.com/y' } }, saadTok);
  t('updateOrder saad edits link on sent order -> 403', uLinkSent.status === 403, JSON.stringify(uLinkSent.body));
  let uLinkOk = await callApi(adminApi, { action: 'updateOrder', id: 'SM-EDIT', patch: { link: 'https://www.tiktok.com/@mr_saad_jutt_' } }, saadTok);
  t('updateOrder saad edits link on Pending -> 200', uLinkOk.status === 200 && DB.smmOrders['SM-EDIT'].link === 'https://www.tiktok.com/@mr_saad_jutt_', JSON.stringify(uLinkOk.body));
  let uCancel = await callApi(adminApi, { action: 'updateOrder', id: 'SM-EDIT', patch: { status: 'Cancelled' } }, saadTok);
  t('updateOrder saad cancels Pending -> 200', uCancel.status === 200 && DB.smmOrders['SM-EDIT'].status === 'Cancelled', JSON.stringify(uCancel.body));
  let uMaster = await callApi(adminApi, { action: 'updateOrder', id: 'SM-9536', patch: { saadCharge: 206 } }, masterTok);
  t('updateOrder master sets saadCharge -> 200', uMaster.status === 200, JSON.stringify(uMaster.body));

  // --- deleteOrder logs ---
  let dOk = await callApi(adminApi, { action: 'deleteOrder', id: 'SM-6778' }, saadTok);
  t('deleteOrder saad Pending -> 200 + log entry', dOk.status === 200 && !DB.smmOrders['SM-6778'] && logEntries().some(e => e.action === 'delete' && e.orderId === 'SM-6778'), JSON.stringify(logEntries()));

  // --- activity: master 200 (has send/delete/partial-refund), saad 403 ---
  let act = await callApi(adminApi, { action: 'activity' }, masterTok);
  const acts = (act.body.activity || []).map(a => a.action);
  t('activity master -> 200, has send/delete/partial-refund', act.status === 200 && acts.includes('send') && acts.includes('delete') && acts.includes('partial-refund'), JSON.stringify(acts));
  let act403 = await callApi(adminApi, { action: 'activity' }, saadTok);
  t('activity saad -> 403', act403.status === 403, JSON.stringify(act403.body));

  // --- rateCheck: master 200 — tt-fol LOSS (suggested 1170), tt-like WARN (330) ---
  let rc = await callApi(adminApi, { action: 'rateCheck' }, masterTok);
  const flagged = rc.body.flagged || [];
  const fol = flagged.find(f => f.id === 'tt-fol');
  const like = flagged.find(f => f.id === 'tt-like');
  t('rateCheck flags tt-fol LOSS suggested 1170', rc.status === 200 && fol && fol.level === 'loss' && fol.suggested === 1170 && fol.liveCost === 730, JSON.stringify(flagged));
  t('rateCheck flags tt-like WARN suggested 330', like && like.level === 'warn' && like.suggested === 330, JSON.stringify(flagged));
  t('rateCheck does not flag unchanged services', !flagged.find(f => f.id === 'tt-save') && !flagged.find(f => f.id === 'tt-9754'), JSON.stringify(flagged));
  let rc403 = await callApi(adminApi, { action: 'rateCheck' }, saadTok);
  t('rateCheck saad -> 403', rc403.status === 403, JSON.stringify(rc403.body));

  // --- avgTimes regression (env URL) ---
  let av = await callApi(adminApi, { action: 'avgTimes' });
  t('avgTimes public -> 200 + formatted map', av.status === 200 && av.body.avgTimes['10029'] === '1 hour 48 minutes' && av.body.avgTimes['9679'] === '22 minutes', JSON.stringify(av.body));

  // --- FASTSMM_API_URL missing -> 500/503 (v15.2 env version) ---
  const savedUrl = process.env.FASTSMM_API_URL;
  delete process.env.FASTSMM_API_URL;
  delete require.cache[require.resolve('./api/order.js')];
  delete require.cache[require.resolve('./api/admin.js')];
  const orderApiNoUrl = require('./api/order.js');
  const adminApiNoUrl = require('./api/admin.js');
  let noUrlAdd = await callApi(orderApiNoUrl, { action: 'add', orderId: 'SM-6778' }, saadTok);
  t('add without FASTSMM_API_URL -> 500', noUrlAdd.status === 500 && /FASTSMM_API_URL/.test(noUrlAdd.body.error || ''), JSON.stringify(noUrlAdd.body));
  let noUrlAvg = await callApi(adminApiNoUrl, { action: 'avgTimes' });
  t('avgTimes without FASTSMM_API_URL -> 503', noUrlAvg.status === 503 && /FASTSMM_API_URL/.test(noUrlAvg.body.error || ''), JSON.stringify(noUrlAvg.body));
  process.env.FASTSMM_API_URL = savedUrl;

  // --- client (jsdom) ---
  const fs = require('fs');
  const { JSDOM } = require('/home/hatch/workspace/.tools/jsdom-test/node_modules/jsdom');
  const html = fs.readFileSync('/home/hatch/workspace/smm-v13-work/index.html', 'utf8');
  let alerts = [];
  const dom = new JSDOM(html, {
    url: 'https://saad-jutt-smm-panel.vercel.app/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.confirm = () => true;
      window.alert = (m) => { alerts.push(String(m)); };
      window.fetch = async (url, opts = {}) => {
        const b = JSON.parse((opts && opts.body) || '{}');
        if (b.action === 'avgTimes') {
          return { json: async () => ({ avgTimes: { '10029': '1 hour 48 minutes', '9679': '22 minutes' } }) };
        }
        return { json: async () => ({}) };
      };
      window.localStorage.setItem('smmOrders', JSON.stringify({
        'SM-6778': { id: 'SM-6778', service: 'TikTok Followers', serviceId: 'tt-fol', fsId: 10029, qty: 1000, total: 650, status: 'Pending', paid: false, link: 'https://www.tiktok.com/t/ZPNaJdxCk/', name: 'Saad jutt', phone: '03000851638' },
        'SM-9536': { id: 'SM-9536', service: 'TikTok Likes', serviceId: 'tt-like', fsId: 9679, qty: 1000, total: 250, status: 'Pending', paid: true, link: 'https://vt.tiktok.com/ZSsfsN6Tr/', name: 'Sajeel likes', phone: '03061601587' },
        'SM-1589': { id: 'SM-1589', service: 'TikTok Saves', serviceId: 'tt-save', fsId: 10362, qty: 100, total: 3, status: 'Completed', paid: true, providerOrderId: 3371587, link: 'https://www.tiktok.com/t/ZPNaRkAcx/', name: 'Sajeel Raza', phone: '03061601587' }
      }));
    }
  });
  const d = dom.window.document;
  const w = dom.window;
  await new Promise(r => setTimeout(r, 300));

  t('page script loads without crash', !!d.getElementById('saadAdminList'));

  // makeOrderId: unique + format
  const ids = new Set();
  for (let i = 0; i < 1000; i++) ids.add(w.makeOrderId());
  t('makeOrderId: 1000 unique, SM- prefix', ids.size === 1000 && [...ids].every(id => /^SM-[0-9A-Z]+$/.test(id)));

  // linkCheck (SERVICES const window par nahi milta — sirf name chahiye)
  const folSvc = { name: 'TikTok Followers', plat: 'tt', platName: 'TikTok' };
  const likeSvc = { name: 'TikTok Likes', plat: 'tt', platName: 'TikTok' };
  t('linkCheck: follower + video link -> blocked', w.linkCheck(folSvc, 'https://www.tiktok.com/@mr_saad_jutt_/video/7713100187866025230').ok === false);
  t('linkCheck: follower + photo link -> blocked', w.linkCheck(folSvc, 'https://www.tiktok.com/@mr_saad_jutt_/photo/7713100187866025230').ok === false);
  t('linkCheck: follower + short link -> blocked', w.linkCheck(folSvc, 'https://www.tiktok.com/t/ZPNaJdxCk/').ok === false);
  t('linkCheck: follower + profile link -> ok', w.linkCheck(folSvc, 'https://www.tiktok.com/@mr_saad_jutt_').ok === true);
  t('linkCheck: likes + video link -> ok', w.linkCheck(likeSvc, 'https://vt.tiktok.com/ZSsfsN6Tr/').ok === true);
  t('linkCheck: likes + short link -> ok', w.linkCheck(likeSvc, 'https://vt.tiktok.com/ZSsfsN6Tr/').ok === true);

  // trackOrder phone gate
  d.getElementById('trackId').value = 'SM-9536';
  d.getElementById('trackPhone').value = '';
  w.trackOrder();
  t('trackOrder: no phone -> asks for number', d.getElementById('trackResult').textContent.includes('number bhi likho'));
  d.getElementById('trackPhone').value = '03000000000';
  w.trackOrder();
  t('trackOrder: wrong phone -> mismatch', d.getElementById('trackResult').textContent.includes('match nahi karta'));
  d.getElementById('trackPhone').value = '03061601587';
  w.trackOrder();
  t('trackOrder: right phone -> shows order', d.getElementById('trackResult').textContent.includes('SM-9536') && d.getElementById('trackResult').textContent.includes('Pending'));
  d.getElementById('trackPhone').value = '923061601587';
  w.trackOrder();
  t('trackOrder: 92-format phone also matches', d.getElementById('trackResult').textContent.includes('SM-9536'));

  // placeOrder: wrong link blocked, right link saves paid:false + unique id
  alerts = [];
  w.openOrder('tt-fol');
  t('order modal hint warns profile link', d.getElementById('mLinkHint').textContent.includes('PROFILE'));
  d.getElementById('mLink').value = 'https://www.tiktok.com/@mr_saad_jutt_/video/123';
  d.getElementById('mName').value = 'Test';
  d.getElementById('mPhone').value = '03001112233';
  w.placeOrder();
  t('placeOrder: follower + video link -> alert, no save', alerts.length === 1 && /PROFILE link/.test(alerts[0]));
  d.getElementById('mLink').value = 'https://www.tiktok.com/@mr_saad_jutt_';
  w.placeOrder();
  const saved = JSON.parse(w.localStorage.getItem('smmOrders') || '{}');
  const newOrder = Object.values(saved).find(o => o.name === 'Test' && o.serviceId === 'tt-fol');
  t('placeOrder: profile link saves order, paid false, new-style id', !!newOrder && newOrder.paid === false && /^SM-[0-9A-Z]+$/.test(newOrder.id), JSON.stringify(newOrder));

  // Saad list: unpaid -> Payment mili, no send; paid -> send; sent refillable -> Refill
  w.loadSaadAdmin();
  const saadHtml = d.getElementById('saadAdminList').innerHTML;
  t('saad list: unpaid order shows Payment mili, no send button', saadHtml.includes("markPaid('SM-6778', true)") && !saadHtml.includes("sendToProvider('SM-6778'"));
  t('saad list: paid order shows send button', saadHtml.includes("sendToProvider('SM-9536'"));
  t('saad list: sent refillable order shows Refill button', saadHtml.includes("refillOrder('SM-1589'"));
  t('saad list: sent order shows Unpaid karo toggle (v15.1)', saadHtml.includes("markPaid('SM-1589', false)"));
  t('saad list: shows Paid/Unpaid badges', saadHtml.includes('✓ Paid') && saadHtml.includes('✕ Unpaid'));

  // Master list: paid toggle buttons
  w.loadAdmin();
  const adminHtml = d.getElementById('adminList').innerHTML;
  t('master list: unpaid order has Paid karo toggle', adminHtml.includes("markPaid('SM-6778', true)"));
  t('master list: paid order has Unpaid karo toggle', adminHtml.includes("markPaid('SM-9536', false)"));

  // Service search
  d.getElementById('svcSearch').value = 'Followers';
  d.getElementById('svcSearch').dispatchEvent(new w.Event('input', { bubbles: true }));
  const gridTxt = d.getElementById('svcGrid').textContent;
  t('service search: Followers shows, Likes hidden', gridTxt.includes('TikTok Followers') && !gridTxt.includes('TikTok Likes'));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
