// lib/admin.js — v13 shared server helper (api/admin.js + api/order.js dono use karte hain).
// Kaam: (1) Firebase Admin SDK init (service account env var se),
// (2) 30-din session token banana + check karna (HMAC-SHA256, koi Google call nahi).
//
// Env vars (Vercel mein set karo — SETUP.txt dekho):
//   FIREBASE_SERVICE_ACCOUNT = poori service account JSON (Firebase Console >
//     Project Settings > Service accounts > Generate new private key)
//   MASTER_ADMIN_PASS, SAAD_ADMIN_PASS = admin passwords (mazboot, chat mein kabhi mat bhejo)
//   FASTSMM_API_KEY = provider key (pehle se set hai)
const crypto = require('crypto');

const SESSION_DAYS = 30;
const MASTER_EMAIL = 'razasajeel52@gmail.com';
const SAAD_EMAIL = 'sjut9753@gmail.com';

let _admin = null; // { app, db, sessionSecret }
let _adminError = null;

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

// Service account JSON parho + Admin SDK init karo (lazy, ek dafa).
// Phone se paste karte waqt JSON aksar toot jata hai — is liye 3 repair
// try karte hain (BOM hatana, curly quotes, private_key ke newlines).
function parseServiceAccount(raw) {
  raw = String(raw || '').replace(/^\uFEFF/, '').trim();
  try { return JSON.parse(raw); } catch (e) { /* neeche repair try karo */ }
  // Repair 1: phone keyboard ke curly quotes (" ") ko straight " banao.
  let fixed = raw.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
  try { return JSON.parse(fixed); } catch (e) { /* agla repair */ }
  // Repair 2: private_key ke andar wale \n (backslash-n) asal newline ban
  // gaye hon to sirf private_key ki value ke andar wale real newlines ko
  // wapas \n banao, phir parse karo.
  fixed = fixed.replace(/("private_key"\s*:\s*")([\s\S]*?)("\s*[,}])/g, (m, pre, val, post) => {
    return pre + val.replace(/\r?\n/g, '\\n') + post;
  });
  return JSON.parse(fixed);
}
function getAdmin() {
  if (_admin) return _admin;
  if (_adminError) throw _adminError;
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
    if (!raw) throw new Error('SETUP_INCOMPLETE');
    let sa;
    try { sa = parseServiceAccount(raw); }
    catch (e) { throw new Error('JSON_PARSE_FAIL'); }
    if (!sa.private_key || !sa.client_email || !sa.project_id) throw new Error('MISSING_FIELDS');
    const admin = require('firebase-admin');
    const databaseURL = 'https://' + sa.project_id + '-default-rtdb.firebaseio.com';
    if (!admin.apps.length) {
      try {
        admin.initializeApp({
          credential: admin.credential.cert(sa),
          databaseURL
        });
      } catch (e) { throw new Error('CERT_FAIL'); }
    }
    // Session sign karne ka secret — service account ki private_key se nikla
    // (alag env var nahi chahiye; key badlo to purane sessions khatam).
    const sessionSecret = crypto.createHmac('sha256', sa.private_key).update('smm-panel-session-v13').digest();
    _admin = { app: admin, sessionSecret, projectId: sa.project_id, databaseURL, clientEmail: sa.client_email };
    return _admin;
  } catch (e) {
    const msg = e.message === 'SETUP_INCOMPLETE'
      ? 'Server setup incomplete — FIREBASE_SERVICE_ACCOUNT env var nahi hai. SETUP.txt dekho.'
      : e.message === 'JSON_PARSE_FAIL'
      ? 'Service account JSON parse nahi ho raha — poora JSON dobara paste karo (shuru {"type":"service_account" se, end } par).'
      : e.message === 'MISSING_FIELDS'
      ? 'JSON mein private_key / client_email / project_id missing hai — ye service account JSON nahi lagta, poori file paste karo.'
      : e.message === 'CERT_FAIL'
      ? 'private_key ki format ghalat hai — JSON file dobara download karke paste karo.'
      : 'Service account key ghalat hai — JSON dobara paste karo (poori file).';
    _adminError = new Error(msg);
    throw _adminError;
  }
}

// Promise ko time limit do — warna latki hui call function ko hang kar deti hai.
function withTimeout(promise, ms, msg) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg)), ms);
  });
  return Promise.race([
    promise.then(v => { clearTimeout(timer); return v; }, e => { clearTimeout(timer); throw e; }),
    timeout
  ]);
}

// Diagnostic: kya service account ki key se OAuth2 token banta hai?
// Token ban gaya = key sahi hai (masla RTDB WebSocket connection ka hai).
// Token nahi bana = key ghalat/deleted hai (nayi key download karni hai).
async function diagAuth() {
  const a = getAdmin();
  // a.app is the firebase-admin NAMESPACE; the App instance is a.app.app().
  const app = a.app.app();
  const cred = app.options && app.options.credential;
  if (!cred || typeof cred.getAccessToken !== 'function') {
    return { project: a.projectId, dbUrl: a.databaseURL, tokenOk: false, tokenError: 'No credential' };
  }
  try {
    const tok = await withTimeout(cred.getAccessToken(), 15000, 'TOKEN_TIMEOUT');
    const ok = !!(tok && tok.access_token);
    let scope = null, aud = null;
    if (ok) {
      // Token ki scope + audience dekho (token khud kabhi return mat karo) —
      // RTDB ko firebase.database ya cloud-platform scope chahiye hota hai.
      try {
        const ti = await fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(tok.access_token));
        const info = await ti.json();
        scope = info.scope || null;
        aud = info.aud || null;
      } catch (e) { scope = null; aud = null; }
    }
    return { project: a.projectId, dbUrl: a.databaseURL, clientEmail: a.clientEmail, tokenOk: ok, scope, aud };
  } catch (e) {
    return { project: a.projectId, dbUrl: a.databaseURL, clientEmail: a.clientEmail, tokenOk: false, tokenError: e.message === 'TOKEN_TIMEOUT' ? 'Token timeout (15s)' : String(e.message || e).slice(0, 120) };
  }
}

