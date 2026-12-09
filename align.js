// Calage automatique des paroles : whisper-tiny (attention croisée) + DTW, tout dans le navigateur.
import * as ort from './ort.wasm.min.mjs';
ort.env.wasm.wasmPaths = new URL('./', import.meta.url).href;
ort.env.wasm.numThreads = 1;

const M = './';
const parts = (p, n) => Array.from({ length: n }, (_, i) => p + String(i).padStart(2, '0') + '.txt');
let enc, dec, meta, vocab, ranks;
const OFFSET = 0.2, WIN = 20; // l'attention de whisper arrive en retard d'environ 0,2 s

async function load(progress) {
  if (dec) return;
  progress('Chargement du modèle (1re fois : ~40 Mo)…');
  const get = async (f, type) => { const r = await fetch(M + f); if (!r.ok) throw new Error(f + ' introuvable'); return r[type](); };
  [meta, vocab] = await Promise.all([get('meta.json', 'json'), get('vocab.json', 'json')]);
  const merges = (await get('merges.txt', 'text')).split('\n').filter(l => l && !l.startsWith('#version'));
  ranks = new Map(merges.map((m, i) => [m, i]));
  // modèles stockés en gzip + base64 (.txt) : on les décode ici
  const model = async f => {
    const txt = Array.isArray(f) ? (await Promise.all(f.map(x => get(x, 'text')))).join('') : await get(f, 'text');
    const b = atob(txt.replace(/\s+/g, '')), u = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    return new Uint8Array(await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  };
  ort.env.wasm.wasmBinary = await model(parts('wp', 2));
  const opt = { executionProviders: ['wasm'] };
  enc = await ort.InferenceSession.create(await model(parts('ep', 3)), opt);
  dec = await ort.InferenceSession.create(await model(parts('dp', 8)), opt);
}

// ---------- tokeniseur BPE (octets) ----------
const B2U = (() => {
  const bs = []; for (let i = 33; i <= 126; i++) bs.push(i); for (let i = 161; i <= 172; i++) bs.push(i); for (let i = 174; i <= 255; i++) bs.push(i);
  const cs = bs.slice(); let n = 0; for (let b = 0; b < 256; b++) if (!bs.includes(b)) { bs.push(b); cs.push(256 + n++); }
  const m = {}; bs.forEach((b, i) => m[b] = String.fromCharCode(cs[i])); return m;
})();
const PRE = /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu;
function bpe(piece) {
  let w = [...piece];
  while (w.length > 1) {
    let best = -1, br = Infinity;
    for (let i = 0; i < w.length - 1; i++) { const r = ranks.get(w[i] + ' ' + w[i + 1]); if (r !== undefined && r < br) { br = r; best = i; } }
    if (best < 0) break;
    w.splice(best, 2, w[best] + w[best + 1]);
  }
  return w;
}
export function tokenize(text) {
  const ids = [];
  for (const p of text.match(PRE) || []) {
    const u = [...new TextEncoder().encode(p)].map(b => B2U[b]).join('');
    for (const t of bpe(u)) { const id = vocab[t]; if (id !== undefined) ids.push(id); }
  }
  return ids;
}

// ---------- log-mel 80 bandes comme whisper ----------
function logMel(x) {
  const N = 400, H = 160, T = 3000, F = 201, L = 480000;
  const a = new Float32Array(L); a.set(x.subarray(0, L));
  const pad = N / 2, P = new Float32Array(L + N);
  for (let i = 0; i < L + N; i++) { let j = i - pad; if (j < 0) j = -j; if (j >= L) j = 2 * L - 2 - j; P[i] = a[j]; }
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const cos = new Float32Array(F * N), sin = new Float32Array(F * N);
  for (let k = 0; k < F; k++) for (let n = 0; n < N; n++) { const ph = 2 * Math.PI * k * n / N; cos[k * N + n] = Math.cos(ph); sin[k * N + n] = Math.sin(ph); }
  const out = new Float32Array(80 * T), fr = new Float32Array(N), pw = new Float32Array(F);
  let mx = -Infinity;
  for (let t = 0; t < T; t++) {
    const o = t * H; for (let n = 0; n < N; n++) fr[n] = P[o + n] * win[n];
    for (let k = 0; k < F; k++) { let re = 0, im = 0; const c = k * N; for (let n = 0; n < N; n++) { re += fr[n] * cos[c + n]; im -= fr[n] * sin[c + n]; } pw[k] = re * re + im * im; }
    for (let m = 0; m < 80; m++) { const f = meta.mel[m]; let s = 0; for (let k = 0; k < F; k++) s += f[k] * pw[k]; const v = Math.log10(Math.max(s, 1e-10)); out[m * T + t] = v; if (v > mx) mx = v; }
  }
  for (let i = 0; i < out.length; i++) out[i] = (Math.max(out[i], mx - 8) + 4) / 4;
  return out;
}

// ---------- alignement d'une fenêtre (≤ 30 s) ----------
async function encode(pcm) {
  const feat = new ort.Tensor('float32', logMel(pcm), [1, 80, 3000]);
  return (await enc.run({ input_features: feat }))[enc.outputNames[0]];
}
const prefix = lang => [meta.ids['<|startoftranscript|>'], meta.ids['<|' + lang + '|>'], meta.ids['<|transcribe|>'], meta.ids['<|notimestamps|>']];
async function alignWindow(pcm, words, lang) {
  const h = await encode(pcm), pre = prefix(lang);
  const ids = [], wi = [];
  words.forEach((w, i) => { let t = tokenize(' ' + w); if (!t.length) t = tokenize(' .'); t.forEach(x => { ids.push(x); wi.push(i); }); });
  const all = [...pre, ...ids, meta.ids['<|endoftext|>']];
  if (all.length > 448) throw new Error('trop de paroles pour 30 s');
  const r = await dec.run({ input_ids: new ort.Tensor('int64', BigInt64Array.from(all.map(BigInt)), [1, all.length]), encoder_hidden_states: h });
  const Lt = all.length, nf = Math.min(1500, Math.floor(pcm.length / 16000 * 50) + 1), n = ids.length;
  const Msum = new Float32Array(n * nf);
  let heads = 0;
  for (const name of dec.outputNames.filter(n => n !== 'logits')) {
    const d = r[name].data; // [6, Lt, 1500]
    for (let hh = 0; hh < 6; hh++, heads++) {
      const base = hh * Lt * 1500;
      for (let f = 0; f < nf; f++) {
        let s = 0, s2 = 0; for (let t = 0; t < Lt; t++) { const v = d[base + t * 1500 + f]; s += v; s2 += v * v; }
        const mean = s / Lt, sd = Math.sqrt(Math.max(s2 / Lt - mean * mean, 0)) + 1e-8;
        for (let t = 0; t < n; t++) Msum[t * nf + f] += (d[base + (t + pre.length) * 1500 + f] - mean) / sd;
      }
    }
  }
  // DTW sur -M
  const W = nf + 1, cost = new Float64Array((n + 1) * W).fill(Infinity), tr = new Uint8Array((n + 1) * W);
  cost[0] = 0;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= nf; j++) {
    const c0 = cost[(i - 1) * W + j - 1], c1 = cost[(i - 1) * W + j], c2 = cost[i * W + j - 1], c = -Msum[(i - 1) * nf + j - 1] / heads;
    if (c0 <= c1 && c0 <= c2) { cost[i * W + j] = c0 + c; tr[i * W + j] = 0; }
    else if (c1 <= c2) { cost[i * W + j] = c1 + c; tr[i * W + j] = 1; }
    else { cost[i * W + j] = c2 + c; tr[i * W + j] = 2; }
  }
  const start = new Int32Array(n).fill(-1);
  for (let i = n, j = nf; i > 0 && j > 0;) { start[i - 1] = j - 1; const k = tr[i * W + j]; if (k === 0) { i--; j--; } else if (k === 1) i--; else j--; }
  const res = [], cnt = [];
  for (let k = 0; k < n; k++) { if (res[wi[k]] === undefined) res[wi[k]] = start[k] * 0.02; cnt[wi[k]] = (cnt[wi[k]] || 0) + 1; }
  return fixRuns(res, cnt, nf * 0.02);
}

