// api/order.js — Saad Jutt SMM Panel → provider auto-order
// Vercel serverless function.
//
// API KEY KA RULE: key sirf env var FASTSMM_API_KEY se aati hai.
// Key ko kabhi is file mein, HTML mein ya chat mein mat likhna.
// Vercel Dashboard → Project → Settings → Environment Variables
// mein FASTSMM_API_KEY naam se apni provider API key daalo.

const PROVIDER_API = 'https://fastsmmstore.com/api/v2';
// Verified 2026-11-28: /api/v2 with key+action works. /api (bina v2) galat
// endpoint hai — wahan har request par "action is not specfied" aata hai.
// Dummy key par jawab: {"error":"incorrect API key or user disabled"} —
// matlab format theek hai, sirf asal key chahiye.

async function callProvider(params) {
  const body = new URLSearchParams(params);
  const r = await fetch(PROVIDER_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body
  });
  const text = await r.text();
  try { return JSON.parse(text); } catch (e) {
    return { error: 'bad_response', raw: text.slice(0, 200) };
  }
}

// --- LOGIN CHECK (v9, hardened v12): sirf Master + Saad ke Firebase login token se ---
// Panel har request ke saath Authorization: Bearer <Firebase ID token>
// bhejta hai. Token Google se verify hota hai (tokeninfo) — koi Admin SDK
// ya service account key nahi chahiye. Bina token ke 401.
//
// v12 PERMANENT FIX — tokeninfo har call par Google ko hit karta tha, aur
// status-check har order par ek call karta hai, is liye Google limit
// (429) lag sakti thi aur har 401/403 ek jaisa dikhta tha:
//  * Verify cache: ek hi token 5 minute tak dobara verify nahi hota —
//    tokeninfo calls 90% kam, limit ka chance khatam.
//  * 429/5xx/network par 503 'Server busy' — ye token ki ghalti NAHI,
//    is liye client is par logout NAHI karta, sirf dobara try karta hai.
//  * 400 par hi 401 'token galat ya expire' — is par client khud logout
//    karke dobara login mangta hai (dead session kabhi atakti nahi).
const ADMIN_EMAILS = ['razasajeel52@gmail.com', 'sjut9753@gmail.com'];
const TOKEN_AUD = 'saad-smm-panel';
const VERIFY_CACHE = new Map(); // token -> { email, until } (5 min, is instance mein)
async function callTokenInfo(token) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(token));
      if ((r.status === 429 || r.status >= 500) && attempt === 0) {
        await new Promise(res => setTimeout(res, 800));
        continue;
      }
      return r;
    } catch (e) {
      if (attempt === 0) {
        await new Promise(res => setTimeout(res, 800));
        continue;
      }
      throw e;
    }
  }
}
async function verifyAdminToken(req) {
  const hh = req.headers.authorization || '';
  const token = hh.startsWith('Bearer ') ? hh.slice(7).trim() : '';
  if (!token) return { ok: false, status: 401, error: 'Login zaroori hai — pehle Admin login karo.' };
  const cached = VERIFY_CACHE.get(token);
  if (cached && cached.until > Date.now()) return { ok: true, email: cached.email };
  if (cached) VERIFY_CACHE.delete(token);
  try {
    const r = await callTokenInfo(token);
    if (r.status === 429) return { ok: false, status: 503, error: 'Server busy hai (Google limit) — 1 minute baad dobara try karo.' };
    if (r.status >= 500) return { ok: false, status: 503, error: 'Server se rabta nahi hua — thodi der baad dobara try karo.' };
    if (!r.ok) {
      VERIFY_CACHE.delete(token);
      return { ok: false, status: 401, error: 'Login token galat ya expire — dobara login karo.' };
    }
    const info = await r.json();
    if (info.aud !== TOKEN_AUD) return { ok: false, status: 403, error: 'Token is project ka nahi hai.' };
    if (!ADMIN_EMAILS.includes((info.email || '').toLowerCase())) return { ok: false, status: 403, error: 'Ye email Admin ke liye register nahi hai.' };
    if (VERIFY_CACHE.size > 100) VERIFY_CACHE.clear();
    VERIFY_CACHE.set(token, { email: info.email, until: Date.now() + 5 * 60 * 1000 });
    return { ok: true, email: info.email };
  } catch (e) {
    return { ok: false, status: 503, error: 'Server se rabta nahi hua — thodi der baad dobara try karo.' };
  }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const auth = await verifyAdminToken(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  const key = process.env.FASTSMM_API_KEY;
  if (!key) {
    return res.status(500).json({ error: 'FASTSMM_API_KEY env var nahi mili — Vercel Settings → Environment Variables mein set karo' });
  }

  const b = req.body || {};

  // --- naya order provider ko bhejo ---
  if (b.action === 'add') {
    const service = parseInt(b.service, 10);
    const quantity = parseInt(b.quantity, 10);
    const link = String(b.link || '').trim();
    if (!service || !quantity || quantity < 1 || !link) {
      return res.status(400).json({ error: 'service, quantity aur link zaroori hain' });
    }
    const comments = String(b.comments || '').trim();
    const payload = { key: key, action: 'add', service: service, link: link, quantity: quantity };
    if (comments) payload.comments = comments; // custom comments: har line ek comment
    const out = await callProvider(payload);
    if (out.order) return res.status(200).json({ ok: true, providerOrderId: out.order });
    return res.status(502).json({ ok: false, error: out.error || 'provider ne order nahi liya', detail: out });
  }

  // --- provider par order ka status dekho ---
  if (b.action === 'status') {
    const order = String(b.order || '').trim();
    if (!order) return res.status(400).json({ error: 'order id zaroori hai' });
    const out = await callProvider({ key: key, action: 'status', order: order });
    return res.status(200).json({ ok: true, provider: out });
  }

  // --- provider balance dekho ---
  if (b.action === 'balance') {
    const out = await callProvider({ key: key, action: 'balance' });
    return res.status(200).json({ ok: true, balance: out.balance, currency: out.currency, detail: out });
  }

  return res.status(400).json({ error: 'action galat hai — add, status ya balance likho' });
};
