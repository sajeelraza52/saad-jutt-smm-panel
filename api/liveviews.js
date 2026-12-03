// api/liveviews.js — v16: TikTok video par live views (playCount) check.
// Server-side fetch (browser se TikTok CORS ki wajah se nahi khulta).
// Sirf admin session wale use kar sakte hain — public nahi.
// TikTok kabhi block kar de ya page par data na ho to views: null (fail-safe);
// client "—" dikhata hai, Video kholo button backup hai.
// TikTok page par video stats is shakal mein hote hain:
// "stats":{"diggCount":14,"shareCount":2,"commentCount":6,"playCount":107,...}
const lib = require('../lib/admin.js');

function extractViews(html) {
  if (typeof html !== 'string' || !html) return null;
  let m = html.match(/"stats":\s*\{[^}]*?"playCount":\s*"?(\d+)"?/);
  if (m) return parseInt(m[1], 10);
  m = html.match(/"playCount":\s*"?(\d+)"?/);
  if (m) return parseInt(m[1], 10);
  return null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try { lib.getAdmin(); } catch (e) { return res.status(503).json({ error: e.message }); }
  const session = lib.verifySession(req);
  if (!session) return res.status(401).json({ error: 'Session khatam — dobara login karo.' });
  let b = {};
  try { b = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch (e) { b = {}; }
  const url = String(b.url || '').trim();
  if (!/^https?:\/\/([a-z0-9-]+\.)?tiktok\.com\//i.test(url)) {
    return res.status(400).json({ error: 'Sirf TikTok video link' });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  let html = '';
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: ctrl.signal
    });
    html = await r.text();
  } catch (e) {
    return res.status(200).json({ ok: true, views: null });
  } finally {
    clearTimeout(timer);
  }
  return res.status(200).json({ ok: true, views: extractViews(html) });
};