// Des mots collés au même instant = l'attention a décroché : on les répartit entre les voisins fiables.
function fixRuns(t, w, end) {
  const n = t.length, bad = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    let j = i; while (j + 1 < n && t[j + 1] - t[j] < 0.07) j++;
    if (j - i >= 2) for (let k = i; k <= j; k++) bad[k] = true;
    i = j;
  }
  for (let i = 0; i < n; i++) {
    if (!bad[i]) continue;
    let j = i; while (j + 1 < n && bad[j + 1]) j++;
    const a = i > 0 ? t[i - 1] : t[i], b = j + 1 < n ? t[j + 1] : Math.min(end, t[j] + (j - i + 1) * 0.3);
    const tot = w.slice(i > 0 ? i - 1 : i, j + 1).reduce((s, x) => s + x, 0);
    let acc = i > 0 ? w[i - 1] : 0;
    for (let k = i; k <= j; k++) { t[k] = (i > 0 ? a + (b - a) * acc / tot : a + (b - a) * (k - i) / (j - i + 1)); acc += w[k]; }
    i = j;
  }
  return t;
}

// pcm : Float32Array mono 16 kHz du passage ; words : liste de mots. Renvoie les débuts (s).
export async function alignLyrics(pcm, words, lang = 'fr', progress = () => {}) {
  await load(progress);
  const total = pcm.length / 16000, starts = [];
  let w0 = 0, t0 = 0;
  while (w0 < words.length) {
    const rest = total - t0;
    if (rest <= WIN) {
      progress('Écoute du son…');
      const r = await alignWindow(pcm.subarray(Math.round(t0 * 16000)), words.slice(w0), lang);
      r.forEach(v => starts.push(t0 + v)); break;
    }
    // fenêtre de 30 s : on y met la part de mots attendue, on garde ceux qui commencent avant 20 s
    const share = Math.min(words.length - w0, Math.round((words.length - w0) * WIN / rest));
    progress('Écoute du son… ' + Math.round(t0 / total * 100) + ' %');
    const r = await alignWindow(pcm.subarray(Math.round(t0 * 16000), Math.round((t0 + WIN) * 16000)), words.slice(w0, w0 + share), lang);
    let k = 0; while (k < r.length && r[k] < WIN - 8) k++;
    if (k === 0) k = 1;
    for (let i = 0; i < k; i++) starts.push(t0 + r[i]);
    w0 += k; t0 += r[k - 1] + 0.05;
  }
  const out = starts.map(s => Math.max(0, s - OFFSET));
  for (let i = 1; i < out.length; i++) if (out[i] <= out[i - 1]) out[i] = out[i - 1] + 0.04;
  return out;
}

