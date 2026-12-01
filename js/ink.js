// Handwritten chord symbols → text, on the device, no network. Only what a chord symbol is made of:
// A–G, b, #, - (minor), m, o (dim), ø, Δ (maj7), +, the numbers, /, sus. Each character is matched as a cloud
// of points ($P, Vatavu, Anthony & Wobbrock 2012: any stroke order, direction or number of strokes) against
// drawn templates and the player's own handwriting (kept when a chord is accepted), and the strokes are
// split into characters in every way the grammar of a chord allows: best guesses first.
// Pure: no DOM. strokes: [[{x, y}, …], …] in screen pixels (y down).

const N = 32;

// ---------------------------------------------------------------- templates (a box of 100 × 100, y down)
const arc = (cx, cy, rx, ry, a0, a1, n = 14) => Array.from({ length: n + 1 }, (_, i) => { const a = (a0 + (a1 - a0) * i / n) * Math.PI / 180; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; });
const TEMPLATES = {
  A: [[[[10, 100], [50, 0], [90, 100]], [[28, 62], [72, 62]]], [[[10, 100], [50, 0], [90, 100], [70, 60], [28, 62]]]],
  B: [[[[20, 0], [20, 100]], [[20, 0], [60, 2], [76, 14], [74, 38], [58, 50], [20, 50]], [[20, 50], [66, 52], [84, 66], [82, 90], [62, 100], [20, 100]]],
    [[[20, 100], [20, 0], [60, 2], [76, 14], [72, 38], [55, 50], [25, 50], [65, 52], [84, 66], [80, 90], [60, 100], [20, 100]]]],
  C: [[arc(55, 50, 42, 50, -40, -320)], [arc(55, 50, 42, 50, -60, -300)]],
  D: [[[[20, 0], [20, 100]], [[20, 0], [55, 3], [80, 25], [88, 50], [80, 75], [55, 97], [20, 100]]],
    [[[20, 100], [20, 0], [55, 3], [80, 25], [88, 50], [80, 75], [55, 97], [20, 100]]]],
  E: [[[[80, 0], [20, 0], [20, 100], [80, 100]], [[20, 50], [68, 50]]], [[[20, 0], [20, 100]], [[20, 0], [80, 0]], [[20, 50], [68, 50]], [[20, 100], [80, 100]]],
    [[[82, 10], [55, 0], [28, 8], [25, 30], [52, 48], [22, 62], [18, 88], [45, 100], [82, 92]]]],
  F: [[[[80, 0], [20, 0], [20, 100]], [[20, 50], [65, 50]]], [[[20, 0], [20, 100]], [[20, 0], [80, 0]], [[20, 50], [65, 50]]]],
  G: [[[...arc(55, 50, 42, 50, -40, -320), [92, 55], [60, 55]]], [arc(55, 50, 42, 50, -40, -320), [[92, 55], [60, 55], [92, 55], [92, 98]]]],
  b: [[[[25, 0], [25, 100], [50, 100], [70, 85], [70, 65], [52, 52], [25, 60]]], [[[25, 0], [25, 100]], [[25, 62], [52, 52], [70, 66], [68, 88], [48, 100], [25, 100]]]],
  '#': [[[[38, 0], [32, 100]], [[70, 0], [64, 100]], [[5, 35], [95, 30]], [[5, 70], [95, 65]]]],
  '-': [[[[0, 50], [100, 50]]]],
  m: [[[[0, 100], [0, 30]], [[0, 45], [15, 28], [35, 30], [47, 50], [47, 100]], [[47, 50], [60, 28], [82, 30], [95, 50], [95, 100]]],
    [[[0, 100], [0, 30], [0, 45], [15, 28], [35, 30], [47, 50], [47, 100], [47, 50], [60, 28], [82, 30], [95, 50], [95, 100]]]],
  o: [[arc(50, 50, 45, 45, -90, 270)], [arc(50, 50, 45, 45, 0, 360)]],
  'ø': [[arc(50, 50, 40, 40, -90, 270), [[0, 100], [100, 0]]], [arc(50, 50, 40, 40, -90, 270), [[100, 0], [0, 100]]]],
  'Δ': [[[[50, 0], [100, 95], [0, 95], [50, 0]]], [[[50, 0], [0, 95], [100, 95], [50, 0]]], [[[50, 0], [0, 95]], [[50, 0], [100, 95]], [[0, 95], [100, 95]]]],
  '+': [[[[50, 0], [50, 100]], [[0, 50], [100, 50]]]],
  1: [[[[50, 0], [50, 100]]], [[[28, 22], [50, 0], [50, 100]]]],
  2: [[[[10, 25], [25, 5], [55, 0], [80, 15], [80, 40], [10, 100], [90, 100]]]],
  3: [[[[10, 10], [50, 0], [80, 15], [75, 40], [45, 50], [78, 60], [85, 85], [55, 100], [10, 90]]]],
  4: [[[[60, 0], [5, 70], [95, 70]], [[70, 30], [70, 100]]], [[[20, 0], [10, 60], [90, 60]], [[70, 20], [70, 100]]], [[[60, 0], [5, 70], [95, 70], [70, 70], [70, 30], [70, 100]]]],
  5: [[[[80, 0], [25, 0], [20, 45], [55, 40], [80, 60], [75, 90], [45, 100], [15, 90]]], [[[25, 0], [20, 45], [55, 40], [80, 60], [75, 90], [45, 100], [15, 90]], [[25, 0], [80, 0]]]],
  6: [[[[75, 5], [45, 0], [20, 30], [15, 70], [30, 95], [60, 100], [80, 80], [75, 55], [50, 45], [20, 60]]]],
  7: [[[[10, 0], [90, 0], [40, 100]]], [[[10, 0], [90, 0], [40, 100]], [[35, 50], [80, 50]]]],
  9: [[[[80, 25], [60, 2], [30, 5], [18, 28], [35, 50], [65, 45], [80, 25], [80, 100]]], [[...arc(50, 28, 30, 27, 0, 360)], [[80, 28], [78, 100]]]],
  '/': [[[[100, 0], [0, 100]]]],
  s: [[[[80, 10], [50, 0], [20, 15], [30, 40], [70, 60], [80, 85], [50, 100], [15, 90]]]],
  u: [[[[10, 0], [10, 70], [30, 100], [70, 100], [90, 70], [90, 0], [90, 100]]], [[[10, 0], [10, 70], [30, 100], [70, 100], [90, 70], [90, 0]]]],
};

