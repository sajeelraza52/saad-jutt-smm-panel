// api/order.js — v15: Saad Jutt SMM Panel → provider auto-order
// Vercel serverless function.
//
// v15 SYSTEM CHANGES (panel 100% strong):
// - 'add' ab sirf { orderId } leta hai: server khud order parhta hai aur
//   order ke apne service/link/qty se provider ko bhejta hai — client ke
//   bheje hue rate/link par bharosa nahi. Order Pending + Paid hona zaroori
//   hai (bina payment ke send ab server par bhi block hai).
// - Order bhejne ke baad providerOrderId/status/charge/profit server khud
//   order par likhta hai — client ke updateOrder par bharosa nahi.
// - 'syncStatus': provider status + Partial/Cancelled par bache hue hisse ka
//   auto-refund (ek dafa, partialRefunded flag se) — FAQ mein likha refund
//   ab asal mein hota hai.
// - 'refill': provider refill (sirf refillable services — client button
//   note dekh kar dikhata hai; provider na de to uska error wapas aata hai).
// - Har send / refund / refill ki entry adminLog mein (Master Activity).
// - Provider URL v15.2 se env var FASTSMM_API_URL se aati hai (Vercel mein
//   set, 2026-12-02) — public repo mein provider ka naam nahi raha.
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
const rtdb = require('../lib/rtdb.js');

const PROVIDER_API = process.env.FASTSMM_API_URL;
// v15.2: provider URL ab env var FASTSMM_API_URL se aati hai (public repo se
// provider ka naam hata diya) — Vercel dashboard mein set hai (2026-12-02).
// Env var na ho to neeche 500 aata hai, provider calls nahi tootti.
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

// Activity log — kabhi main flow ko rokti nahi (fail ho to ignore).
async function logAdmin(by, action, orderId, detail) {
  try {
    await rtdb.push('adminLog', { at: new Date().toISOString(), by, action, orderId: orderId || '', detail: detail || '' });
  } catch (e) { /* log na likha to kaam nahi rukta */ }
}

