// api/admin.js — v13: admin login + admin data (server-side sessions, NO Firebase Auth).
// Admin ab password se login karta hai (Vercel env vars MASTER_ADMIN_PASS /
// SAAD_ADMIN_PASS) aur server 30-din ka signed session token deta hai — na
// Firebase token, na har ghante expiry, na Google tokeninfo.
// Saara admin data (orders, wallet, prices, settings) server Admin SDK se
// parhta/likhta hai; browser seedha RTDB nahi chhoota (admin ke liye).
// Public side (order karna, track karna) pehle jaisa hi hai — Firebase SDK,
// login nahi chahiye.
const lib = require('../lib/admin.js');
const rtdb = require('../lib/rtdb.js');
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
let avgTimesCache = null; // { at, map } — v14.5: provider average_time, 10 min cache
// Provider average_time minute mein number aata hai (jaise "108") — usay
// insaan-parhne-wala waqt banao ("1 hour 48 minutes"). Pehle se likha hua
// text (jaise "1 hour 5 minutes") waisa ka waisa rehta hai.
function fmtAvgTime(v) {
  const s = String(v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return s;
  const mins = Math.round(parseFloat(s));
  if (mins < 60) return mins + (mins === 1 ? ' minute' : ' minutes');
  const h = Math.floor(mins / 60), m = mins % 60;
  return h + (h === 1 ? ' hour' : ' hours') + (m ? ' ' + m + (m === 1 ? ' minute' : ' minutes') : '');
}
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

  // ---------- DIAG (public) — service account kis project ka hai + key se token banta hai? ----------
  // Sirf project_id + database URL + token check batata hai (koi secret nahi).
  // v14.5: password env vars SET hain ya nahi — sirf true/false, value kabhi nahi.
  if (action === 'diag') {
    try {
      const d = await lib.diagAuth();
      d.masterPassSet = !!process.env.MASTER_ADMIN_PASS;
      d.saadPassSet = !!process.env.SAAD_ADMIN_PASS;
      return res.status(200).json(d);
    } catch (e) { return res.status(503).json({ error: e.message }); }
  }

  // ---------- avgTimes PUBLIC hai (login nahi chahiye) — v14.5 ----------
  // Sirf provider ki services list se average_time deta hai (koi secret,
  // price ya cost nahi) — taake order ke saath dikhaye ke kitne time mein
  // complete hoga. 10 minute ka in-memory cache taake har page load par
  // provider ko call na jaye.
  if (action === 'avgTimes') {
    const now = Date.now();
    if (avgTimesCache && (now - avgTimesCache.at) < 10 * 60 * 1000) {
      return res.status(200).json({ avgTimes: avgTimesCache.map });
    }
    const key = process.env.FASTSMM_API_KEY;
    if (!key) return res.status(503).json({ error: 'Provider key nahi mili — average time nahi dikh sakta.' });
    try {
      const r = await fetch('https://fastsmmstore.com/api/v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ key, action: 'services' })
      });
      const list = await r.json().catch(() => null);
      if (!Array.isArray(list)) return res.status(502).json({ error: 'Provider se services nahi mileen.' });
      const map = {};
      for (const s of list) {
        if (s && s.service && s.average_time) map[String(s.service)] = fmtAvgTime(s.average_time);
      }
      avgTimesCache = { at: now, map };
      return res.status(200).json({ avgTimes: map });
    } catch (e) {
      return res.status(503).json({ error: 'Provider se rabta nahi hua.' });
    }
  }

  // ---------- saadEnabled PUBLIC hai (login se pehle bhi chahiye) ----------
  // Sirf ye batata hai ke Saad Admin on hai ya band — koi data nahi deta.
  if (action === 'saadEnabled') {
    try {
      const v = await withTimeout(rtdb.get('saadAdmin/enabled'), 10000, 'DB_TIMEOUT');
      return res.status(200).json({ enabled: v === null ? true : !!v });
    } catch (e) {
      if (e.message === 'DB_TIMEOUT') return res.status(503).json({ error: 'Database se connect nahi ho raha (10s) — dobara try karo.' });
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

  try {
    if (action === 'orders') {
      const orders = await rtdb.get('smmOrders');
      return res.status(200).json({ orders: orders || {} });
    }
    if (action === 'wallet') {
      const bal = await rtdb.get('saadWallet/balance');
      return res.status(200).json({ balance: Number(bal || 0) });
    }
    if (action === 'setWallet') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      const val = Math.round(Number(body.value));
      if (!isFinite(val) || val < 0) return res.status(400).json({ error: 'Sahi amount likho (Rs mein).' });
      await rtdb.set('saadWallet/balance', val);
      return res.status(200).json({ ok: true, balance: val });
    }
    if (action === 'addWallet') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      const amt = Math.round(Number(body.amount));
      if (!isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'Sahi amount likho (Rs mein).' });
      const result = await rtdb.transaction('saadWallet/balance', cur => (Number(cur || 0) + amt));
      if (!result.committed) return res.status(503).json({ error: 'Balance update nahi hua — dobara try karo.' });
      return res.status(200).json({ ok: true, balance: Number(result.value || 0) });
    }
    if (action === 'setSaadEnabled') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      await rtdb.set('saadAdmin/enabled', !!body.enabled);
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
      await rtdb.set('priceOverrides', ov);
      return res.status(200).json({ ok: true });
    }
    if (action === 'resetPrice') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      await rtdb.remove('priceOverrides/' + String(body.serviceId || ''));
      return res.status(200).json({ ok: true });
    }
    if (action === 'updateOrder') {
      const id = String(body.id || '');
      const patch = {};
      for (const f of ORDER_FIELDS) if (body.patch && body.patch[f] !== undefined) patch[f] = body.patch[f];
      if (!id || Object.keys(patch).length === 0) return res.status(400).json({ error: 'Kuch update karne ko nahi hai.' });
      if (patch.status && !STATUSES.includes(patch.status)) return res.status(400).json({ error: 'Ghalat status.' });
      await rtdb.update('smmOrders/' + id, patch);
      return res.status(200).json({ ok: true });
    }
    if (action === 'deleteOrder') {
      const id = String(body.id || '');
      if (!id) return res.status(400).json({ error: 'Order ID nahi hai.' });
      // v14.5: Saad sirf Pending (abhi na bheja gaya) order delete kar sakta
      // hai — bheje hue order par paise kat chuke hote hain, wo delete nahi
      // hota. Master koi bhi order delete kar sakta hai (pehle jaisa).
      if (role !== 'master') {
        const o = await rtdb.get('smmOrders/' + id);
        if (!o) return res.status(404).json({ error: 'Order nahi mila.' });
        if (o.status !== 'Pending' || o.providerOrderId) {
          return res.status(403).json({ error: 'Sirf Pending order delete ho sakta hai — bheja hua order delete nahi hota.' });
        }
      }
      await rtdb.remove('smmOrders/' + id);
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'Unknown action: ' + action });
  } catch (e) {
    return res.status(503).json({ error: 'Server se rabta nahi hua — thodi der baad dobara try karo.' });
  }
};