// ---------- transcription automatique (recherche gloutonne) ----------
let inv;
function detok(ids) {
  if (!inv) { inv = {}; for (const k in vocab) inv[vocab[k]] = k; }
  const U2B = {}; for (const b in B2U) U2B[B2U[b]] = +b;
  const bytes = []; for (const id of ids) for (const ch of inv[id] || '') if (U2B[ch] !== undefined) bytes.push(U2B[ch]);
  return new TextDecoder().decode(new Uint8Array(bytes));
}
// pcm : Float32Array mono 16 kHz. Renvoie le texte entendu.
export async function transcribe(pcm, lang = 'fr', progress = () => {}) {
  await load(progress);
  const eot = meta.ids['<|endoftext|>'], parts = [], CH = 480000, total = Math.ceil(pcm.length / CH);
  for (let c = 0; c * CH < pcm.length; c++) {
    const chunk = pcm.subarray(c * CH, (c + 1) * CH);
    if (chunk.length < 8000) break;
    const h = await encode(chunk), pre = prefix(lang), ids = [...pre];
    for (let k = 0; k < 220; k++) {
      progress('Écoute des paroles… ' + Math.round(((c + Math.min(k / 120, 0.95)) / total) * 100) + ' %');
      const r = await dec.run({ input_ids: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]), encoder_hidden_states: h }, ['logits']);
      const L = r.logits.dims[1], V = r.logits.dims[2], d = r.logits.data, o = (L - 1) * V;
      let best = -1, bv = -Infinity;
      if (!window.__sup) { window.__sup = new Set(meta.suppress || []); }
      for (let v = 0; v < V; v++) {
        if (v > eot || window.__sup.has(v)) continue;            // pas de jetons spéciaux ni « *musique* »
        if (k === 0 && (v === eot || v === 220)) continue;        // ne pas finir tout de suite
        if (d[o + v] > bv) { bv = d[o + v]; best = v; }
      }
      if (best === eot) break;
      ids.push(best);
      // coupe les boucles (le modèle répète parfois la même chose)
      const t = ids.slice(pre.length), n = t.length;
      let loop = false;
      for (const g of [2, 3, 4, 6, 8]) if (n >= g * 4) { let same = true; for (let i = 0; i < g * 3 && same; i++) same = t[n - 1 - i] === t[n - 1 - i - g]; if (same) { ids.splice(ids.length - g * 3, g * 3); loop = true; break; } }
      if (loop) break;
    }
    parts.push(detok(ids.slice(pre.length)).trim());
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}
