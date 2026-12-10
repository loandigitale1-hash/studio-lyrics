// Vérifie un code d'accès. Les codes valides sont dans la variable Vercel ACCESS_CODES (séparés par des virgules).
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  let body = ''; for await (const c of req) { body += c; if (body.length > 2000) break; }
  let code = ''; try { code = String(JSON.parse(body).code || '').trim().toLowerCase(); } catch (e) {}
  const codes = (process.env.ACCESS_CODES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  res.status(200).json({ ok: Boolean(code) && codes.includes(code) });
};
