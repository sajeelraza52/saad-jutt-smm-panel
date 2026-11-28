// api/svc-tmp.js — TEMPORARY, one-time use only.
// Provider ki poori services list nikaalne ke liye (v11 build).
// Secret query param ke baghair kuch nahi deta. Kaam khatam hote hi
// is file ko DELETE kar dena hai (v11 push mein) — ye live nahi rehni.
// Usage (ek dafa): GET /api/svc-tmp?k=c914de8eebb16860ca3d55065fefd470
const PROVIDER_API = 'https://fastsmmstore.com/api/v2';
module.exports = async (req, res) => {
  if (req.query.k !== 'c914de8eebb16860ca3d55065fefd470') {
    return res.status(404).json({ error: 'not found' });
  }
  const key = process.env.FASTSMM_API_KEY;
  if (!key) return res.status(500).json({ error: 'no key' });
  const body = new URLSearchParams({ key: key, action: 'services' });
  const r = await fetch(PROVIDER_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body
  });
  const text = await r.text();
  res.setHeader('Content-Type', 'application/json');
  return res.status(200).send(text);
};
