// api/customer.js — Customer login system (Pak SMM style).
// Register/login username+email+password, password scrypt hash + salt ke
// saath RTDB customers/{username} mein (plain kabhi nahi). Session token
// server-signed (lib/admin.js createToken/verifyToken), role 'customer'.
// Balance customers/{username}/balance — Add Funds request fundRequests
// mein jati hai (customer field ke saath), Admin approve kare to customer
// balance badhta hai (api/admin.js fundAction). Order balance se kat-ta hai
// (atomic transaction), charge server khud nikalta hai (saadChargeFor).
const crypto = require('crypto');
const lib = require('../lib/admin.js');
const rtdb = require('../lib/rtdb.js');
const COSTS = require('../lib/costs.js');
const SERVICE_IDS = require('../lib/serviceIds.js'); // fsId -> panel serviceId

const attempts = new Map();
function blocked(ip) {
  const a = attempts.get(ip);
  if (!a) return false;
  if (Date.now() - a.firstAt > 15 * 60 * 1000) { attempts.delete(ip); return false; }
  return a.count >= 10;
}
function failed(ip) {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.firstAt > 15 * 60 * 1000) attempts.set(ip, { count: 1, firstAt: Date.now() });
  else a.count += 1;
}
function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'] || '';
  return String(fwd).split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}