function mapProviderStatus(s) {
  s = String(s || '').toLowerCase();
  if (s === 'completed') return 'Completed';
  if (s === 'canceled' || s === 'cancelled') return 'Cancelled';
  if (s === 'partial') return 'Partial';
  if (s === 'in progress' || s === 'processing' || s === 'pending') return 'In Progress';
  return null;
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
  if (!PROVIDER_API) {
    return res.status(500).json({ error: 'FASTSMM_API_URL env var nahi mili — Vercel Settings → Environment Variables mein set karo' });
  }

  let b = {};
  try { b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch (e) { b = {}; }

  // --- naya order provider ko bhejo (wallet katauti server-side) ---
  // v15: sirf orderId aata hai — order ke apne fields use hote hain.
  if (b.action === 'add') {
    const orderId = String(b.orderId || '').trim();
    if (!orderId) return res.status(400).json({ error: 'orderId zaroori hai — panel ka naya version hai, page refresh karo.' });
    const o = await rtdb.get('smmOrders/' + orderId).catch(() => null);
    if (!o) return res.status(404).json({ error: 'Order nahi mila: ' + orderId });
    if (o.status !== 'Pending' || o.providerOrderId) {
      return res.status(400).json({ error: 'Ye order pehle hi bheja ja chuka hai ya Pending nahi hai.' });
    }
    if (o.paid !== true) {
      return res.status(400).json({ error: 'Payment confirm nahi hui — pehle order ko Paid karo, phir bhejo.' });
    }
    const service = parseInt(o.fsId, 10);
    const quantity = parseInt(o.qty, 10);
    const link = String(o.link || '').trim();
    const serviceId = String(o.serviceId || '').trim();
    if (!service || !quantity || quantity < 1 || !link || !serviceId) {
      return res.status(400).json({ error: 'Order mein service/link/quantity poori nahi hai.' });
    }
    const charge = await lib.saadChargeFor(serviceId, quantity, isFinite(Number(o.unitPrice)) ? Number(o.unitPrice) : undefined);
    if (charge === null) return res.status(400).json({ error: 'Is service ka rate nahi mila — serviceId check karo.' });
    // Atomic katauti (REST ETag transaction): balance kam ho to abort (paisa nahi kat-ta).
    const ded = await rtdb.transaction('saadWallet/balance', cur => {
      const bal = Number(cur || 0);
      if (bal < charge) return; // abort
      return bal - charge;
    });
    if (!ded.committed) {
      return res.status(400).json({ error: 'Saad ka balance kam hai — is order ke Rs ' + charge + ' chahiye. Pehle Add Balance karo.', charge });
    }
    const newBalance = Number(ded.value || 0);
    const comments = String(o.comments || '').trim();
    const payload = { key: key, action: 'add', service: service, link: link, quantity: quantity };
    if (comments) payload.comments = comments; // custom comments: har line ek comment
    const out = await callProvider(payload);
    if (out.order) {
      // Order record server khud update karta hai (client par bharosa nahi).
      const patch = { providerOrderId: out.order, status: 'In Progress', saadCharge: charge, saadProfit: (Number(o.total) || 0) - charge };
      try { await rtdb.update('smmOrders/' + orderId, patch); } catch (e) {
        // Provider ne order le liya par panel record update nahi hua — paise
        // kat chuke hain, is liye providerOrderId wapas do taake Master
        // manually theek kar sake (refund NAHI — order provider par live hai).
        return res.status(502).json({ ok: false, error: 'Provider ne order le liya (#' + out.order + ') par panel record update nahi hua — Master se rabta karo, refund mat karo.', providerOrderId: out.order, charge, newBalance });
      }
      await logAdmin(session.role, 'send', orderId, 'Provider #' + out.order + ', charge Rs ' + charge);
      return res.status(200).json({ ok: true, providerOrderId: out.order, charge, newBalance });
    }
    // Provider ne order nahi liya — katauti wapas karo (refund).
    await rtdb.transaction('saadWallet/balance', cur => Number(cur || 0) + charge);
    return res.status(502).json({ ok: false, error: out.error || 'provider ne order nahi liya', detail: out, charge });
  }

  // --- provider order ka status sync karo + Partial/Cancelled refund ---
  // v15: status bhi server sync karta hai taake Partial refund waqai ho.
  // v16: remains bhi order par save hota hai (card par "Baqi" dikhe); Completed
  // order ka remains sirf force=true par check hota hai — status/refund nahi badalta.
  if (b.action === 'syncStatus') {
    const orderId = String(b.orderId || '').trim();
    if (!orderId) return res.status(400).json({ error: 'orderId zaroori hai' });
    const o = await rtdb.get('smmOrders/' + orderId).catch(() => null);
    if (!o || !o.providerOrderId) return res.status(404).json({ error: 'Bheja hua order nahi mila: ' + orderId });
    if (o.status === 'Completed' && !b.force) return res.status(200).json({ ok: true, status: 'Completed', refunded: 0 });
    const out = await callProvider({ key: key, action: 'status', order: o.providerOrderId });
    const mapped = mapProviderStatus(out.status);
    if (!mapped) return res.status(200).json({ ok: true, status: o.status, provider: out });
    const patch = {};
    const remains = parseInt(out.remains, 10);
    if (isFinite(remains)) patch.remains = remains;
    if (o.status === 'Completed') {
      // v16 force check: sirf remains save karo — status/refund kabhi nahi badalta.
      if (Object.keys(patch).length > 0) await rtdb.update('smmOrders/' + orderId, patch);
      return res.status(200).json({ ok: true, status: 'Completed', remains: isFinite(remains) ? remains : null, refunded: 0, provider: out });
    }
    if (mapped !== o.status) patch.status = mapped;
    // Partial / Cancelled: bacha hua hissa refund (sirf ek dafa).
    let refunded = 0;
    if ((mapped === 'Partial' || mapped === 'Cancelled') && !o.partialRefunded && isFinite(remains) && remains > 0 && o.qty > 0) {
      const charge = (typeof o.saadCharge === 'number') ? o.saadCharge : await lib.saadChargeFor(o.serviceId, o.qty, isFinite(Number(o.unitPrice)) ? Number(o.unitPrice) : undefined);
      if (charge !== null && charge > 0) {
        refunded = Math.min(charge, Math.round(charge * remains / o.qty));
        if (refunded > 0) {
          await rtdb.transaction('saadWallet/balance', cur => Number(cur || 0) + refunded);
          patch.partialRefunded = true;
          patch.partialRefund = refunded;
        }
      }
    }
    if (Object.keys(patch).length > 0) await rtdb.update('smmOrders/' + orderId, patch);
    if (refunded > 0) await logAdmin(session.role, 'partial-refund', orderId, mapped + ', remains ' + remains + ', refund Rs ' + refunded);
    return res.status(200).json({ ok: true, status: mapped, remains: isFinite(remains) ? remains : null, refunded, provider: out });
  }

  // --- provider par order ka status dekho (manual check) ---
  if (b.action === 'status') {
    const order = String(b.order || '').trim();
    if (!order) return res.status(400).json({ error: 'order id zaroori hai' });
    const out = await callProvider({ key: key, action: 'status', order: order });
    return res.status(200).json({ ok: true, provider: out });
  }

  // --- refill (sirf refillable service — provider na de to uska error) ---
  if (b.action === 'refill') {
    const orderId = String(b.orderId || '').trim();
    if (!orderId) return res.status(400).json({ error: 'orderId zaroori hai' });
    const o = await rtdb.get('smmOrders/' + orderId).catch(() => null);
    if (!o || !o.providerOrderId) return res.status(404).json({ error: 'Bheja hua order nahi mila: ' + orderId });
    const out = await callProvider({ key: key, action: 'refill', order: o.providerOrderId });
    if (out.refill) {
      await logAdmin(session.role, 'refill', orderId, 'Provider refill #' + out.refill);
      return res.status(200).json({ ok: true, refill: out.refill });
    }
    return res.status(502).json({ ok: false, error: out.error || 'provider ne refill nahi diya', detail: out });
  }

  // --- provider balance dekho ---
  if (b.action === 'balance') {
    const out = await callProvider({ key: key, action: 'balance' });
    return res.status(200).json({ ok: true, balance: out.balance, currency: out.currency, detail: out });
  }

  return res.status(400).json({ error: 'action galat hai — add, syncStatus, status, refill ya balance likho' });
};
