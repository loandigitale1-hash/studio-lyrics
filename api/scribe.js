// Proxy vers ElevenLabs Scribe : la clé reste côté serveur (variable ELEVENLABS_API_KEY sur Vercel).
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ detail: 'POST uniquement' });
  const codes = (process.env.ACCESS_CODES || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  if (codes.length && !codes.includes(String(req.headers['x-code'] || '').trim().toLowerCase())) return res.status(401).json({ detail: { message: 'Accès non autorisé' } });
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) return res.status(500).json({ detail: { message: 'Clé serveur non configurée' } });
  try {
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 4_000_000) return res.status(413).json({ detail: 'Passage trop long' }); chunks.push(c); }
    const r = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: { 'xi-api-key': key, 'content-type': req.headers['content-type'] },
      body: Buffer.concat(chunks),
    });
    res.status(r.status).setHeader('content-type', 'application/json').send(await r.text());
  } catch (e) {
    res.status(502).json({ detail: { message: 'Service paroles indisponible' } });
  }
};