function hashPass(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function emailKey(email) {
  return crypto.createHash('sha256').update(String(email).toLowerCase().trim()).digest('hex');
}
function publicUser(u) {
  return { username: u.username, email: u.email, phone: u.phone || '', balance: Number(u.balance || 0) };
}
function authCustomer(req) {
  const data = lib.verifyToken(req);
  if (!data || data.role !== 'customer' || !data.user) return null;
  return data.user;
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

  try { lib.getAdmin(); } catch (e) { return res.status(503).json({ error: e.message }); }

  try {
    if (action === 'register') {
      const ip = clientIp(req);
      if (blocked(ip)) return res.status(429).json({ error: 'Bohat dafa try kiya — 15 minute baad try karo.' });
      const username = String(body.username || '').trim().toLowerCase();
      const email = String(body.email || '').trim().toLowerCase().slice(0, 120);
      const phone = String(body.phone || '').trim().slice(0, 20);
      const password = String(body.password || '');
      if (!/^[a-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username 3-20 characters ho — sirf chhoti abc, number aur _ (underscore).' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Sahi email likho.' });
      if (password.length < 6) return res.status(400).json({ error: 'Password kam az kam 6 characters ka rakho.' });
      const existing = await rtdb.get('customers/' + username);
      if (existing) { failed(ip); return res.status(400).json({ error: 'Ye username pehle se hai — doosra rakho ya login karo.' }); }
      const emailOwner = await rtdb.get('customerEmails/' + emailKey(email));
      if (emailOwner) { failed(ip); return res.status(400).json({ error: 'Ye email pehle se register hai — login karo.' }); }
      const salt = crypto.randomBytes(16).toString('hex');
      const user = {
        username, email, phone, salt, passHash: hashPass(password, salt),
        balance: 0, createdAt: new Date().toISOString()
      };
      await rtdb.set('customers/' + username, user);
      await rtdb.set('customerEmails/' + emailKey(email), username);
      attempts.delete(ip);
      return res.status(200).json({ ok: true, token: lib.createToken({ role: 'customer', user: username }), user: publicUser(user) });
    }

    if (action === 'login') {
      const ip = clientIp(req);
      if (blocked(ip)) return res.status(429).json({ error: 'Bohat dafa ghalat try kiya — 15 minute baad try karo.' });
      const id = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      let username = id;
      if (id.includes('@')) username = await rtdb.get('customerEmails/' + emailKey(id));
      const user = username ? await rtdb.get('customers/' + username) : null;
      if (!user || !user.salt || !user.passHash) { failed(ip); return res.status(401).json({ error: 'Ghalat username/email ya password.' }); }
      const a = Buffer.from(hashPass(password, user.salt));
      const b = Buffer.from(String(user.passHash));
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { failed(ip); return res.status(401).json({ error: 'Ghalat username/email ya password.' }); }
      attempts.delete(ip);
      return res.status(200).json({ ok: true, token: lib.createToken({ role: 'customer', user: user.username }), user: publicUser(user) });
    }


    // ---- Forgot password: code banta hai, Admin (Saad) ko dikhta hai ----
    // Panel khud WhatsApp nahi bhej sakta — customer helpline par rabta
    // karke Saad se code leta hai, phir yahin code + naya password likhta hai.
    if (action === 'forgotRequest') {
      const ip = clientIp(req);
      if (blocked(ip)) return res.status(429).json({ error: 'Bohat dafa try kiya — 15 minute baad try karo.' });
      const id = String(body.username || '').trim().toLowerCase();
      let username = id;
      if (id.includes('@')) username = await rtdb.get('customerEmails/' + emailKey(id));
      const user = (username && /^[a-z0-9_]{3,20}$/.test(username))
        ? await rtdb.get('customers/' + username) : null;
      if (user) {
        const now = Date.now();
        const existing = await rtdb.get('passwordResets/' + username).catch(() => null);
        // Taaza code (1 minute se kam purana) dobara mat badlo — Saad ne
        // jo code diya hai wahi chale, spam se code change na ho.
        const fresh = existing && !existing.used && existing.expiresAt > now &&
          existing.createdAtMs && (now - existing.createdAtMs) < 60 * 1000;
        if (!fresh) {
          const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
          await rtdb.set('passwordResets/' + username, {
            username, email: user.email || '', phone: user.phone || '',
            codeHash: lib.resetCodeHash(username, code),
            codeEnc: lib.encryptResetCode(code),
            createdAt: new Date(now).toISOString(), createdAtMs: now,
            expiresAt: now + 15 * 60 * 1000, attempts: 0, used: false
          });
        }
      } else {
        failed(ip); // account na mile to bhi jawab waisa hi (enumeration rok)
      }
      // Jawab hamesha ek jaisa — account hai ya nahi, ye nahi batata.
      return res.status(200).json({
        ok: true,
        message: 'Agar ye account hai to reset code Admin ke paas chala gaya hai. Helpline WhatsApp 0300 0851638 par message karke apna username batao aur code lo — code sirf 15 minute valid hai.'
      });
    }

    if (action === 'forgotReset') {
      const ip = clientIp(req);
      if (blocked(ip)) return res.status(429).json({ error: 'Bohat dafa ghalat try kiya — 15 minute baad try karo.' });
      const id = String(body.username || '').trim().toLowerCase();
      const code = String(body.code || '').trim();
      const newPassword = String(body.newPassword || '');
      if (!/^\d{6}$/.test(code)) return res.status(400).json({ error: '6 digit ka code likho jo Admin ne diya hai.' });
      if (newPassword.length < 6) return res.status(400).json({ error: 'Naya password kam az kam 6 characters ka rakho.' });
      let username = id;
      if (id.includes('@')) username = await rtdb.get('customerEmails/' + emailKey(id));
      if (!username || !/^[a-z0-9_]{3,20}$/.test(username)) {
        failed(ip);
        return res.status(400).json({ error: 'Code expire ho gaya ya request nahi mili — dobara code mangwao.' });
      }
      const reqRec = await rtdb.get('passwordResets/' + username).catch(() => null);
      if (!reqRec || reqRec.used || !reqRec.expiresAt || reqRec.expiresAt <= Date.now()) {
        if (reqRec) await rtdb.remove('passwordResets/' + username).catch(() => null);
        failed(ip);
        return res.status(400).json({ error: 'Code expire ho gaya ya request nahi mili — dobara code mangwao.' });
      }
      if (Number(reqRec.attempts || 0) >= 5) {
        await rtdb.remove('passwordResets/' + username).catch(() => null);
        failed(ip);
        return res.status(429).json({ error: 'Bohat dafa ghalat code likha — code band ho gaya. Dobara code mangwao.' });
      }
      const a = Buffer.from(lib.resetCodeHash(username, code));
      const b = Buffer.from(String(reqRec.codeHash || ''));
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        const tries = Number(reqRec.attempts || 0) + 1;
        await rtdb.update('passwordResets/' + username, { attempts: tries }).catch(() => null);
        failed(ip);
        return res.status(401).json({ error: 'Ghalat code — ' + Math.max(0, 5 - tries) + ' koshish baqi hai.' });
      }
      const user = await rtdb.get('customers/' + username);
      if (!user) return res.status(404).json({ error: 'Account nahi mila.' });
      const salt = crypto.randomBytes(16).toString('hex');
      await rtdb.update('customers/' + username, { salt, passHash: hashPass(newPassword, salt) });
      await rtdb.remove('passwordResets/' + username).catch(() => null); // code ek dafa hi chalta hai
      attempts.delete(ip);
      const fresh = { ...user, salt };
      return res.status(200).json({
        ok: true, message: 'Password reset ho gaya — login kar diya hai.',
        token: lib.createToken({ role: 'customer', user: username }), user: publicUser(fresh)
      });
    }

    if (action === 'api') {
      const key = String(body.key || '');
      if (!key) return res.status(401).json({ error: 'API key likho.' });
      const keyHash = crypto.createHash('sha256').update(key).digest('hex');
      const uname = await rtdb.get('customerApiKeys/' + keyHash);
      if (!uname) return res.status(401).json({ error: 'Ghalat API key.' });
      const u = await rtdb.get('customers/' + uname);
      if (!u) return res.status(401).json({ error: 'Account nahi mila.' });
      const doWhat = String(body.do || 'balance');
      if (doWhat === 'balance') return res.status(200).json({ ok: true, balance: Number(u.balance || 0), currency: 'PKR' });
      if (doWhat === 'services') {
        const sv = await rtdb.get('syncedServices').catch(() => null);
        const list = (sv && Array.isArray(sv.list)) ? sv.list.map(s => ({ service: s.fsId, name: s.name, category: s.category || s.platName || '', rate: s.price, min: s.min, max: s.max })) : [];
        return res.status(200).json({ ok: true, services: list });
      }
      if (doWhat === 'status') {
        const oid = String(body.order || '');
        const o = oid ? await rtdb.get('smmOrders/' + oid).catch(() => null) : null;
        if (!o || o.customer !== uname) return res.status(404).json({ error: 'Order nahi mila.' });
        return res.status(200).json({ ok: true, order: o.id, status: o.status, charge: o.total, quantity: o.qty, remains: (typeof o.remains === 'number' ? o.remains : null) });
      }
      return res.status(400).json({ error: 'do mein balance, services ya status likho.' });
    }

    // ---- baaki actions: customer login zaroori ----
    const username = authCustomer(req);
    if (!username) return res.status(401).json({ error: 'Pehle login karo.' });
    const me = await rtdb.get('customers/' + username);
    if (!me) return res.status(401).json({ error: 'Account nahi mila — dobara login karo.' });


    if (action === 'genApiKey') {
      const apiKey = 'sm_' + crypto.randomBytes(24).toString('hex');
      const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex');
      if (me.apiKeyHash) await rtdb.remove('customerApiKeys/' + me.apiKeyHash).catch(() => null);
      await rtdb.set('customerApiKeys/' + keyHash, username);
      await rtdb.set('customers/' + username + '/apiKeyHash', keyHash);
      return res.status(200).json({ ok: true, apiKey });
    }

    if (action === 'me') {
      const allOrders = await rtdb.get('smmOrders').catch(() => null);
      const orders = Object.values(allOrders || {})
        .filter(o => o && o.customer === username)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .map(o => ({
          id: o.id, service: o.service, serviceId: o.serviceId, fsId: o.fsId,
          link: o.link, qty: o.qty, total: o.total, status: o.status,
          remains: (typeof o.remains === 'number' ? o.remains : null),
          createdAt: o.createdAt
        }));
      const allFunds = await rtdb.get('fundRequests').catch(() => null);
      const funds = Object.entries(allFunds || {})
        .filter(([, r]) => r && r.customer === username)
        .map(([key, r]) => ({ key, amount: r.amount, tid: r.tid, method: r.method || '', status: r.status, at: r.at }))
        .sort((a, b) => String(b.key).localeCompare(String(a.key)));
      return res.status(200).json({ ok: true, user: publicUser(me), orders, funds });
    }

    if (action === 'addFunds') {
      const amount = Math.round(Number(body.amount));
      const tid = String(body.tid || '').trim().slice(0, 30);
      const method = ['JazzCash', 'EasyPaisa'].includes(body.method) ? body.method : 'JazzCash';
      if (!tid || !isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Amount aur TID dono likho.' });
      const all = await rtdb.get('fundRequests');
      const dup = Object.values(all || {}).some(r => r && String(r.tid) === tid && r.status !== 'Rejected');
      if (dup) return res.status(400).json({ error: 'Ye TID pehle se istemal ho chuki hai.' });
      await rtdb.push('fundRequests', {
        name: username, phone: me.phone || '', email: me.email, customer: username,
        amount, tid, method, status: 'Pending', at: new Date().toISOString()
      });
      return res.status(200).json({ ok: true });
    }

    if (action === 'placeOrder') {
      const serviceId = String(body.serviceId || '');
      const link = String(body.link || '').trim().slice(0, 500);
      const qty = Math.round(Number(body.qty));
      const comments = String(body.comments || '').trim().slice(0, 2000);
      if (!serviceId || !/^https?:\/\//i.test(link)) return res.status(400).json({ error: 'Service aur sahi link (http se shuru) likho.' });
      if (!isFinite(qty) || qty <= 0 || qty > 10000000) return res.status(400).json({ error: 'Sahi quantity likho.' });
      // Service server-side confirm karo (synced list ya purani services).
      let svc = null;
      const sv = await rtdb.get('syncedServices').catch(() => null);
      if (sv && Array.isArray(sv.list)) svc = sv.list.find(s => s.id === serviceId) || null;
      if (!svc && COSTS[serviceId]) {
        const fsId = Object.keys(SERVICE_IDS).find(k => SERVICE_IDS[k] === serviceId);
        svc = { id: serviceId, fsId: fsId ? parseInt(fsId, 10) : null, name: String(body.serviceName || serviceId).slice(0, 160), min: 1, max: 10000000 };
      }
      if (!svc) return res.status(400).json({ error: 'Ye service nahi mili — page refresh karke dobara try karo.' });
      if (svc.min && qty < svc.min) return res.status(400).json({ error: 'Is service ki kam az kam quantity ' + svc.min + ' hai.' });
      if (svc.max && qty > svc.max) return res.status(400).json({ error: 'Is service ki zyada se zyada quantity ' + svc.max + ' hai.' });
      const charge = await lib.saadChargeFor(serviceId, qty);
      if (charge === null || charge <= 0) return res.status(400).json({ error: 'Is service ka rate nahi mila — Admin se rabta karo.' });
      // Balance se atomic katauti.
      const ded = await rtdb.transaction('customers/' + username + '/balance', cur => {
        const bal = Number(cur || 0);
        if (bal < charge) return; // abort — paisa nahi kat-ta
        return bal - charge;
      });
      if (!ded.committed) {
        return res.status(400).json({ error: 'Balance kam hai — is order ke Rs ' + charge.toLocaleString('en-PK') + ' chahiye, tumhara balance Rs ' + Number(me.balance || 0).toLocaleString('en-PK') + ' hai. Pehle Add Funds karo.', charge, balance: Number(me.balance || 0) });
      }
      const nameOverride = await rtdb.get('nameOverrides/' + serviceId).catch(() => null);
      const orderId = 'SM-' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, '0');
      const order = {
        id: orderId,
        service: (typeof nameOverride === 'string' && nameOverride.trim()) ? nameOverride : svc.name,
        serviceId, fsId: svc.fsId || null,
        qty, total: charge, unitPrice: Math.round(charge * 1000 / qty * 100) / 100,
        link, name: username, phone: me.phone || '', comments,
        status: 'Pending', paid: true, customer: username,
        createdAt: new Date().toISOString()
      };
      try {
        await rtdb.set('smmOrders/' + orderId, order);
      } catch (e) {
        await rtdb.transaction('customers/' + username + '/balance', cur => Number(cur || 0) + charge);
        return res.status(503).json({ error: 'Order save nahi hua — balance wapas kar diya hai, dobara try karo.' });
      }
      return res.status(200).json({ ok: true, orderId, charge, balance: Number(ded.value || 0) });
    }

    return res.status(400).json({ error: 'Unknown action: ' + action });
  } catch (e) {
    return res.status(503).json({ error: 'Server se rabta nahi hua — thodi der baad dobara try karo.' });
  }
};
