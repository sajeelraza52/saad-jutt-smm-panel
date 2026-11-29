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
function parseServiceAccount(raw) {
  raw = String(raw || '').trim();
  try { return JSON.parse(raw); } catch (e) { /* neeche repair try karo */ }
  // Phone se paste karte waqt aksar private_key ke andar wale \n (backslash-n)
  // asal newline ban jate hain, jis se JSON toot jata hai. Sirf private_key
  // ki value ke andar wale real newlines ko wapas \n banao, phir parse karo.
  const fixed = raw.replace(/("private_key"\s*:\s*")([\s\S]*?)("\s*[,}])/g, (m, pre, val, post) => {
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
    const sa = parseServiceAccount(raw);
    if (!sa.private_key || !sa.client_email || !sa.project_id) throw new Error('SETUP_INCOMPLETE');
    const admin = require('firebase-admin');
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(sa),
        databaseURL: 'https://' + sa.project_id + '-default-rtdb.firebaseio.com'
      });
    }
    // Session sign karne ka secret — service account ki private_key se nikla
    // (alag env var nahi chahiye; key badlo to purane sessions khatam).
    const sessionSecret = crypto.createHmac('sha256', sa.private_key).update('smm-panel-session-v13').digest();
    _admin = { app: admin, db: admin.database(), sessionSecret };
    return _admin;
  } catch (e) {
    _adminError = (e && e.message === 'SETUP_INCOMPLETE')
      ? new Error('Server setup incomplete — FIREBASE_SERVICE_ACCOUNT env var nahi hai. SETUP.txt dekho.')
      : new Error('Service account key ghalat hai — JSON dobara paste karo (poori file).');
    throw _adminError;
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
function createSession(role) {
  const { sessionSecret } = getAdmin();
  const payload = Buffer.from(JSON.stringify({
    role,
    exp: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000
  })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const sig = b64url(crypto.createHmac('sha256', sessionSecret).update(payload).digest());
  return payload + '.' + sig;
}

// Authorization header se session nikalo + check karo. Returns {role} ya null.
function verifySession(req) {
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
    if (!data || (data.role !== 'master' && data.role !== 'saad')) return null;
    if (!data.exp || data.exp <= Date.now()) return null;
    return { role: data.role };
  } catch (e) {
    return null;
  }
}

// Saad charge (server-side, client ke bheje hue charge par bharosa nahi):
// cost lib/costs.js se, price = priceOverrides (RTDB) ya default price.
async function saadChargeFor(db, serviceId, qty, unitPrice) {
  const COSTS = require('./costs.js');
  const c = COSTS[serviceId];
  if (!c) return null;
  let price = c.price;
  try {
    const snap = await db.ref('priceOverrides/' + serviceId).once('value');
    const ov = snap.val();
    if (typeof ov === 'number' && ov > 0) price = ov;
  } catch (e) { /* override na mila to default price */ }
  if (typeof unitPrice === 'number' && unitPrice > 0) price = unitPrice;
  const per1000 = Math.round(c.cost + (price - c.cost) / 2);
  return Math.round(per1000 * qty / 1000);
}

module.exports = {
  SESSION_DAYS,
  MASTER_EMAIL,
  SAAD_EMAIL,
  getAdmin,
  checkPassword,
  roleForEmail,
  createSession,
  verifySession,
  saadChargeFor
};
