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
const norm = (p) => { let d = String(p || '').replace(/[٠-٩]/g, c => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/\D/g, ''); if (d.startsWith('0033')) d = d.slice(2); if (d.startsWith('330') && d.length === 12) d = '33' + d.slice(3); if (d.startsWith('0')) d = '33' + d.slice(1); if (/^[67]\d{8}$/.test(d)) d = '33' + d; if (d.startsWith('33') && d.length !== 11) return ''; return /^\d{9,15}$/.test(d) ? d : ''; };
const sign = (phone, dev) => phone + '.' + dev + '.' + crypto.createHmac('sha256', TOKEN || 'x').update(phone + '|' + dev).digest('hex').slice(0, 32);
const getUser = async (phone) => { const [v] = await redis([['GET', 'u:' + phone]]); return v ? JSON.parse(v) : null; };
const setUser = (phone, u) => redis([['SET', 'u:' + phone, JSON.stringify(u)], ['SADD', 'uidx', phone]]);
// vérifie un jeton -> { phone, user } ou null
const verify = async (tok) => {
  const [phone, dev, sig] = String(tok || '').split('.');
  if (!phone || !dev || !sig || sign(phone, dev) !== tok) return null;
  const user = await getUser(phone);
  if (!user || !(user.dev === dev || (user.devs || []).includes(dev))) return null;
  // compte relié au propriétaire (ex. son navigateur sur PC) : on agit en tant que propriétaire
  if (user.alias === OWNER && phone !== OWNER) { const o = await getUser(OWNER); if (o && (o.dev === dev || (o.devs || []).includes(dev))) return { phone: OWNER, user: o, via: phone }; }
  return { phone, user };
};
const WEEK = 7 * 864e5, DAY = (t) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Europe/Paris' });
// quota : gratuit = 1 vidéo par semaine glissante depuis l'acceptation ; pro = 2 par jour ; admin = illimité
// abonnement payé (Pro, Pro+, vidéos/jour) : valable 1 mois, puis retour au gratuit tant qu'il n'est pas renouvelé
const MONTH = 30 * 864e5;
const paid = u => !!u && (u.plan === 'pro' || u.daily > 0);
// fixe la date de fin si elle manque (anciens Pro) ; renvoie true si l'abonnement vient d'expirer (le compte repasse en gratuit)
const expire = (u) => {
  if (!paid(u)) return false;
  if (!u.proUntil) { u.proUntil = (u.proAt || Date.now()) + MONTH; if (u.proUntil < Date.now() + 3 * 864e5) u.proUntil = Date.now() + 3 * 864e5; u._dirty = 1; return false; }
  if (Date.now() < u.proUntil) return false;
  u.lastPlan = u.daily ? u.daily + '/jour' : 'pro'; u.plan = 'free'; delete u.daily; u.expiredAt = Date.now(); delete u.proUntil; u._dirty = 1; return true;
};
const quota = (phone, u) => {
  if (phone === OWNER) return { plan: 'admin', left: 99 };
  const now = Date.now(), used = (u.used || []).filter(t => now - t < 3 * WEEK);
  if (u.plan === 'unl') return { plan: 'pro', unl: true, left: 99 };
  // nombre de vidéos par jour choisi par l'admin pour ce membre (sinon 2 pour le Pro)
  if (u.plan === 'pro' || u.daily > 0) { const per = u.daily > 0 ? u.daily : 2, today = (u.vAt || used).filter(t => DAY(t) === DAY(now)).length; return { plan: 'pro', per, left: Math.max(0, per - today) }; }
  const ap = u.apAt || now, start = ap + Math.floor((now - ap) / WEEK) * WEEK, n = used.filter(t => t >= start).length;
  return { plan: 'free', left: Math.max(0, 1 - n), resetAt: start + WEEK };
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
      if (!phone) return res.json({ err: 'Numéro incomplet : tape-le en entier, par exemple 06 12 34 56 78.' });
      if (b.phone === undefined || b.phone === '') { /* candidature sans numéro */ }
      if (!dev || !pseudo) return res.json({ err: 'Infos manquantes.' });
      let u = await getUser(phone);
      if (u && u.alias === OWNER && phone !== OWNER && (u.dev === dev || (u.devs || []).includes(dev))) {
        const o = await getUser(OWNER);
        if (o && (o.dev === dev || (o.devs || []).includes(dev))) return res.json({ token: sign(phone, dev), status: 'approved', admin: true, pseudo: o.pseudo || u.pseudo, ...quota(OWNER, o) });
      }
      if (u && u.dev !== dev && !(u.devs || []).includes(dev)) {
        // le propriétaire peut ajouter un appareil avec un code à usage unique créé depuis son panneau admin
        const code = String(b.code || '').replace(/\D/g, '');
        if (phone === OWNER && code.length === 6) {
          const [ph] = await redis([['GET', 'dc:' + code]]);
          if (ph === phone) { u.devs = [...(u.devs || []), dev].slice(-5); await setUser(phone, u); await redis([['DEL', 'dc:' + code]]); }
          else return res.json({ err: 'Code invalide ou expiré.', needCode: true });
        } else return res.json({ err: phone === OWNER ? 'Ce numéro est déjà connecté sur un autre appareil. Entre le code affiché dans ton espace admin sur cet appareil.' : 'Numéro déjà utilisé.', needCode: phone === OWNER });
      }
      const contact = String(b.contact || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80);
      if (!u) {
        u = { pseudo, dev, status: 'approved', at: Date.now(), apAt: Date.now(), ...(contact ? { contact } : {}) }; await setUser(phone, u);
        // prévient le propriétaire sur son téléphone (si les notifications sont activées)
        if (phone !== OWNER) try { await require('./push').notifyOwner('Nouvel inscrit 👋', pseudo + (contact ? ' · ' + contact : '') + ' vient d’arriver sur le site.'); } catch (e) {}
      }
      if (u.status === 'pending' && !u.blocked) { u.status = 'approved'; u.apAt = u.apAt || Date.now(); await setUser(phone, u); }
      else if (u.pseudo !== pseudo || (contact && u.contact !== contact)) { u.pseudo = pseudo; if (contact) u.contact = contact; await setUser(phone, u); }
      return res.json({ token: sign(phone, dev), status: phone === OWNER ? 'approved' : u.status, admin: phone === OWNER, ...quota(phone, u) });
    }
    // l'app installée sur l'écran d'accueil (iPhone) a sa propre mémoire : on la relie au compte avec un code créé depuis le site
    if (b.action === 'link') {
      const code = String(b.code || '').replace(/\D/g, ''), dev = String(b.dev || '').replace(/[^\w-]/g, '').slice(0, 40);
      if (code.length !== 6 || !dev) return res.json({ err: 'Code à 6 chiffres.' });
      const [ph] = await redis([['GET', 'lk:' + code]]);
      const u = ph && await getUser(ph);
      if (!u) return res.json({ err: 'Code invalide ou expiré : crée-en un nouveau sur le site.' });
      if (u.dev !== dev && !(u.devs || []).includes(dev)) u.devs = [...(u.devs || []), dev].slice(-5);
      await setUser(ph, u); await redis([['DEL', 'lk:' + code]]);
      return res.json({ token: sign(ph, dev), status: ph === OWNER ? 'approved' : u.status, admin: ph === OWNER, pseudo: u.pseudo, ...quota(ph, u) });
    }
    const a = await verify(b.token);
    if (!a) return res.json({ err: 'session' });
    // rapport d'erreur envoyé par le site (export, décodage…) : visible dans l'espace admin
    if (b.action === 'errlog') {
      const cut = (x, n) => String(x || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, n);
      await redis([['LPUSH', 'errlog', JSON.stringify({ pseudo: a.user.pseudo, kind: cut(b.kind, 30), msg: cut(b.msg, 400), ua: cut(b.ua, 220), at: Date.now() })], ['LTRIM', 'errlog', 0, 99]]);
      return res.json({ ok: true });
    }
    // code de secours à usage unique : relie l'appareil d'un membre au compte admin (quand le propriétaire n'a pas son appareil admin sous la main)
    if (b.action === 'claim') {
      const h = crypto.createHash('sha256').update(String(b.secret || '')).digest('hex');
      if (h !== 'a100b1cb1c96702c55f6b67f74ced5d42944d993514f972aa22587dd47367743' || a.phone === OWNER) return res.json({ err: 'code invalide' });
      const [used] = await redis([['SET', 'claim:used', '1', 'NX']]); if (used !== 'OK') return res.json({ err: 'code déjà utilisé' });
      const o = await getUser(OWNER), u = a.user; if (!o) return res.json({ err: 'compte admin introuvable' }); o.devs = [...new Set([...(o.devs || []), u.dev, ...(u.devs || [])].filter(Boolean))].slice(-8);
      u.alias = OWNER; await setUser(OWNER, o); await setUser(a.phone, u); return res.json({ ok: true });
    }
    if (b.action === 'appcode') { const code = String(crypto.randomInt(100000, 1000000)); await redis([['SET', 'lk:' + code, a.phone, 'EX', 1800]]); return res.json({ code }); }
    // plus de validation : les anciens « en attente » entrent aussi (sauf ceux que l'admin a bloqués)
    if (b.action === 'me' && a.user.status === 'pending' && !a.user.blocked && a.phone !== OWNER) { a.user.status = 'approved'; a.user.apAt = a.user.apAt || Date.now(); await setUser(a.phone, a.user); }
    if ((b.action === 'me' || b.action === 'consume') && a.phone !== OWNER) {
      const gone = expire(a.user);
      if (a.user._dirty) { delete a.user._dirty; await setUser(a.phone, a.user); }
      if (gone) try { await require('./push').notifyOwner('Abonnement terminé ⏰', (a.user.pseudo || 'Un membre') + (a.user.contact ? ' · ' + a.user.contact : '') + ' : son ' + (a.user.lastPlan === '10/jour' ? 'Pro+' : 'Pro') + ' a expiré. Renouvelle-le s’il a repayé.'); } catch (e) {}
    }
    if (b.action === 'me') return res.json({ status: a.phone === OWNER ? 'approved' : a.user.status, admin: a.phone === OWNER, ...quota(a.phone, a.user) });
    if (b.action === 'consume') {
      if (!allowed(a)) return res.json({ err: 'accès' });
      const q = quota(a.phone, a.user); if (q.left <= 0) return res.json({ err: 'quota', ...q });
      if (a.phone !== OWNER) { a.user.used = [...(a.user.used || []).filter(t => Date.now() - t < 3 * WEEK), Date.now()]; a.user.vids = (a.user.vids || 0) + 1; a.user.vAt = [...(a.user.vAt || []), Date.now()].slice(-200); await setUser(a.phone, a.user); }
      return res.json({ ok: true, ...quota(a.phone, a.user) });
    }
    // export raté : on rend la vidéo comptée au clic (dernière vidéo de moins de 30 min, 5 remboursements par jour max)
    if (b.action === 'refund') {
      if (a.phone === OWNER) return res.json({ ok: true });
      const u = a.user, now = Date.now(), last = (u.vAt || []).slice(-1)[0] || 0, rf = (u.rfAt || []).filter(t => DAY(t) === DAY(now));
      if (last && now - last < 30 * 60e3 && rf.length < 5) {
        u.vAt = u.vAt.slice(0, -1); const i = (u.used || []).lastIndexOf(last); if (i >= 0) u.used.splice(i, 1);
        u.vids = Math.max(0, (u.vids || 1) - 1); u.rfAt = [...rf, now]; await setUser(a.phone, u);
      }
      return res.json({ ok: true, ...quota(a.phone, u) });
    }
    // statistiques : temps passé (envoyé par la page quand elle est à l'écran), jours actifs, popup Pro vue / cliquée
    if (b.action === 'ping') {
      if (a.phone === OWNER) return res.json({ ok: true });
      const u = a.user, now = Date.now(), sec = Math.max(0, Math.min(120, Math.round(+b.sec || 0)));
      u.time = (u.time || 0) + sec; u.last = now;
      const d = DAY(now); if (!(u.days || []).includes(d)) u.days = [...(u.days || []), d].slice(-90);
      const EV = ['pw', 'pwsend'];
      if (EV.includes(b.ev)) { u.ev = u.ev || {}; u.ev[b.ev] = (u.ev[b.ev] || 0) + 1; if (!u.ev[b.ev + 'At']) u.ev[b.ev + 'At'] = now; }
      await setUser(a.phone, u); return res.json({ ok: true });
    }
    if (b.action === 'onboard') {
      if (!allowed(a)) return res.json({ err: 'accès' });
      const AG = ['naiart', 'nexus', 'kleeq'];
      const ag = (Array.isArray(b.ag) ? b.ag : []).filter(x => AG.includes(x));
      const other = String(b.other || '').trim().slice(0, 60);
      a.user.onb = { ag, other, at: Date.now() }; await setUser(a.phone, a.user);
      if (other) await redis([['LPUSH', 'agrep', JSON.stringify({ pseudo: a.user.pseudo || '', phone: a.phone, name: other, at: Date.now() })], ['LTRIM', 'agrep', 0, 199]]);
      return res.json({ ok: true });
    }
    // paroles calées une fois par l'admin pour un début de son de la banque : tout le monde les reçoit déjà calées
    if (b.action === 'getwords') { const k = String(b.key || '').slice(0, 200); const [v] = await redis([['HGET', 'bankwords', k]]); let w = null; try { w = v ? JSON.parse(v) : null; } catch (e) {} return res.json({ words: Array.isArray(w) ? w : null }); }
    if (a.phone !== OWNER) return res.status(403).json({ err: 'admin' });
    if (b.action === 'setwords') {
      const k = String(b.key || '').slice(0, 200); if (!/^bank\//.test(k)) return res.json({ err: 'clé' });
      const w = (Array.isArray(b.words) ? b.words : []).slice(0, 600).map(x => ({ t: String(x.t || '').slice(0, 40), o: String(x.o || x.t || '').slice(0, 40), g: !!x.g, a: Math.round(+x.a * 1000) / 1000, b: Math.round(+x.b * 1000) / 1000 })).filter(x => x.t && isFinite(x.a) && isFinite(x.b));
      if (w.length) await redis([['HSET', 'bankwords', k, JSON.stringify(w)]]); else await redis([['HDEL', 'bankwords', k]]);
      return res.json({ ok: true, n: w.length });
    }
    if (b.action === 'errors') { const [l] = await redis([['LRANGE', 'errlog', 0, 49]]); return res.json({ errors: (l || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean) }); }
    if (b.action === 'errclear') { await redis([['DEL', 'errlog']]); return res.json({ ok: true }); }
    if (b.action === 'devcode') { if (a.phone !== OWNER) return res.json({ err: 'admin' }); const code = String(crypto.randomInt(100000, 1000000)); await redis([['SET', 'dc:' + code, OWNER, 'EX', 600]]); return res.json({ code }); }
    if (b.action === 'reports') { const [l] = await redis([['LRANGE', 'agrep', 0, 99]]); return res.json({ reports: (l || []).map(x => { try { return JSON.parse(x) } catch (e) { return null } }).filter(Boolean) }); }
    if (b.action === 'repclear') { await redis([['DEL', 'agrep']]); return res.json({ ok: true }); }
    if (b.action === 'list') {
      const [ids] = await redis([['SMEMBERS', 'uidx']]);
      const vals = ids.length ? (await redis([['MGET', ...ids.map(i => 'u:' + i)]]))[0] : [];
      const fix = [];
      const users = ids.map((p, i) => { let u = {}; try { u = (vals[i] && JSON.parse(vals[i])) || {}; } catch (e) {} if (p !== OWNER && u.alias !== OWNER) { expire(u); if (u._dirty) { delete u._dirty; fix.push([p, u]); } } return { proUntil: u.proUntil || 0, expiredAt: u.expiredAt || 0, lastPlan: u.lastPlan || '', phone: p, pseudo: u.pseudo, contact: u.contact || '', status: p === OWNER || u.alias === OWNER ? 'admin' : u.status, at: u.at, apAt: u.apAt, plan: u.plan || 'free', proAt: u.proAt, ag: u.onb ? u.onb.ag : null, other: u.onb ? u.onb.other : '', time: u.time || 0, last: u.last, days: (u.days || []).length, dl: u.days || [], vids: u.vids || (u.used || []).length, vAt: u.vAt || u.used || [], ev: u.ev || {}, test: !!u.test, daily: u.daily || 0 }; }).sort((x, y) => (y.at || 0) - (x.at || 0));
      for (const [p, u] of fix) await setUser(p, u);
      return res.json({ users });
    }
    const phone = /^dev-[\w-]+$/.test(String(b.phone || '')) ? String(b.phone) : norm(b.phone);
    if (!phone || phone === OWNER) return res.json({ err: 'numéro' });
    if (b.action === 'set') { const u = await getUser(phone); if (u) { u.status = b.status === 'approved' ? 'approved' : 'pending'; u.blocked = u.status === 'pending'; if (u.status === 'approved' && !u.apAt) u.apAt = Date.now(); await setUser(phone, u); } return res.json({ ok: true }); }
    if (b.action === 'plan') { const u = await getUser(phone); if (u) { u.plan = ['pro', 'unl'].includes(b.plan) ? b.plan : 'free'; if (u.plan !== 'free' && !u.proAt) u.proAt = Date.now(); if (u.plan === 'pro') { u.proUntil = Date.now() + MONTH; delete u.expiredAt; } else if (!u.daily) delete u.proUntil; if (u.plan !== 'pro') delete u.daily; await setUser(phone, u); } return res.json({ ok: true }); }
    // « c'est moi » : relie le compte d'un membre (un autre appareil du propriétaire) au compte admin
    if (b.action === 'adopt') {
      const u = await getUser(phone); if (!u || phone === OWNER) return res.json({ err: 'compte introuvable' });
      const o = await getUser(OWNER); o.devs = [...new Set([...(o.devs || []), u.dev, ...(u.devs || [])].filter(Boolean))].slice(-8);
      u.alias = OWNER; await setUser(OWNER, o); await setUser(phone, u); return res.json({ ok: true });
    }
    if (b.action === 'daily') { const u = await getUser(phone); if (u) { const n = Math.max(0, Math.min(500, Math.round(+b.daily || 0))); if (n) { u.daily = n; if (u.plan !== 'unl') u.plan = 'pro'; if (!u.proAt) u.proAt = Date.now(); u.proUntil = Date.now() + MONTH; delete u.expiredAt; } else { delete u.daily; } await setUser(phone, u); } return res.json({ ok: true }); }
    if (b.action === 'mkcode') { const u = await getUser(phone); if (!u) return res.json({ err: 'compte introuvable' }); const code = String(crypto.randomInt(100000, 1000000)); await redis([['SET', 'lk:' + code, phone, 'EX', 86400]]); return res.json({ code }); }
    if (b.action === 'resetday') { const u = await getUser(phone); if (u) { const t = DAY(Date.now()); u.vAt = (u.vAt || []).filter(x => DAY(x) !== t); u.used = (u.used || []).filter(x => DAY(x) !== t); await setUser(phone, u); } return res.json({ ok: true }); }
    if (b.action === 'renew') { const u = await getUser(phone); if (u && paid(u)) { u.proUntil = Math.max(Date.now(), u.proUntil || 0) + MONTH; await setUser(phone, u); } return res.json({ ok: true }); }
    if (b.action === 'test') { const u = await getUser(phone); if (u) { u.test = !!b.test; await setUser(phone, u); } return res.json({ ok: true }); }
    if (b.action === 'del') { await redis([['DEL', 'u:' + phone], ['SREM', 'uidx', phone]]); return res.json({ ok: true }); }
    res.json({ err: 'action' });
  } catch (e) { res.status(500).json({ err: 'serveur' }); }
};
module.exports.verify = verify; module.exports.allowed = allowed; module.exports.redis = redis; module.exports.OWNER = OWNER; module.exports.getUser = getUser;
