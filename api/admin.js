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
const crypto = require('crypto');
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


// ---------- Services Sync (Pak SMM Portal) ----------
// Provider ki services list server-side laa kar RTDB syncedServices mein
// save hoti hai; public panel wahan se parhta hai. Key kabhi client ko
// nahi jati. Rate ki currency balance action se confirm hoti hai —
// guess nahi karte: currency na mile to sync ruk jata hai.
const USD_PKR = 280; // balance display wala hi rate
function platFor(text) {
  const t = String(text || '').toLowerCase();
  if (t.includes('instagram')) return ['ig', 'Instagram'];
  if (t.includes('tiktok')) return ['tt', 'TikTok'];
  if (t.includes('youtube')) return ['yt', 'YouTube'];
  if (t.includes('facebook')) return ['fb', 'Facebook'];
  if (t.includes('whatsapp')) return ['wa', 'WhatsApp'];
  if (t.includes('telegram')) return ['tg', 'Telegram'];
  if (t.includes('snapchat')) return ['sc', 'Snapchat'];
  if (t.includes('kick')) return ['ki', 'Kick'];
  if (t.includes('twitter') || t.includes(' x ')) return ['tw', 'Twitter / X'];
  if (t.includes('linkedin')) return ['li', 'LinkedIn'];
  return ['other', 'Other'];
}
async function providerCall(params) {
  const r = await fetch(PROVIDER_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params)
  });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) { return null; }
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


  // ---------- paymentSettings PUBLIC hai — customer ko payment number dikhta hai ----------
  if (action === 'paymentSettings') {
    try {
      const v = await withTimeout(rtdb.get('panelSettings'), 10000, 'DB_TIMEOUT');
      const s = v || {};
      return res.status(200).json({ settings: {
        jazzcashNumber: s.jazzcashNumber || '0300 0851638',
        jazzcashName: s.jazzcashName || 'Muneer Ahmad',
        easypaisaNumber: s.easypaisaNumber || '',
        easypaisaName: s.easypaisaName || '',
        margin: (typeof s.margin === 'number' ? s.margin : null)
      }});
    } catch (e) { return res.status(503).json({ error: 'Settings load nahi hueen.' }); }
  }


  // ---------- serviceNames PUBLIC hai — Saad ke edited service naam ----------
  // nameOverrides alag node mein hai, services sync par saaf nahi hota.
  if (action === 'serviceNames') {
    try {
      const v = await withTimeout(rtdb.get('nameOverrides'), 10000, 'DB_TIMEOUT');
      const names = {};
      for (const [id, name] of Object.entries(v || {})) {
        if (typeof name === 'string' && name.trim()) names[id] = name.slice(0, 160);
      }
      return res.status(200).json({ names });
    } catch (e) { return res.status(503).json({ error: 'Service naam load nahi hue.' }); }
  }

  // ---------- syncedServices PUBLIC hai — panel ki services list ----------
  if (action === 'syncedServices') {
    try {
      const v = await withTimeout(rtdb.get('syncedServices'), 10000, 'DB_TIMEOUT');
      if (!v || !Array.isArray(v.list) || !v.list.length) return res.status(200).json({ services: [], at: null });
      return res.status(200).json({ services: v.list, at: v.at || null, currency: v.currency || null, margin: v.margin ?? null });
    } catch (e) { return res.status(503).json({ error: 'Services load nahi hueen.' }); }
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
      const val = Math.round(Number(body.value));
      if (!isFinite(val) || val < 0) return res.status(400).json({ error: 'Sahi amount likho (Rs mein).' });
      await rtdb.set('saadWallet/balance', val);
      return res.status(200).json({ ok: true, balance: val });
    }
    if (action === 'addWallet') {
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
      const ov = body.overrides || {};
      let syncedCosts = null;
      for (const [id, v] of Object.entries(ov)) {
        let c = COSTS[id];
        if (!c) {
          if (!syncedCosts) {
            const sv = await rtdb.get('syncedServices').catch(() => null);
            syncedCosts = {};
            for (const s of ((sv && sv.list) || [])) syncedCosts[s.id] = { cost: s.cost, price: s.price };
          }
          c = syncedCosts[id];
        }
        if (!c) return res.status(400).json({ error: 'Unknown service: ' + id });
        const price = Math.round(Number(v));
        if (!isFinite(price) || price <= 0) return res.status(400).json({ error: 'Sahi price likho.' });
        if (price <= c.cost) return res.status(400).json({ error: 'Price cost (Rs ' + Math.round(c.cost) + ') se upar rakho — faida nahi hoga.' });
      }
      await rtdb.set('priceOverrides', ov);
      return res.status(200).json({ ok: true });
    }
    if (action === 'resetPrice') {
      await rtdb.remove('priceOverrides/' + String(body.serviceId || ''));
      return res.status(200).json({ ok: true });
    }
    if (action === 'setNames') {
      if (role !== 'master' && role !== 'saad') return res.status(403).json({ error: 'Sirf Admin kar sakta hai.' });
      const ov = body.overrides || {};
      const clean = {};
      for (const [id, v] of Object.entries(ov)) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: 'Ghalat service ID: ' + id });
        const name = String(v || '').trim().slice(0, 160);
        if (!name) return res.status(400).json({ error: 'Service ka naam khaali nahi ho sakta.' });
        clean[id] = name;
      }
      await rtdb.set('nameOverrides', clean);
      await logAdmin(role, 'set-names', '', Object.keys(clean).length + ' service naam edit');
      return res.status(200).json({ ok: true, count: Object.keys(clean).length });
    }
    if (action === 'resetName') {
      if (role !== 'master' && role !== 'saad') return res.status(403).json({ error: 'Sirf Admin kar sakta hai.' });
      const sid = String(body.serviceId || '');
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(sid)) return res.status(400).json({ error: 'Ghalat service ID.' });
      await rtdb.remove('nameOverrides/' + sid);
      return res.status(200).json({ ok: true });
    }
    if (action === 'updateOrder') {
      const id = String(body.id || '');
      const patch = {};
      for (const f of ORDER_FIELDS) if (body.patch && body.patch[f] !== undefined) patch[f] = body.patch[f];
      if (!id || Object.keys(patch).length === 0) return res.status(400).json({ error: 'Kuch update karne ko nahi hai.' });
      if (patch.status && !STATUSES.includes(patch.status)) return res.status(400).json({ error: 'Ghalat status.' });
      if (patch.paid !== undefined && typeof patch.paid !== 'boolean') return res.status(400).json({ error: 'Paid sirf true/false ho sakta hai.' });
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
      await rtdb.update('smmOrders/' + id, patch);
      if (patch.paid !== undefined) await logAdmin(role, patch.paid ? 'mark-paid' : 'mark-unpaid', id, '');
      return res.status(200).json({ ok: true });
    }
    if (action === 'deleteOrder') {
      const id = String(body.id || '');
      if (!id) return res.status(400).json({ error: 'Order ID nahi hai.' });
      await rtdb.remove('smmOrders/' + id);
      await logAdmin(role, 'delete', id, 'Order delete kiya');
      return res.status(200).json({ ok: true });
    }
    // ---------- activity log (Master only) — aakhri 20 entries ----------
    if (action === 'activity') {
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

    if (action === 'syncServices') {
      const key = process.env.FASTSMM_API_KEY;
      if (!key) return res.status(503).json({ error: 'Provider key nahi mili — Vercel env vars check karo.' });
      if (!PROVIDER_API) return res.status(503).json({ error: 'Provider API URL nahi mili — Vercel env vars check karo.' });
      const bal = await providerCall({ key, action: 'balance' });
      const currency = bal && bal.currency ? String(bal.currency).toUpperCase() : '';
      if (!currency) return res.status(502).json({ error: 'Provider balance/currency nahi mili — API key ya URL ghalat ho sakti hai. Sync nahi hua.' });
      if (currency !== 'PKR' && currency !== 'USD') return res.status(502).json({ error: 'Provider currency ' + currency + ' hai — PKR/USD ke ilawa sync nahi hota. Sync nahi hua.' });
      const list = await providerCall({ key, action: 'services' });
      if (!Array.isArray(list) || !list.length) return res.status(502).json({ error: 'Provider se services nahi mileen — sync nahi hua.' });
      const settings = await rtdb.get('panelSettings').catch(() => null);
      const margin = (settings && typeof settings.margin === 'number') ? settings.margin : 60;
      const services = [];
      for (const s of list) {
        const fsId = parseInt(s && s.service, 10);
        const rate = parseFloat(s && s.rate);
        if (!fsId || !isFinite(rate) || rate < 0) continue;
        const cost = currency === 'PKR' ? rate : rate * USD_PKR;
        const price = Math.max(20, Math.ceil(cost * (1 + margin / 100) / 5) * 5);
        const category = String(s.category || '').slice(0, 80);
        const name = String(s.name || ('Service ' + fsId)).slice(0, 160);
        const [plat, platName] = platFor(category + ' ' + name);
        services.push({
          id: 'pk-' + fsId, plat, platName: plat === 'other' && category ? category : platName,
          name, category, price, cost: Math.round(cost * 100) / 100, fsId,
          min: parseInt(s.min, 10) || 10, max: parseInt(s.max, 10) || 100000,
          note: category, refill: !!s.refill, cancel: !!s.cancel
        });
      }
      if (!services.length) return res.status(502).json({ error: 'Provider services samajh nahi ayeen — sync nahi hua.' });
      const at = new Date().toISOString();
      await rtdb.set('syncedServices', { at, currency, margin, list: services });
      await rtdb.set('priceOverrides', {});
      // nameOverrides jaan boojh kar saaf nahi kiya — Saad ke edited naam sync ke baad bhi rehte hain.
      avgTimesCache = null;
      await logAdmin(role, 'sync-services', '', services.length + ' services, currency ' + currency + ', margin ' + margin + '%');
      return res.status(200).json({ ok: true, count: services.length, currency, margin, at });
    }
    if (action === 'setMargin') {
      const margin = Number(body.margin);
      if (!isFinite(margin) || margin < 0 || margin > 500) return res.status(400).json({ error: 'Margin 0 se 500% ke darmiyan likho.' });
      const ov = {};
      const svMargin = await rtdb.get('syncedServices').catch(() => null);
      if (svMargin && Array.isArray(svMargin.list) && svMargin.list.length) {
        for (const s of svMargin.list) {
          ov[s.id] = Math.max(20, Math.ceil(s.cost * (1 + margin / 100) / 5) * 5);
        }
      } else {
        for (const [id, c] of Object.entries(COSTS)) {
          ov[id] = Math.max(20, Math.ceil(c.cost * (1 + margin / 100) / 5) * 5);
        }
      }
      await rtdb.set('priceOverrides', ov);
      await rtdb.update('panelSettings', { margin });
      await logAdmin(role, 'set-margin', '', 'Margin ' + margin + '% — ' + Object.keys(ov).length + ' prices');
      return res.status(200).json({ ok: true, margin, count: Object.keys(ov).length });
    }
    if (action === 'setPaymentSettings') {
      const clean = (v, n) => String(v || '').trim().slice(0, n);
      const settings = {
        jazzcashNumber: clean(body.jazzcashNumber, 20),
        jazzcashName: clean(body.jazzcashName, 60),
        easypaisaNumber: clean(body.easypaisaNumber, 20),
        easypaisaName: clean(body.easypaisaName, 60)
      };
      if (!settings.jazzcashNumber && !settings.easypaisaNumber) return res.status(400).json({ error: 'Kam az kam ek payment number likho.' });
      await rtdb.update('panelSettings', settings);
      await logAdmin(role, 'payment-settings', '', 'JazzCash/EasyPaisa update');
      return res.status(200).json({ ok: true, settings });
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
      let balance = null;
      if (decision === 'Approved') {
        // Customer ki request ho to usi customer ka balance badhao,
        // warna purana tareeqa (Saad wallet) — guest flow waisa hi hai.
        const path = r.customer ? ('customers/' + r.customer + '/balance') : 'saadWallet/balance';
        const result = await rtdb.transaction(path, cur => (Number(cur || 0) + Math.round(Number(r.amount || 0))));
        if (!result.committed) return res.status(503).json({ error: 'Balance update nahi hua — dobara try karo.' });
        balance = Number(result.value || 0);
      }
      await rtdb.update('fundRequests/' + id, { status: decision, decidedAt: new Date().toISOString(), decidedBy: role });
      await logAdmin(role, 'fund-' + decision.toLowerCase(), id, 'Rs ' + r.amount + ' TID ' + r.tid + (r.customer ? ' customer ' + r.customer : ''));
      if (balance === null) balance = Number(await rtdb.get('saadWallet/balance') || 0);
      return res.status(200).json({ ok: true, balance, customer: r.customer || null });
    }
    if (action === 'customers') {
      const all = await rtdb.get('customers');
      const list = Object.values(all || {}).map(u => ({
        username: u.username, email: u.email, phone: u.phone || '',
        balance: Number(u.balance || 0), createdAt: u.createdAt || ''
      })).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return res.status(200).json({ customers: list });
    }
    if (action === 'customerBalance') {
      const uname = String(body.username || '').trim().toLowerCase();
      const delta = Math.round(Number(body.delta));
      if (!/^[a-z0-9_]{3,20}$/.test(uname) || !isFinite(delta) || delta === 0) {
        return res.status(400).json({ error: 'Username aur amount (add ke liye +, kam karne ke liye -) likho.' });
      }
      const cust = await rtdb.get('customers/' + uname);
      if (!cust) return res.status(404).json({ error: 'Customer nahi mila.' });
      const result = await rtdb.transaction('customers/' + uname + '/balance', cur => {
        const next = Number(cur || 0) + delta;
        if (next < 0) return; // balance negative nahi hoga
        return next;
      });
      if (!result.committed) return res.status(400).json({ error: 'Balance itna kam nahi ho sakta — customer ka balance Rs ' + Number(cust.balance || 0) + ' hai.' });
      await logAdmin(role, 'customer-balance', uname, (delta > 0 ? '+' : '') + 'Rs ' + delta + ' — naya balance Rs ' + result.value);
      return res.status(200).json({ ok: true, username: uname, balance: Number(result.value || 0) });
    }
    if (action === 'resetRequests') {
      // Forgot-password codes — sirf Admin session ko, code server decrypt
      // karke deta hai (RTDB mein hash + encrypted hai, plain nahi).
      const all = await rtdb.get('passwordResets').catch(() => null);
      const now = Date.now();
      const list = Object.values(all || {})
        .filter(r => r && !r.used && r.expiresAt && r.expiresAt > now)
        .map(r => ({
          username: r.username, email: r.email || '', phone: r.phone || '',
          code: lib.decryptResetCode(r.codeEnc),
          createdAt: r.createdAt || '', expiresAt: r.expiresAt,
          attempts: Number(r.attempts || 0)
        }))
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return res.status(200).json({ requests: list });
    }
    if (action === 'customerResetPassword') {
      // Saad direct naya password set kar sake (customer WhatsApp par bole to).
      const uname = String(body.username || '').trim().toLowerCase();
      const newPassword = String(body.newPassword || '');
      if (!/^[a-z0-9_]{3,20}$/.test(uname)) return res.status(400).json({ error: 'Sahi username likho.' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'Naya password kam az kam 6 characters ka rakho.' });
      const cust = await rtdb.get('customers/' + uname);
      if (!cust) return res.status(404).json({ error: 'Customer nahi mila.' });
      const salt = crypto.randomBytes(16).toString('hex');
      await rtdb.update('customers/' + uname, { salt, passHash: lib.hashCustomerPassword(newPassword, salt) });
      await rtdb.remove('passwordResets/' + uname).catch(() => null);
      await logAdmin(role, 'customer-password-reset', uname, 'Admin ne password reset kiya');
      return res.status(200).json({ ok: true, username: uname });
    }
    return res.status(400).json({ error: 'Unknown action: ' + action });
  } catch (e) {
    return res.status(503).json({ error: 'Server se rabta nahi hua — thodi der baad dobara try karo.' });
  }
};
