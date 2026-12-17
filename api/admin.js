// api/admin.js — v15: admin login + admin data (server-side sessions, NO Firebase Auth).
// Admin ab password se login karta hai (Vercel env vars MASTER_ADMIN_PASS /
// SAAD_ADMIN_PASS) aur server 30-din ka signed session token deta hai — na
// Firebase token, na har ghante expiry, na Google tokeninfo.
// Saara admin data (orders, wallet, prices, settings) server Admin SDK se
// parhta/likhta hai; browser seedha RTDB nahi chhoota (admin ke liye).
// Public side (order karna, track karna) pehle jaisa hi hai — Firebase SDK,
// login nahi chahiye.
//
// v15 CHANGES:
// - updateOrder HARDENED: Saad sirf status/paid/link/name/phone badal sakta
//   hai (providerOrderId/saadCharge/saadProfit sirf Master); link/name/phone
//   sirf Pending order par. Paid flag dono roles set kar sakte hain.
// - deleteOrder + rateCheck + activity log (adminLog node, Master dekhta hai).
// - rateCheck (Master): provider ke live rates COSTS se milata hai — rate
//   barh gaya ho to suggested price (cost x 1.6, Rs 5 ke step) deta hai.
// - Provider URL v15.2 se env var FASTSMM_API_URL se aati hai (Vercel mein
//   set, 2026-12-02) — public repo mein provider ka naam nahi raha.
const lib = require('../lib/admin.js');
const rtdb = require('../lib/rtdb.js');
const COSTS = require('../lib/costs.js');
const SERVICE_IDS = require('../lib/serviceIds.js'); // fsId -> panel serviceId

const PROVIDER_API = process.env.FASTSMM_API_URL;
// v15.2: provider URL ab env var FASTSMM_API_URL se aati hai — Vercel
// dashboard mein set hai (2026-12-02). Na ho to avgTimes/rateCheck 503 dete hain.
// Rates kis rupee rate se bane the (28 Nov snapshot): provider rate (USD)
// x 292 = panel cost (Rs). Live check mein wahi rate use hota hai.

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

const ORDER_FIELDS = ['status', 'providerOrderId', 'saadCharge', 'saadProfit', 'paid', 'link', 'name', 'phone'];
const STATUSES = ['Pending', 'In Progress', 'Completed', 'Cancelled', 'Partial'];
const RATE_PKR = 292; // provider USD rate x 292 = panel cost (Rs)

