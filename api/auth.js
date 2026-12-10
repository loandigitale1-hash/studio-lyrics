// Comptes par numéro de téléphone. Stockage : Upstash Redis. Le numéro propriétaire est admin.
const crypto = require('crypto');
const OWNER = '33766572049';
const URL_ = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const redis = async (cmds) => {
  const r = await fetch(URL_ + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).map(x => x.result);
};
const norm = (p) => { let d = String(p || '').replace(/\D/g, ''); if (d.startsWith('0033')) d = d.slice(2); if (d.startsWith('0')) d = '33' + d.slice(1); return /^\d{9,15}$/.test(d) ? d : ''; };
const sign = (phone, dev) => phone + '.' + dev + '.' + crypto.createHmac('sha256', TOKEN || 'x').update(phone + '|' + dev).digest('hex').slice(0, 32);
const getUser = async (phone) => { const [v] = await redis([['GET', 'u:' + phone]]); return v ? JSON.parse(v) : null; };
const setUser = (phone, u) => redis([['SET', 'u:' + phone, JSON.stringify(u)], ['SADD', 'uidx', phone]]);
// vérifie un jeton -> { phone, user } ou null
const verify = async (tok) => {
  const [phone, dev, sig] = String(tok || '').split('.');
  if (!phone || !dev || !sig || sign(phone, dev) !== tok) return null;
  const user = await getUser(phone);
  return user && user.dev === dev ? { phone, user } : null;
};
const allowed = (a) => a && (a.phone === OWNER || a.user.status === 'approved');
module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({});
  if (!URL_ || !TOKEN) return res.status(500).json({ err: 'config' });
  try {
    let body = ''; for await (const c of req) { body += c; if (body.length > 4000) break; }
    const b = JSON.parse(body || '{}');
    if (b.action === 'login') {
      const dev0 = String(b.dev || '').replace(/[^\w-]/g, '').slice(0, 40), phone = b.phone ? norm(b.phone) : (dev0 ? 'dev-' + dev0 : ''), dev = String(b.dev || '').replace(/[^\w-]/g, '').slice(0, 40), pseudo = String(b.pseudo || '').trim().slice(0, 24);
      if (!phone) return res.json({ err: 'Numéro invalide.' });
      if (b.phone === undefined || b.phone === '') { /* candidature sans numéro */ }
      if (!dev || !pseudo) return res.json({ err: 'Infos manquantes.' });
      let u = await getUser(phone);
      if (u && u.dev !== dev) return res.json({ err: 'Numéro déjà utilisé.' });
      if (!u) { u = { pseudo, dev, status: phone === OWNER ? 'approved' : 'pending', at: Date.now() }; await setUser(phone, u); }
      else if (u.pseudo !== pseudo) { u.pseudo = pseudo; await setUser(phone, u); }
      return res.json({ token: sign(phone, dev), status: phone === OWNER ? 'approved' : u.status, admin: phone === OWNER });
    }
    const a = await verify(b.token);
    if (!a) return res.json({ err: 'session' });
    if (b.action === 'me') return res.json({ status: a.phone === OWNER ? 'approved' : a.user.status, admin: a.phone === OWNER });
    if (a.phone !== OWNER) return res.status(403).json({ err: 'admin' });
    if (b.action === 'list') {
      const [ids] = await redis([['SMEMBERS', 'uidx']]);
      const vals = ids.length ? (await redis([['MGET', ...ids.map(i => 'u:' + i)]]))[0] : [];
      const users = ids.map((p, i) => { const u = vals[i] ? JSON.parse(vals[i]) : {}; return { phone: p, pseudo: u.pseudo, status: p === OWNER ? 'admin' : u.status, at: u.at }; }).sort((x, y) => (y.at || 0) - (x.at || 0));
      return res.json({ users });
    }
    const phone = /^dev-[\w-]+$/.test(String(b.phone || '')) ? String(b.phone) : norm(b.phone);
    if (!phone || phone === OWNER) return res.json({ err: 'numéro' });
    if (b.action === 'set') { const u = await getUser(phone); if (u) { u.status = b.status === 'approved' ? 'approved' : 'pending'; await setUser(phone, u); } return res.json({ ok: true }); }
    if (b.action === 'del') { await redis([['DEL', 'u:' + phone], ['SREM', 'uidx', phone]]); return res.json({ ok: true }); }
    res.json({ err: 'action' });
  } catch (e) { res.status(500).json({ err: 'serveur' }); }
};
module.exports.verify = verify; module.exports.allowed = allowed;
