// api/admin.js — v13: admin login + admin data (server-side sessions, NO Firebase Auth).
// Admin ab password se login karta hai (Vercel env vars MASTER_ADMIN_PASS /
// SAAD_ADMIN_PASS) aur server 30-din ka signed session token deta hai — na
// Firebase token, na har ghante expiry, na Google tokeninfo.
// Saara admin data (orders, wallet, prices, settings) server Admin SDK se
// parhta/likhta hai; browser seedha RTDB nahi chhoota (admin ke liye).
// Public side (order karna, track karna) pehle jaisa hi hai — Firebase SDK,
// login nahi chahiye.
const lib = require('../lib/admin.js');
const COSTS = require('../lib/costs.js');

// Login brute-force rok: ek IP se 10 ghalat koshish / 15 minute.
const loginAttempts = new Map(); // ip -> { count, firstAt }
function loginBlocked(ip) {
  const now = Date.now();
  const a = loginAttempts.get(ip);
  if (!a) return false;
  if (now - a.firstAt > 15 * 60 * 1000) { loginAttempts.delete(ip); return false; }
  return a.count >= 10;
}
function loginFailed(ip) {
  const now = Date.now();
  const a = loginAttempts.get(ip);
  if (!a || now - a.firstAt > 15 * 60 * 1000) loginAttempts.set(ip, { count: 1, firstAt: now });
  else a.count += 1;
}
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'] || '';
  return String(fwd).split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

const ORDER_FIELDS = ['status', 'providerOrderId', 'saadCharge', 'saadProfit'];
const STATUSES = ['Pending', 'In Progress', 'Completed', 'Cancelled', 'Partial'];

// RTDB read ko time limit do — warna ghalat project ki key par function
// hamesha latka rehta hai. Timeout par clear error milta hai.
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

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  let body = {};
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch (e) { body = {}; }
  const action = body.action || '';

  // ---------- LOGIN (session nahi chahiye) ----------
  if (action === 'login') {
    const ip = clientIp(req);
    if (loginBlocked(ip)) return res.status(429).json({ error: 'Bohat dafa ghalat try kiya — 15 minute baad try karo.' });
    const role = lib.roleForEmail(body.email);
    if (!role) { loginFailed(ip); return res.status(401).json({ error: 'Ye email Admin ke liye register nahi hai.' }); }
    try { lib.getAdmin(); } catch (e) { return res.status(503).json({ error: e.message }); }
    if (!lib.checkPassword(role, body.password)) {
      loginFailed(ip);
      return res.status(401).json({ error: 'Ghalat email ya password — dobara try karo.' });
    }
    loginAttempts.delete(ip);
    const token = lib.createSession(role);
    return res.status(200).json({ ok: true, token, role, days: lib.SESSION_DAYS });
  }

  // ---------- DIAG (public) — service account kis project ka hai? ----------
  // Sirf project_id + database URL batata hai (koi secret nahi) — taake
  // pata chale key sahi project (saad-smm-panel) ki hai ya kisi aur ki.
  if (action === 'diag') {
    try {
      const a = lib.getAdmin();
      return res.status(200).json({ project: a.projectId, dbUrl: a.databaseURL });
    } catch (e) { return res.status(503).json({ error: e.message }); }
  }

  // ---------- saadEnabled PUBLIC hai (login se pehle bhi chahiye) ----------
  // Sirf ye batata hai ke Saad Admin on hai ya band — koi data nahi deta.
  if (action === 'saadEnabled') {
    try {
      const db = lib.getAdmin().db;
      const snap = await withTimeout(db.ref('saadAdmin/enabled').once('value'), 10000, 'DB_TIMEOUT');
      const v = snap.val();
      return res.status(200).json({ enabled: v === null ? true : !!v });
    } catch (e) {
      if (e.message === 'DB_TIMEOUT') return res.status(503).json({ error: 'Database se connect nahi ho raha (10s) — service account kisi aur project ka lagta hai.' });
      return res.status(503).json({ error: e.message });
    }
  }

  // ---------- baaki sab actions: session chahiye ----------
  // Pehle server setup check (service account) — warna session check
  // ghalat 'Session khatam' dikhayega jab asal masla setup hai.
  let admin;
  try { admin = lib.getAdmin(); } catch (e) { return res.status(503).json({ error: e.message }); }
  let session;
  try { session = lib.verifySession(req); } catch (e) { session = null; }
  if (!session) return res.status(401).json({ error: 'Session khatam — dobara login karo.' });
  const role = session.role;

  const db = admin.db;

  try {
    if (action === 'orders') {
      const snap = await db.ref('smmOrders').once('value');
      return res.status(200).json({ orders: snap.val() || {} });
    }
    if (action === 'wallet') {
      const snap = await db.ref('saadWallet/balance').once('value');
      return res.status(200).json({ balance: Number(snap.val() || 0) });
    }
    if (action === 'setWallet') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      const val = Math.round(Number(body.value));
      if (!isFinite(val) || val < 0) return res.status(400).json({ error: 'Sahi amount likho (Rs mein).' });
      await db.ref('saadWallet/balance').set(val);
      return res.status(200).json({ ok: true, balance: val });
    }
    if (action === 'addWallet') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      const amt = Math.round(Number(body.amount));
      if (!isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Sahi amount likho (Rs mein).' });
      const ref = db.ref('saadWallet/balance');
      const result = await ref.transaction(cur => (Number(cur || 0) + amt));
      if (!result.committed) return res.status(503).json({ error: 'Balance update nahi hua — dobara try karo.' });
      return res.status(200).json({ ok: true, balance: Number(result.snapshot.val() || 0) });
    }
    if (action === 'setSaadEnabled') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      await db.ref('saadAdmin/enabled').set(!!body.enabled);
      return res.status(200).json({ ok: true, enabled: !!body.enabled });
    }
    if (action === 'setPrices') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      const ov = body.overrides || {};
      for (const [id, v] of Object.entries(ov)) {
        const c = COSTS[id];
        if (!c) return res.status(400).json({ error: 'Unknown service: ' + id });
        const price = Math.round(Number(v));
        if (!isFinite(price) || price <= 0) return res.status(400).json({ error: 'Sahi price likho.' });
        if (price <= c.cost) return res.status(400).json({ error: 'Price cost (Rs ' + Math.round(c.cost) + ') se upar rakho — faida nahi hoga.' });
      }
      await db.ref('priceOverrides').set(ov);
      return res.status(200).json({ ok: true });
    }
    if (action === 'resetPrice') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      await db.ref('priceOverrides/' + String(body.serviceId || '')).remove();
      return res.status(200).json({ ok: true });
    }
    if (action === 'updateOrder') {
      const id = String(body.id || '');
      const patch = {};
      for (const f of ORDER_FIELDS) if (body.patch && body.patch[f] !== undefined) patch[f] = body.patch[f];
      if (!id || Object.keys(patch).length === 0) return res.status(400).json({ error: 'Kuch update karne ko nahi hai.' });
      if (patch.status && !STATUSES.includes(patch.status)) return res.status(400).json({ error: 'Ghalat status.' });
      await db.ref('smmOrders/' + id).update(patch);
      return res.status(200).json({ ok: true });
    }
    if (action === 'deleteOrder') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master delete kar sakta hai.' });
      const id = String(body.id || '');
      if (!id) return res.status(400).json({ error: 'Order ID nahi hai.' });
      await db.ref('smmOrders/' + id).remove();
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'Unknown action: ' + action });
  } catch (e) {
    return res.status(503).json({ error: 'Server se rabta nahi hua — thodi der baad dobara try karo.' });
  }
};