// Password check (timing-safe): env var se compare karo.
function checkPassword(role, password) {
  const envName = role === 'master' ? 'MASTER_ADMIN_PASS' : 'SAAD_ADMIN_PASS';
  const expected = process.env[envName] || '';
  if (!expected || !password) return false;
  const a = crypto.createHash('sha256').update(String(password)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function roleForEmail(email) {
  const em = String(email || '').toLowerCase().trim();
  if (em === MASTER_EMAIL) return 'master';
  if (em === SAAD_EMAIL) return 'saad';
  return null;
}

// Session token: base64url(payload) + '.' + base64url(HMAC(payload))
function createToken(data) {
  const { sessionSecret } = getAdmin();
  const payload = Buffer.from(JSON.stringify({
    ...data,
    exp: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000
  })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = b64url(crypto.createHmac('sha256', sessionSecret).update(payload).digest());
  return payload + '.' + sig;
}
function createSession(role) { return createToken({ role }); }

// Authorization header se token nikalo + signature/expiry check karo.
function verifyToken(req) {
  try {
    const hh = req.headers.authorization || '';
    const token = hh.startsWith('Bearer ') ? hh.slice(7).trim() : '';
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const { sessionSecret } = getAdmin();
    const expect = b64url(crypto.createHmac('sha256', sessionSecret).update(parts[0]).digest());
    const a = Buffer.from(expect);
    const b = Buffer.from(parts[1]);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(unb64url(parts[0]).toString('utf8'));
    if (!data || !data.exp || data.exp <= Date.now()) return null;
    return data;
  } catch (e) {
    return null;
  }
}
function verifySession(req) {
  const data = verifyToken(req);
  if (!data || (data.role !== 'master' && data.role !== 'saad')) return null;
  return { role: data.role };
}

// Saad charge (server-side, client ke bheje hue charge par bharosa nahi):
// cost lib/costs.js se, price = priceOverrides (RTDB, REST se) ya default price.
// v15.5: Saad ko panel se koi profit nahi — wallet se POORI price kat-ti hai.
// Saad apni kamai apne customer se karta hai (WhatsApp par apna rate lagata hai).
// Faida (price - cost) poora Sajeel ka; saadProfit is liye 0 hota hai.
async function saadChargeFor(serviceId, qty, unitPrice) {
  const rtdb = require('./rtdb.js');
  const COSTS = require('./costs.js');
  const c = COSTS[serviceId];
  let price = c ? c.price : null;
  if (price === null) {
    // Synced (Pak SMM) service: price RTDB syncedServices se server-side.
    try {
      const sv = await rtdb.get('syncedServices');
      const found = ((sv && sv.list) || []).find(s => s.id === serviceId);
      if (found && found.price > 0) price = found.price;
    } catch (e) { /* synced list na mili */ }
  }
  if (price === null) return null;
  try {
    const ov = await rtdb.get('priceOverrides/' + serviceId);
    if (typeof ov === 'number' && ov > 0) price = ov;
  } catch (e) { /* override na mila to default price */ }
  if (typeof unitPrice === 'number' && unitPrice > 0) price = unitPrice;
  return Math.round(price * qty / 1000);
}

// ---- Password reset code (customer forgot password) ----
// Code RTDB mein plain nahi jata: verify ke liye HMAC hash, aur Admin ko
// dikhane ke liye AES-256-GCM encrypted copy (key session secret se nikli,
// sirf server decrypt kar sakta hai — RTDB parhne wala code nahi dekh sakta).
function resetCodeKey() {
  const { sessionSecret } = getAdmin();
  return crypto.createHash('sha256').update(sessionSecret).update('smm-reset-code-v1').digest();
}
function resetCodeHash(username, code) {
  const { sessionSecret } = getAdmin();
  return crypto.createHmac('sha256', sessionSecret)
    .update('reset:' + String(username) + ':' + String(code)).digest('hex');
}
function encryptResetCode(code) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', resetCodeKey(), iv);
  const data = Buffer.concat([cipher.update(String(code), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, data].map(b => b.toString('base64')).join('.');
}
function decryptResetCode(enc) {
  try {
    const parts = String(enc || '').split('.');
    if (parts.length !== 3) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', resetCodeKey(), Buffer.from(parts[0], 'base64'));
    decipher.setAuthTag(Buffer.from(parts[1], 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(parts[2], 'base64')), decipher.final()]).toString('utf8');
  } catch (e) { return null; }
}
// Customer password hash — api/customer.js wala hi tareeqa (scrypt + salt).
function hashCustomerPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

module.exports = {
  SESSION_DAYS,
  resetCodeHash,
  encryptResetCode,
  decryptResetCode,
  hashCustomerPassword,
  MASTER_EMAIL,
  SAAD_EMAIL,
  getAdmin,
  diagAuth,
  checkPassword,
  roleForEmail,
  createSession,
  createToken,
  verifyToken,
  verifySession,
  saadChargeFor
};