// ---------------------------------------------------------------- $P point clouds
function cloud(strokes) {
  // resample all strokes together to N points along their length, then scale (keeping the shape) and centre
  const pts = [];
  const len = strokes.reduce((a, s) => a + s.reduce((b, p, i) => b + (i ? Math.hypot(p.x - s[i - 1].x, p.y - s[i - 1].y) : 0), 0), 0);
  const I = len / (N - 1) || 1;
  let D = 0;
  for (const s0 of strokes) {
    const s = s0.map(p => ({ x: p.x, y: p.y }));
    if (!s.length) continue;
    if (!pts.length) pts.push({ ...s[0] });
    for (let i = 1; i < s.length; i++) {
      const d = Math.hypot(s[i].x - s[i - 1].x, s[i].y - s[i - 1].y);
      if (D + d >= I && d > 0) {
        const q = { x: s[i - 1].x + ((I - D) / d) * (s[i].x - s[i - 1].x), y: s[i - 1].y + ((I - D) / d) * (s[i].y - s[i - 1].y) };
        pts.push(q); s.splice(i, 0, q); D = 0;
      } else D += d;
    }
  }
  while (pts.length < N) { const l = strokes.at(-1).at(-1); pts.push({ x: l.x, y: l.y }); }
  pts.length = N;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  const sc = Math.max(x1 - x0, y1 - y0) || 1;
  const out = pts.map(p => ({ x: (p.x - x0) / sc, y: (p.y - y0) / sc }));
  const cx = out.reduce((a, p) => a + p.x, 0) / N, cy = out.reduce((a, p) => a + p.y, 0) / N;
  return out.map(p => ({ x: p.x - cx, y: p.y - cy }));
}
function cloudDist(a, b, start) {
  const used = new Array(N).fill(false); let sum = 0; let i = start;
  do {
    let best = Infinity, bi = -1;
    for (let j = 0; j < N; j++) if (!used[j]) { const d = (a[i].x - b[j].x) ** 2 + (a[i].y - b[j].y) ** 2; if (d < best) { best = d; bi = j; } }
    used[bi] = true;
    sum += (1 - ((i - start + N) % N) / N) * Math.sqrt(best);
    i = (i + 1) % N;
  } while (i !== start);
  return sum;
}
function match(a, b) {
  const step = Math.floor(Math.sqrt(N)); let min = Infinity;
  for (let i = 0; i < N; i += step) min = Math.min(min, cloudDist(a, b, i), cloudDist(b, a, i));
  return min;
}