// Activity log — kabhi main flow ko rokti nahi (fail ho to ignore).
async function logAdmin(by, action, orderId, detail) {
  try {
    await rtdb.push('adminLog', { at: new Date().toISOString(), by, action, orderId: orderId || '', detail: detail || '' });
  } catch (e) { /* log na likha to kaam nahi rukta */ }
}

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
    if (!PROVIDER_API) return res.status(503).json({ error: 'FASTSMM_API_URL env var nahi mili — average time nahi dikh sakta.' });
    try {
      const r = await fetch(PROVIDER_API, {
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


  // ---------- fundRequest PUBLIC hai — customer TID bhejta hai ----------
  if (action === 'fundRequest') {
    const name = String(body.name || '').trim().slice(0, 60);
    const phone = String(body.phone || '').trim().slice(0, 20);
    const amount = Math.round(Number(body.amount));
    const tid = String(body.tid || '').trim().slice(0, 30);
    if (!name || !phone || !tid || !isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Naam, number, amount aur TID sab likho.' });
    }
    try {
      const all = await rtdb.get('fundRequests');
      const dup = Object.values(all || {}).some(r => r && String(r.tid) === tid && r.status !== 'Rejected');
      if (dup) return res.status(400).json({ error: 'Ye TID pehle se istemal ho chuki hai.' });
      await rtdb.push('fundRequests', { name, phone, amount, tid, status: 'Pending', at: new Date().toISOString() });
      return res.status(200).json({ ok: true });
    } catch (e) { return res.status(503).json({ error: 'Request nahi gayi — dobara try karo.' }); }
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
      if (patch.paid !== undefined && typeof patch.paid !== 'boolean') return res.status(400).json({ error: 'Paid sirf true/false ho sakta hai.' });
      // v15 HARDENING: Saad providerOrderId / saadCharge / saadProfit nahi
      // badal sakta (ye server api/order.js khud likhta hai). Saad sirf
      // status (Cancel tak), paid, aur Pending order ka link/name/phone.
      if (role !== 'master') {
        if (patch.providerOrderId !== undefined || patch.saadCharge !== undefined || patch.saadProfit !== undefined) {
          return res.status(403).json({ error: 'Ye field sirf Master badal sakta hai.' });
        }
        if (patch.status && patch.status !== 'Cancelled') {
          return res.status(403).json({ error: 'Saad sirf order Cancel kar sakta hai — status Master badalta hai.' });
        }
      }
      if (patch.link !== undefined || patch.name !== undefined || patch.phone !== undefined) {
        const o = await rtdb.get('smmOrders/' + id);
        if (!o) return res.status(404).json({ error: 'Order nahi mila.' });
        if (o.status !== 'Pending' || o.providerOrderId) {
          return res.status(403).json({ error: 'Bheje hue order ka link/naam nahi badal sakta — provider ke paas purana link ja chuka hai.' });
        }
        if (patch.link !== undefined && !/^https?:\/\//i.test(String(patch.link))) {
          return res.status(400).json({ error: 'Link http(s) se shuru hona chahiye.' });
        }
      }
      if (patch.status === 'Cancelled' && role !== 'master') {
        const o2 = await rtdb.get('smmOrders/' + id);
        if (!o2) return res.status(404).json({ error: 'Order nahi mila.' });
        if (o2.status !== 'Pending' || o2.providerOrderId) {
          return res.status(403).json({ error: 'Sirf Pending order cancel ho sakta hai.' });
        }
      }
      await rtdb.update('smmOrders/' + id, patch);
      if (patch.paid !== undefined) await logAdmin(role, patch.paid ? 'mark-paid' : 'mark-unpaid', id, '');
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
      await logAdmin(role, 'delete', id, 'Order delete kiya');
      return res.status(200).json({ ok: true });
    }
    // ---------- activity log (Master only) — aakhri 20 entries ----------
    if (action === 'activity') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master dekh sakta hai.' });
      const all = await rtdb.get('adminLog');
      const list = Object.entries(all || {}).map(([k, v]) => ({ key: k, ...(v || {}) }));
      list.sort((a, b) => String(b.key).localeCompare(String(a.key)));
      return res.status(200).json({ activity: list.slice(0, 20) });
    }
    // ---------- rateCheck (Master only) — provider live rates vs COSTS ----------
    // Rate barh gaya ho to suggested price (live cost x 1.6, Rs 5 ke step,
    // floor Rs 20) deta hai — Master "Suggested prices lagao" se setPrices
    // karta hai. Sirf warning hai, khud price nahi badalti.
    if (action === 'rateCheck') {
      if (role !== 'master') return res.status(403).json({ error: 'Sirf Master kar sakta hai.' });
      const key = process.env.FASTSMM_API_KEY;
      if (!key) return res.status(503).json({ error: 'Provider key nahi mili.' });
      if (!PROVIDER_API) return res.status(503).json({ error: 'FASTSMM_API_URL env var nahi mili.' });
      const r = await fetch(PROVIDER_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ key, action: 'services' })
      });
      const list = await r.json().catch(() => null);
      if (!Array.isArray(list)) return res.status(502).json({ error: 'Provider se services nahi mileen.' });
      const flagged = [];
      for (const s of list) {
        const fsId = s && s.service ? String(s.service) : '';
        const id = SERVICE_IDS[fsId]; // provider id -> panel id
        const c = id ? COSTS[id] : null;
        if (!c) continue;
        const liveRate = parseFloat(s.rate);
        if (!isFinite(liveRate)) continue;
        const liveCost = liveRate * RATE_PKR;
        const suggested = Math.max(20, Math.ceil(liveCost * 1.6 / 5) * 5);
        if (liveCost > c.price) {
          flagged.push({ id, name: s.name || id, liveCost: Math.round(liveCost), storedCost: Math.round(c.cost), price: c.price, suggested, level: 'loss' });
        } else if (liveCost > c.cost) {
          flagged.push({ id, name: s.name || id, liveCost: Math.round(liveCost), storedCost: Math.round(c.cost), price: c.price, suggested, level: 'warn' });
        }
      }
      return res.status(200).json({ ok: true, flagged, checked: list.length });
    }

    if (action === 'fundRequests') {
      const all = await rtdb.get('fundRequests');
      const list = Object.entries(all || {}).map(([k, v]) => ({ key: k, ...(v || {}) }));
      list.sort((a, b) => String(b.key).localeCompare(String(a.key)));
      return res.status(200).json({ requests: list });
    }
    if (action === 'fundAction') {
      const id = String(body.id || '');
      const decision = String(body.decision || '');
      if (!id || !['Approved', 'Rejected'].includes(decision)) return res.status(400).json({ error: 'Ghalat request.' });
      const r = await rtdb.get('fundRequests/' + id);
      if (!r) return res.status(404).json({ error: 'Request nahi mili.' });
      if (r.status !== 'Pending') return res.status(400).json({ error: 'Ye request pehle hi ' + r.status + ' hai.' });
      if (decision === 'Approved') {
        const result = await rtdb.transaction('saadWallet/balance', cur => (Number(cur || 0) + Math.round(Number(r.amount || 0))));
        if (!result.committed) return res.status(503).json({ error: 'Balance update nahi hua — dobara try karo.' });
      }
      await rtdb.update('fundRequests/' + id, { status: decision, decidedAt: new Date().toISOString(), decidedBy: role });
      await logAdmin(role, 'fund-' + decision.toLowerCase(), id, 'Rs ' + r.amount + ' TID ' + r.tid);
      const bal = await rtdb.get('saadWallet/balance');
      return res.status(200).json({ ok: true, balance: Number(bal || 0) });
    }
    return res.status(400).json({ error: 'Unknown action: ' + action });
  } catch (e) {
    return res.status(503).json({ error: 'Server se rabta nahi hua — thodi der baad dobara try karo.' });
  }
};
