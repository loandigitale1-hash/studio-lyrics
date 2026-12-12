// Notifications sur le téléphone (Web Push), sans dépendance.
// Clés VAPID dérivées du secret Redis déjà présent sur Vercel : rien à configurer.
const crypto = require('crypto');
const { verify, redis, OWNER, getUser } = require('./auth');
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || 'x';
const b64u = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();

let VK = null;
const vapid = () => {
  if (VK) return VK;
  for (let i = 0; i < 10; i++) {
    const d = hmac('studio-lyrics-vapid-' + i, TOKEN);
    try { const e = crypto.createECDH('prime256v1'); e.setPrivateKey(d); const pub = e.getPublicKey();
      const jwk = { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) };
      VK = { pub, key: crypto.createPrivateKey({ key: jwk, format: 'jwk' }) }; return VK; } catch (e) {}
  }
  throw new Error('vapid');
};
const jwt = (aud) => {
  const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const c = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://lyrics.slydeo.app' }));
  const sig = crypto.sign('sha256', Buffer.from(h + '.' + c), { key: vapid().key, dsaEncoding: 'ieee-p1363' });
  return h + '.' + c + '.' + b64u(sig);
};
// chiffrement aes128gcm (RFC 8291 / 8188)
const encrypt = (sub, payload) => {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const e = crypto.createECDH('prime256v1'); e.generateKeys(); const as = e.getPublicKey(), shared = e.computeSecret(ua);
  const ikm = hmac(hmac(auth, shared), Buffer.concat([Buffer.from('WebPush: info\0'), ua, as, Buffer.from([1])]));
  const salt = crypto.randomBytes(16), prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);
  const ci = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([ci.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), ci.final(), ci.getAuthTag()]);
  const head = Buffer.alloc(21); salt.copy(head); head.writeUInt32BE(4096, 16); head[20] = 65;
  return Buffer.concat([head, as, body]);
};
const send = async (sub, payload) => {
  const u = new URL(sub.endpoint);
  const r = await fetch(sub.endpoint, { method: 'POST', body: encrypt(sub, payload), headers: {
    TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
    Authorization: 'vapid t=' + jwt(u.origin) + ', k=' + b64u(vapid().pub) } });
  return r.status;
};
const okSub = (s) => s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000 && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';

module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  try {
    if (req.method === 'GET') return res.json({ key: b64u(vapid().pub) });
    let body = ''; for await (const c of req) { body += c; if (body.length > 8000) break; }
    const b = JSON.parse(body || '{}');
    const a = await verify(b.token); if (!a) return res.json({ err: 'session' });
    if (b.action === 'sub' || b.action === 'unsub') {
      const [v] = await redis([['HGET', 'pushs', a.phone]]); let L = v ? JSON.parse(v) : [];
      if (b.action === 'sub') { if (!okSub(b.sub)) return res.json({ err: 'abonnement' }); L = [...L.filter(s => s.endpoint !== b.sub.endpoint), { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth }, at: Date.now() }].slice(-5); }
      else L = L.filter(s => s.endpoint !== (b.sub && b.sub.endpoint));
      await redis([L.length ? ['HSET', 'pushs', a.phone, JSON.stringify(L)] : ['HDEL', 'pushs', a.phone]]);
      return res.json({ ok: true });
    }
    if (a.phone !== OWNER) return res.status(403).json({ err: 'admin' });
    const [all] = await redis([['HGETALL', 'pushs']]);
    const map = {}; for (let i = 0; i < (all || []).length; i += 2) map[all[i]] = JSON.parse(all[i + 1]);
    if (b.action === 'count') return res.json({ users: Object.keys(map).length, devices: Object.values(map).reduce((n, l) => n + l.length, 0) });
    if (b.action === 'send') {
      const title = String(b.title || 'Studio Lyrics').slice(0, 60), msg = String(b.body || '').slice(0, 180);
      if (!msg) return res.json({ err: 'message vide' });
      const target = ['all', 'pro', 'free', 'me'].includes(b.target) ? b.target : 'all';
      let phones = Object.keys(map);
      if (target === 'me') phones = phones.filter(p => p === OWNER);
      else if (target !== 'all') { const us = await Promise.all(phones.map(p => getUser(p))); phones = phones.filter((p, i) => p !== OWNER && us[i] && ((us[i].plan === 'pro') === (target === 'pro'))); }
      const payload = JSON.stringify({ title, body: msg, url: '/' });
      let ok = 0, fail = 0; const dead = {};
      await Promise.all(phones.flatMap(p => map[p].map(async s => {
        try { const st = await send(s, payload); if (st >= 200 && st < 300) ok++; else { fail++; if (st === 404 || st === 410) (dead[p] = dead[p] || []).push(s.endpoint); } } catch (e) { fail++; }
      })));
      const cmds = Object.entries(dead).map(([p, eps]) => { const L = map[p].filter(s => !eps.includes(s.endpoint)); return L.length ? ['HSET', 'pushs', p, JSON.stringify(L)] : ['HDEL', 'pushs', p]; });
      if (cmds.length) await redis(cmds);
      await redis([['LPUSH', 'pushlog', JSON.stringify({ title, body: msg, target, ok, fail, at: Date.now() })], ['LTRIM', 'pushlog', 0, 29]]);
      return res.json({ ok, fail, people: phones.length });
    }
    if (b.action === 'log') { const [l] = await redis([['LRANGE', 'pushlog', 0, 9]]); return res.json({ log: (l || []).map(x => JSON.parse(x)) }); }
    res.json({ err: 'action' });
  } catch (e) { res.status(500).json({ err: 'serveur' }); }
};
module.exports._t = { encrypt, jwt, vapid, b64u };
module.exports.notifyOwner = async (title, body) => {
  const [v] = await redis([['HGET', 'pushs', OWNER]]); if (!v) return 0;
  const payload = JSON.stringify({ title: String(title).slice(0, 60), body: String(body).slice(0, 180), url: '/' });
  const r = await Promise.allSettled(JSON.parse(v).map(s => Promise.race([send(s, payload), new Promise(ok => setTimeout(ok, 3000))])));
  return r.length;
};