const toStrokes = t => t.map(s => s.map(([x, y]) => ({ x, y })));
let BASE = null;
function base() {
  if (!BASE) BASE = Object.entries(TEMPLATES).flatMap(([ch, vs]) => vs.map(v => ({ ch, c: cloud(toStrokes(v)), aspect: aspectOf(toStrokes(v)) })));
  return BASE;
}
function aspectOf(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes) for (const p of s) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  return Math.log((x1 - x0 + 1) / (y1 - y0 + 1));
}

// the player's own handwriting: { ch: [strokes in a 100 box, …] } (kept by the caller)
let own = [];
export function setOwnSamples(samples) {
  own = [];
  for (const [ch, list] of Object.entries(samples || {})) for (const st of list) {
    const s = toStrokes(st); own.push({ ch, c: cloud(s), aspect: aspectOf(s), own: true });
  }
}
// one character's strokes as a sample to keep (normalized to a 100 box, rounded: small to store)
export function sampleOf(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes) for (const p of s) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  const sc = Math.max(x1 - x0, y1 - y0) || 1;
  return strokes.map(s => s.filter((p, i) => i % 2 === 0 || i === s.length - 1).map(p => [Math.round((p.x - x0) / sc * 100), Math.round((p.y - y0) / sc * 100)]));
}

// the characters a group of strokes looks like: [{ ch, d }] best first
export function classify(strokes) {
  const c = cloud(strokes); const asp = aspectOf(strokes);
  const best = new Map();
  for (const t of [...base(), ...own]) {
    // the shape alone can't tell "-" from a long "/" or "1": how wide it is against how tall helps
    let d = match(c, t.c) + 0.35 * Math.min(2.5, Math.abs(asp - t.aspect));
    if (t.own) d *= 0.85;
    if (!best.has(t.ch) || best.get(t.ch) > d) best.set(t.ch, d);
  }
  return [...best].map(([ch, d]) => ({ ch, d })).sort((a, b) => a.d - b.d);
}

// ---------------------------------------------------------------- the grammar of a chord symbol
// state after each character, or null when no chord symbol goes on that way
const ROOT = new Set(['A', 'B', 'C', 'D', 'E', 'F', 'G']);
const NUMS = ['6', '7', '9', '11', '13', '69'];
const ALTS = ['5', '9', '11', '13'];
function step(st, ch) {
  const k = st.k;
  if (k === 'start') return ROOT.has(ch) ? { k: 'root' } : null;
  if (k === 'root' && (ch === 'b' || ch === '#')) return { k: 'acc' };
  if (k === 'root' || k === 'acc') {
    if ('-mo+ø'.includes(ch)) return { k: 'q', q: ch };
    if (ch === 'Δ') return { k: 'tri' };
  }
  if (k === 'q' && ch === 'Δ' && st.q !== 'Δ') return { k: 'tri' };
  if (['root', 'acc', 'q', 'tri'].includes(k) && /\d/.test(ch)) return NUMS.some(n => n.startsWith(ch)) ? { k: 'num', n: ch } : null;
  if (k === 'num' && /\d/.test(ch)) { const n = st.n + ch; return NUMS.some(x => x.startsWith(n)) ? { k: 'num', n } : null; }
  if (k === 'alt' && /\d/.test(ch)) { const n = st.n + ch; return ALTS.some(x => x.startsWith(n)) ? { k: 'alt', n } : null; }
  const done = (k === 'num' && NUMS.includes(st.n)) || (k === 'alt' && ALTS.includes(st.n)) || k === 'sus3' || k === 'sus4';
  const after = done || ['root', 'acc', 'q', 'tri'].includes(k);
  if (done && (ch === 'b' || ch === '#')) return { k: 'altsign' };
  if (k === 'altsign' && /\d/.test(ch)) return ALTS.some(x => x.startsWith(ch)) ? { k: 'alt', n: ch } : null;
  if (after && ch === 's' && k !== 'sus3' && k !== 'sus4') return { k: 'sus1' };
  if (k === 'sus1' && ch === 'u') return { k: 'sus2' };
  if (k === 'sus2' && ch === 's') return { k: 'sus3' };
  if (k === 'sus3' && (ch === '2' || ch === '4')) return { k: 'sus4' };
  if (after && ch === '/') return { k: 'slash' };
  if (k === 'slash') return ROOT.has(ch) ? { k: 'bass' } : null;
  if (k === 'bass' && (ch === 'b' || ch === '#')) return { k: 'bassacc' };
  return null;
}
const accepts = st => ['root', 'acc', 'q', 'tri', 'sus3', 'sus4', 'bass', 'bassacc'].includes(st.k)
  || (st.k === 'num' && NUMS.includes(st.n)) || (st.k === 'alt' && ALTS.includes(st.n));

