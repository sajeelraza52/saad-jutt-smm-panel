// api/svc-tmp.js — DELETED (v11). This file used to be a one-time,
// secret-gated services-list fetch for the v11 build. It is now dead:
// it answers 404 to everything and holds no secret.
module.exports = async (req, res) => {
  return res.status(404).json({ error: 'not found' });
};
