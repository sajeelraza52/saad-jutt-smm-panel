// lib/rtdb.js — RTDB REST client (v14).
// Admin SDK ka WebSocket client Vercel serverless mein latka rehta hai
// (read 10s+ timeout, jab ke project/URL/key sab theek hain — diag se
// prove hua: tokenOk true). REST (plain HTTPS) + OAuth2 access token
// reliable hai — token service account ki key se banta hai.
const lib = require('./admin.js');

let _token = null; // { access_token, exp }
async function getToken() {
  const now = Date.now();
  if (_token && _token.exp > now + 60000) return _token.access_token;
  const a = lib.getAdmin();
  const app = a.app.app(); // namespace -> App instance
  const cred = app.options && app.options.credential;
  if (!cred || typeof cred.getAccessToken !== 'function') {
    throw new Error('Service account credential nahi mili.');
  }
  const tok = await cred.getAccessToken();
  if (!tok || !tok.access_token) throw new Error('Access token nahi bana.');
  _token = { access_token: tok.access_token, exp: now + (tok.expires_in || 3600) * 1000 };
  return _token.access_token;
}

function dbUrl(path) {
  const a = lib.getAdmin();
  return a.databaseURL + '/' + String(path || '').replace(/^\/+/, '') + '.json';
}

async function rtdbFetch(path, method, body, extraHeaders) {
  const token = await getToken();
  // RTDB REST auth: access_token query param (Bearer header bhi chalta hai,
  // lekin query param sab se zyada documented tareeqa hai).
  const url = dbUrl(path) + '?access_token=' + encodeURIComponent(token);
  const r = await fetch(url, {
    method,
    headers: { ...(extraHeaders || {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('RTDB ' + r.status + ': ' + t.slice(0, 200));
  }
  return r;
}

async function get(path) {
  const r = await rtdbFetch(path, 'GET');
  return await r.json();
}
async function set(path, value) {
  await rtdbFetch(path, 'PUT', value);
}
// Push (POST) — naya child banata hai, key wapas deta hai (jaise admin log).
async function push(path, value) {
  const r = await rtdbFetch(path, 'POST', value);
  return await r.json();
}
async function update(path, patch) {
  await rtdbFetch(path, 'PATCH', patch);
}
async function remove(path) {
  await rtdbFetch(path, 'DELETE');
}

// ETag-based optimistic transaction (single numeric value ke liye).
// updateFn(current) -> naya value, ya undefined = abort (paisa nahi kat-ta).
// Returns { committed, value }. 412 aaye to retry (max 5).
async function transaction(path, updateFn, maxRetries) {
  maxRetries = maxRetries || 5;
  for (let i = 0; i < maxRetries; i++) {
    const token = await getToken();
    const url = dbUrl(path) + '?access_token=' + encodeURIComponent(token);
    const r = await fetch(url);
    if (!r.ok) throw new Error('RTDB ' + r.status);
    const etag = r.headers.get('etag');
    const cur = await r.json();
    const next = updateFn(cur);
    if (next === undefined) return { committed: false, value: cur };
    const headers = {};
    if (etag) headers['If-Match'] = etag;
    const w = await fetch(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify(next)
    });
    if (w.status === 412) continue; // kisi aur ne badal diya — dobara try karo
    if (!w.ok) throw new Error('RTDB ' + w.status);
    const val = await w.json();
    return { committed: true, value: val };
  }
  throw new Error('Transaction retry khatam — dobara try karo.');
}

module.exports = { get, set, update, remove, push, transaction, getToken };