// ---------------------------------------------------------------- strokes → chord symbols
const bbox = ss => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const s of ss) for (const p of s) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); } return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 }; };

// → [{ text, cost, chars: [{ ch, strokes }] }] best first ("Bb-7", "CΔ7", "F#ø7/E"…)
export function recognize(strokes, max = 4) {
  const ss = strokes.filter(s => s.length).map(s => (s.length === 1 ? [s[0], { x: s[0].x + 0.5, y: s[0].y + 0.5 }] : s));
  if (!ss.length) return [];
  ss.sort((a, b) => bbox([a]).x0 - bbox([b]).x0);
  const H = bbox(ss).h || 1;
  // which strokes may be one character: next to each other, overlapping (or almost) from left to right
  const groups = [];
  const memo = new Map(); const apart = new Map();
  for (let i = 0; i < ss.length; i++) {
    for (let j = i + 1; j <= Math.min(ss.length, i + 4); j++) {
      const g = ss.slice(i, j);
      let gap = 0;
      if (j - i > 1) {
        const prev = bbox(ss.slice(i, j - 1)); const last = bbox([ss[j - 1]]);
        if (last.x0 > prev.x1 + 0.15 * H) break;     // a gap: a new character
        // strokes side by side rather than over each other: less likely one character
        gap = Math.max(0, (last.x0 - prev.x1) / H + 0.08);
      }
      const key = i + ':' + j;
      apart.set(key, (apart.get(i + ':' + (j - 1)) || 0) + gap * 3);
      memo.set(key, classify(g).slice(0, 6));
      groups.push([i, j]);
    }
  }
  // beams through the strokes, in the grammar
  let beams = [{ at: 0, st: { k: 'start' }, cost: 0, chars: [] }];
  const done = [];
  for (let guard = 0; guard < 24 && beams.length; guard++) {
    const next = [];
    for (const b of beams) {
      if (b.at === ss.length) { if (accepts(b.st)) done.push(b); continue; }
      for (const [i, j] of groups) {
        if (i !== b.at) continue;
        for (const { ch, d } of memo.get(i + ':' + j)) {
          const st = step(b.st, ch);
          if (!st) continue;
          next.push({ at: j, st, cost: b.cost + d + 0.12 + apart.get(i + ':' + j), chars: [...b.chars, { ch, strokes: ss.slice(i, j) }] });
        }
      }
    }
    next.sort((a, b) => a.cost - b.cost);
    beams = next.slice(0, 160);
  }
  const seen = new Set(); const out = [];
  for (const b of done.sort((a, b) => a.cost - b.cost)) {
    const text = b.chars.map(c => c.ch).join('');
    if (seen.has(text)) continue;
    seen.add(text); out.push({ text, cost: b.cost, chars: b.chars });
    if (out.length >= max) break;
  }
  return out;
}

// split strokes written in one go into chords, at a wide gap ("C7   F" in one bar)
export function splitChords(strokes) {
  const ss = strokes.filter(s => s.length).slice().sort((a, b) => bbox([a]).x0 - bbox([b]).x0);
  if (!ss.length) return [];
  const H = bbox(ss).h || 1;
  const out = [[ss[0]]];
  for (let i = 1; i < ss.length; i++) {
    const cur = out.at(-1);
    if (bbox([ss[i]]).x0 > bbox(cur).x1 + 0.9 * H) out.push([ss[i]]); else cur.push(ss[i]);
  }
  return out;
}

export const _test = { TEMPLATES, step, accepts };
