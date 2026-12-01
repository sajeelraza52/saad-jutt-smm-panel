#!/usr/bin/env node
// v14 test: server RTDB access via REST + OAuth2 token (Admin SDK WebSocket
// ki jagah). fetch stub = in-memory RTDB (ETag ke saath) + provider API.
// Run: node test-v14.js (from ~/workspace/smm-v13-work)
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

// ---- firebase-admin stub (sirf cert + token ke liye) ----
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
    'SM-4219': { id: 'SM-4219', status: 'Completed', total: 25 },
    'SM-9785': { id: 'SM-9785', status: 'Pending', total: 125 }
  },
  'saadWallet': { balance: 200 },
  'saadAdmin': { enabled: true },
  'priceOverrides': {}
};
const ETAGS = new Map(); // path -> version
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
// Ek dafa 412 force karo (transaction retry test ke liye).
let force412Once = false;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  // ---- provider API ----
  if (u.startsWith('https://fastsmmstore.com/api/v2')) {
    const params = new URLSearchParams(opts.body || '');
    const action = params.get('action');
    const key = params.get('key');
    if (action === 'add') {
      if (key === 'DUMMY') return resp(200, { error: 'incorrect API key or user disabled' });
      return resp(200, { order: 9999999 });
    }
    if (action === 'balance') return resp(200, { balance: '2.19', currency: 'USD' });
    if (action === 'status') return resp(200, { status: 'Completed', remains: '0' });
    return resp(200, { error: 'unknown action' });
  }
  // ---- RTDB REST (access_token query param se auth) ----
  if (u.startsWith('https://saad-smm-panel-default-rtdb.firebaseio.com/')) {
    const q = new URL(u).searchParams;
    if (q.get('access_token') !== 'fake-token') return resp(401, { error: 'Unauthorized request.' });
    const path = decodeURIComponent(u.replace('https://saad-smm-panel-default-rtdb.firebaseio.com/', '').split('?')[0].replace(/\.json$/, ''));
    if (method === 'GET') {
      const v = getNode(path);
      return resp(200, v === undefined ? null : v, etagFor(path));
    }
    if (method === 'PUT') {
      if (force412Once) { force412Once = false; return resp(412, { error: 'Precondition Failed' }); }
      const ifMatch = (opts.headers || {})['If-Match'];
      if (ifMatch && ifMatch !== etagFor(path)) return resp(412, { error: 'Precondition Failed' });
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

const adminApi = require('./api/admin.js');
const orderApi = require('./api/order.js');
const lib = require('./lib/admin.js');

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
  // 1. diag: project + tokenOk
  let d = await callApi(adminApi, { action: 'diag' });
  t('diag project + tokenOk', d.status === 200 && d.body.project === 'saad-smm-panel' && d.body.tokenOk === true, JSON.stringify(d.body));
  // 2. login wrong password -> 401
  let bad = await callApi(adminApi, { action: 'login', email: 'sjut9753@gmail.com', password: 'nope' });
  t('login wrong password -> 401', bad.status === 401, bad.status);
  // 3. login unknown email -> 401
  let unk = await callApi(adminApi, { action: 'login', email: 'nobody@example.com', password: 'x' });
  t('login unknown email -> 401', unk.status === 401, unk.status);
  // 4. login good (saad) -> 200 + token
  let ok = await callApi(adminApi, { action: 'login', email: 'sjut9753@gmail.com', password: 'SaadPass123' });
  t('login saad good -> 200 + token', ok.status === 200 && !!ok.body.token && ok.body.role === 'saad', JSON.stringify(ok.body));
  const saadTok = ok.body.token;
  // 5. login good (master) -> 200
  let mok = await callApi(adminApi, { action: 'login', email: 'razasajeel52@gmail.com', password: 'MasterPass123' });
  t('login master good -> 200', mok.status === 200 && mok.body.role === 'master', JSON.stringify(mok.body));
  const masterTok = mok.body.token;
  // 6. saadEnabled public -> 200 true
  let se = await callApi(adminApi, { action: 'saadEnabled' });
  t('saadEnabled public -> 200 true', se.status === 200 && se.body.enabled === true, JSON.stringify(se.body));
  // 7. orders without token -> 401
  let o401 = await callApi(adminApi, { action: 'orders' });
  t('orders no token -> 401', o401.status === 401, o401.status);
  // 8. orders with saad token -> 200, has SM-4219
  let ord = await callApi(adminApi, { action: 'orders' }, saadTok);
  t('orders with token -> 200', ord.status === 200 && ord.body.orders['SM-4219'].status === 'Completed', JSON.stringify(ord.body).slice(0, 120));
  // 9. wallet -> 200, balance 200
  let w = await callApi(adminApi, { action: 'wallet' }, saadTok);
  t('wallet -> 200', w.status === 200 && w.body.balance === 200, JSON.stringify(w.body));
  // 10. setWallet as saad -> 403
  let sw403 = await callApi(adminApi, { action: 'setWallet', value: 500 }, saadTok);
  t('setWallet as saad -> 403', sw403.status === 403, sw403.status);
  // 11. setWallet as master -> 200
  let sw = await callApi(adminApi, { action: 'setWallet', value: 600 }, masterTok);
  t('setWallet as master -> 200', sw.status === 200 && sw.body.balance === 600, JSON.stringify(sw.body));
  // 12. addWallet as master -> 600 + 100 = 700
  let aw = await callApi(adminApi, { action: 'addWallet', amount: 100 }, masterTok);
  t('addWallet -> 700', aw.status === 200 && aw.body.balance === 700, JSON.stringify(aw.body));
  // 13. transaction retry: force one 412, addWallet should still succeed
  force412Once = true;
  let aw2 = await callApi(adminApi, { action: 'addWallet', amount: 50 }, masterTok);
  t('addWallet survives one 412 (retry)', aw2.status === 200 && aw2.body.balance === 750, JSON.stringify(aw2.body));
  // 14. setPrices valid -> 200; below cost -> 400
  let sp = await callApi(adminApi, { action: 'setPrices', overrides: { 'tt-like': 300 } }, masterTok);
  t('setPrices valid -> 200', sp.status === 200, JSON.stringify(sp.body));
  let spBad = await callApi(adminApi, { action: 'setPrices', overrides: { 'tt-like': 10 } }, masterTok);
  t('setPrices below cost -> 400', spBad.status === 400, JSON.stringify(spBad.body));
  // 15. updateOrder + deleteOrder
  let uo = await callApi(adminApi, { action: 'updateOrder', id: 'SM-9785', patch: { status: 'In Progress' } }, masterTok);
  t('updateOrder -> 200', uo.status === 200 && DB.smmOrders['SM-9785'].status === 'In Progress', JSON.stringify(uo.body));
  let del = await callApi(adminApi, { action: 'deleteOrder', id: 'SM-9785' }, masterTok);
  t('deleteOrder -> 200', del.status === 200 && !DB.smmOrders['SM-9785'], JSON.stringify(del.body));
  // 16. order add (v15 contract: orderId only, order must be Paid):
  // charge for tt-view x5000 = Rs 80; balance 750 -> 670
  DB.smmOrders['SM-ADD1'] = { id: 'SM-ADD1', service: 'TikTok Views', serviceId: 'tt-view', fsId: 9754, qty: 5000, total: 125, unitPrice: 25, status: 'Pending', paid: true, link: 'https://tiktok.com/@x/video/1', name: 'T', phone: '03001112233' };
  let add = await callApi(orderApi, { action: 'add', orderId: 'SM-ADD1' }, saadTok);
  t('order add success -> 200, charge 80, balance 670', add.status === 200 && add.body.charge === 80 && add.body.newBalance === 670 && add.body.providerOrderId === 9999999, JSON.stringify(add.body));
  t('order add updates order record server-side', DB.smmOrders['SM-ADD1'].status === 'In Progress' && DB.smmOrders['SM-ADD1'].providerOrderId === 9999999 && DB.smmOrders['SM-ADD1'].saadCharge === 80, JSON.stringify(DB.smmOrders['SM-ADD1']));
  // 16b. unpaid order -> 400
  DB.smmOrders['SM-ADD0'] = { id: 'SM-ADD0', service: 'TikTok Views', serviceId: 'tt-view', fsId: 9754, qty: 5000, total: 125, unitPrice: 25, status: 'Pending', paid: false, link: 'https://tiktok.com/@x/video/1', name: 'T', phone: '03001112233' };
  let addUnpaid = await callApi(orderApi, { action: 'add', orderId: 'SM-ADD0' }, saadTok);
  t('order add unpaid -> 400', addUnpaid.status === 400 && DB.saadWallet.balance === 670, JSON.stringify(addUnpaid.body) + ' bal=' + DB.saadWallet.balance);
  // 17. order add insufficient balance: set wallet 10, try charge 80 -> 400, balance untouched
  await callApi(adminApi, { action: 'setWallet', value: 10 }, masterTok);
  DB.smmOrders['SM-ADD2'] = { id: 'SM-ADD2', service: 'TikTok Views', serviceId: 'tt-view', fsId: 9754, qty: 5000, total: 125, unitPrice: 25, status: 'Pending', paid: true, link: 'https://tiktok.com/@x/video/1', name: 'T', phone: '03001112233' };
  let addPoor = await callApi(orderApi, { action: 'add', orderId: 'SM-ADD2' }, saadTok);
  t('order add insufficient balance -> 400, balance stays 10', addPoor.status === 400 && DB.saadWallet.balance === 10, JSON.stringify(addPoor.body) + ' bal=' + DB.saadWallet.balance);
  // 18. provider failure -> 502 + refund (balance back)
  await callApi(adminApi, { action: 'setWallet', value: 600 }, masterTok);
  process.env.FASTSMM_API_KEY = 'DUMMY';
  DB.smmOrders['SM-ADD3'] = { id: 'SM-ADD3', service: 'TikTok Views', serviceId: 'tt-view', fsId: 9754, qty: 5000, total: 125, unitPrice: 25, status: 'Pending', paid: true, link: 'https://tiktok.com/@x/video/1', name: 'T', phone: '03001112233' };
  let addFail = await callApi(orderApi, { action: 'add', orderId: 'SM-ADD3' }, saadTok);
  t('provider rejects dummy key -> 502 + refund (balance back to 600)', addFail.status === 502 && DB.saadWallet.balance === 600, JSON.stringify(addFail.body) + ' bal=' + DB.saadWallet.balance);
  process.env.FASTSMM_API_KEY = 'GOODKEY';
  // 19. order balance/status (provider)
  let ob = await callApi(orderApi, { action: 'balance' }, saadTok);
  t('order balance -> 200', ob.status === 200 && ob.body.balance === '2.19', JSON.stringify(ob.body));
  let os = await callApi(orderApi, { action: 'status', order: '9999999' }, saadTok);
  t('order status -> 200', os.status === 200 && os.body.provider.status === 'Completed', JSON.stringify(os.body));
  // 20. order without token -> 401
  let oNoTok = await callApi(orderApi, { action: 'balance' });
  t('order no token -> 401', oNoTok.status === 401, oNoTok.status);
  // 21. saadChargeFor via REST (priceOverrides from test 14: tt-like 300)
  const charge = await lib.saadChargeFor('tt-like', 1000, undefined);
  // cost tt-like 161.18, price override 300 -> per1000 = round(161.18 + (300-161.18)/2) = round(230.59) = 231
  t('saadChargeFor uses priceOverrides (231)', charge === 231, 'charge=' + charge);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('TEST CRASH:', e); process.exit(1); });
