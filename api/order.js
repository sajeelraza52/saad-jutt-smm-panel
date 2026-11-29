// api/order.js — v13: Saad Jutt SMM Panel → provider auto-order
// Vercel serverless function.
//
// v13 SYSTEM CHANGE: Firebase ID token / tokeninfo HATA diya. Ab har request
// ke saath 30-din ka server session token aata hai (api/admin.js login se),
// jo server khud HMAC se check karta hai — na Google call, na har ghante
// expiry, na tokeninfo limit. Session khatam ho to dobara login karo.
//
// API KEY KA RULE: provider key sirf env var FASTSMM_API_KEY se aati hai.
// Key ko kabhi is file mein, HTML mein ya chat mein mat likhna.
// Service account + admin passwords bhi env vars mein hain (SETUP.txt dekho).
//
// 'add' mein Saad wallet ki katauti AB SERVER karta hai (atomic transaction):
// pehle balance check + katauti, phir provider call; provider na le to refund.
// Charge server khud nikalta hai (lib/costs.js + priceOverrides) — client ke
// bheje hue charge par bharosa nahi.
const lib = require('../lib/admin.js');

const PROVIDER_API = 'https://fastsmmstore.com/api/v2';
// Verified 2026-11-28: /api/v2 with key+action works. /api (bina v2) galat
// endpoint hai — wahan har request par "action is not specfied" aata hai.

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

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  // Pehle server setup check (service account) — warna session check
  // ghalat 'Session khatam' dikhayega jab asal masla setup hai.
  let admin;
  try { admin = lib.getAdmin(); } catch (e) { return res.status(503).json({ error: e.message }); }
  const session = lib.verifySession(req);
  if (!session) return res.status(401).json({ error: 'Session khatam — dobara login karo.' });

  const key = process.env.FASTSMM_API_KEY;
  if (!key) {
    return res.status(500).json({ error: 'FASTSMM_API_KEY env var nahi mili — Vercel Settings → Environment Variables mein set karo' });
  }

  let b = {};
  try { b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch (e) { b = {}; }

  // --- naya order provider ko bhejo (wallet katauti server-side) ---
  if (b.action === 'add') {
    const service = parseInt(b.service, 10);
    const quantity = parseInt(b.quantity, 10);
    const link = String(b.link || '').trim();
    const serviceId = String(b.serviceId || '').trim();
    const unitPrice = Number(b.unitPrice);
    if (!service || !quantity || quantity < 1 || !link || !serviceId) {
      return res.status(400).json({ error: 'service, quantity, link aur serviceId zaroori hain' });
    }
    const db = admin.db;
    const charge = await lib.saadChargeFor(db, serviceId, quantity, isFinite(unitPrice) ? unitPrice : undefined);
    if (charge === null) return res.status(400).json({ error: 'Is service ka rate nahi mila — serviceId check karo.' });
    // Atomic katauti: balance kam ho to transaction abort (paisa nahi kat-ta).
    const walletRef = db.ref('saadWallet/balance');
    const ded = await walletRef.transaction(cur => {
      const bal = Number(cur || 0);
      if (bal < charge) return; // abort
      return bal - charge;
    });
    if (!ded.committed) {
      return res.status(400).json({ error: 'Saad ka balance kam hai — is order ke Rs ' + charge + ' chahiye. Pehle Add Balance karo.', charge });
    }
    const newBalance = Number(ded.snapshot.val() || 0);
    const comments = String(b.comments || '').trim();
    const payload = { key: key, action: 'add', service: service, link: link, quantity: quantity };
    if (comments) payload.comments = comments; // custom comments: har line ek comment
    const out = await callProvider(payload);
    if (out.order) return res.status(200).json({ ok: true, providerOrderId: out.order, charge, newBalance });
    // Provider ne order nahi liya — katauti wapas karo (refund).
    await walletRef.transaction(cur => Number(cur || 0) + charge);
    return res.status(502).json({ ok: false, error: out.error || 'provider ne order nahi liya', detail: out, charge });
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
