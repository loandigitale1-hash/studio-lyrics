// Dictionnaire de corrections qui apprend des retouches des utilisateurs.
// Stockage : Upstash Redis (variables UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, ou KV_REST_API_URL / KV_REST_API_TOKEN).
const crypto = require('crypto');
const SEUIL = 3; // nb de personnes différentes qui doivent faire la même correction
const MANUAL = {}; // corrections fixées à la main : { 'mot_entendu': 'mot_corrigé' }

const URL_ = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const redis = async (cmds) => {
  const r = await fetch(URL_ + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(cmds) });
  if (!r.ok) throw new Error('redis ' + r.status);
  return (await r.json()).map(x => x.result);
};
const ok = (s) => typeof s === 'string' && s.length > 0 && s.length <= 30 && !/[\s|]/.test(s);

module.exports = async (req, res) => {
  try {
    if (req.method === 'POST') {
      if (!URL_ || !TOKEN) return res.status(204).end();
      let body = ''; for await (const c of req) { body += c; if (body.length > 20000) break; }
      const pairs = (JSON.parse(body).pairs || []).slice(0, 50).filter(p => Array.isArray(p) && ok(p[0]) && ok(p[1]) && p[0] !== p[1]);
      if (!pairs.length) return res.status(204).end();
      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const voter = crypto.createHash('sha256').update(ip + '|' + (req.headers['user-agent'] || '')).digest('hex').slice(0, 16);
      const cmds = [];
      for (const [f, t] of pairs) { cmds.push(['SADD', 'cv:' + f + '|' + t, voter]); cmds.push(['SADD', 'cidx', f + '|' + t]); }
      await redis(cmds);
      return res.status(204).end();
    }
    const fix = { ...MANUAL };
    let suivies = 0;
    if (URL_ && TOKEN) {
      const [keys] = await redis([['SMEMBERS', 'cidx']]);
      const list = (keys || []).slice(0, 3000);
      suivies = list.length;
      if (list.length) {
        const counts = await redis(list.map(k => ['SCARD', 'cv:' + k]));
        const best = {};
        list.forEach((k, i) => { const [f, t] = k.split('|'); if (counts[i] >= SEUIL && (!best[f] || counts[i] > best[f][1])) best[f] = [t, counts[i]]; });
        for (const f in best) if (!(f in fix)) fix[f] = best[f][0];
      }
    }
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    res.status(200).json({ fix, base: Boolean(URL_ && TOKEN), suivies });
  } catch (e) {
    res.status(200).json({ fix: { ...MANUAL } });
  }
};
