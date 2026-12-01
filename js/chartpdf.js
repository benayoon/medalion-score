// The chord chart as a PDF, for sharing: the same chart as on screen (the key and part shown, the player's own
// layout, section names, repeats, endings, "%"), drawn on A4 pages. Each page is drawn on a canvas with the
// chart's own font and put into the PDF as a picture (200 dpi): the same on every device that opens it.
import { ChartEngine, chartOf } from './chart.js';
import { pdfLib } from './importer.js';
import { t } from './i18n.js';

const W = 1654, H = 2339, MX = 96, TOP = 300, BOTTOM = 110, ROW = 196, GAP = 34;   // A4 at 200 dpi
const FONT = '"Chart Jazz", "Marker Felt", -apple-system, sans-serif';
const BRACE = 'M12 2C5 3 7 20 6 34S3 46 1 50c2 4 4 6 5 16s-1 31 6 32';             // (14 × 100, as in the chart)

export async function chartPdf(v) {
  const e = new ChartEngine(v);
  e.chart = await chartOf(v.score);
  if (!e.chart || !e.chart.nChords) throw new Error(t('אין אקורדים בשיר'));
  const model = e.model();
  try { await document.fonts.load(`80px ${FONT}`); await document.fonts.ready; } catch { /* (drawn with the next font) */ }
  const perPage = Math.max(1, Math.floor((H - TOP - BOTTOM + GAP) / (ROW + GAP)));
  const pages = []; for (let i = 0; i < model.rows.length; i += perPage) pages.push(model.rows.slice(i, i + perPage));
  const { PDFDocument } = await pdfLib();
  const doc = await PDFDocument.create();
  const s = v.score;
  doc.setTitle(s.title || ''); if (s.composer) doc.setAuthor(s.composer);
  for (let p = 0; p < pages.length; p++) {
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    drawPage(cv.getContext('2d'), model, pages[p], { title: s.title, composer: s.composer, style: (s.tags || [])[0], page: p, pages: pages.length });
    const png = await new Promise(res => cv.toBlob(async b => res(new Uint8Array(await b.arrayBuffer())), 'image/png'));
    const img = await doc.embedPng(png);
    const pg = doc.addPage([595.28, 841.89]);
    pg.drawImage(img, { x: 0, y: 0, width: 595.28, height: 841.89 });
  }
  return doc.save();
}

function drawPage(c, model, rows, head) {
  c.fillStyle = '#fff'; c.fillRect(0, 0, W, H);
  c.fillStyle = '#111'; c.strokeStyle = '#111'; c.lineCap = 'round'; c.lineJoin = 'round';
  // as on a lead sheet: the title in the middle, the style on the left, the composer on the right
  c.textBaseline = 'alphabetic'; c.textAlign = 'center';
  c.font = `76px ${FONT}`; fit(c, head.title || '', W / 2, 150, W - 2 * MX);
  c.font = `34px ${FONT}`;
  c.textAlign = 'left'; c.fillText([head.style ? `(${head.style})` : '', model.key ? t('טון: {key}', { key: model.key }) : ''].filter(Boolean).join('   '), MX, 222);
  c.textAlign = 'right'; c.fillText(head.composer || '', W - MX, 222);
  if (head.pages > 1) { c.textAlign = 'center'; c.font = `26px ${FONT}`; c.fillText(`${head.page + 1} / ${head.pages}`, W / 2, H - 56); }
  rows.forEach((row, r) => {
    const y = TOP + r * (ROW + GAP);
    const cols = Math.max(model.per, row.length); const cw = (W - 2 * MX) / cols;
    row.forEach((b, k) => drawBar(c, b, MX + k * cw, y, cw));
  });
}

// text no wider than max (smaller when it is)
function fit(c, text, x, y, max) {
  const w = c.measureText(text).width;
  if (w <= max) { c.fillText(text, x, y); return; }
  c.save(); const k = max / w; const al = c.textAlign; c.translate(x, y); c.scale(k, k); c.textAlign = al; c.fillText(text, 0, 0); c.restore();
}

function line(c, x, y, h, w) { c.lineWidth = w; c.beginPath(); c.moveTo(x, y); c.lineTo(x, y + h); c.stroke(); }
function barline(c, kind, x, y, h, end) {
  if (kind === 'dbl') { line(c, x - 5, y, h, 3); line(c, x + 5, y, h, 3); return; }
  if (kind === 'fin') { line(c, x - 12, y, h, 3); line(c, x, y, h, 9); return; }
  const brace = (flip) => { c.save(); c.translate(x, y); c.scale((flip ? -1 : 1) * 1.6, h / 100); c.lineWidth = 2.6; c.stroke(new Path2D(BRACE)); c.restore(); };
  const dots = dx => { for (const dy of [0.38, 0.62]) { c.beginPath(); c.arc(x + dx, y + h * dy, 6, 0, 7); c.fill(); } };
  // (the curly bracket points away from the bars it repeats, its two dots are on their side)
  if (kind === 'ropen' || kind === 'rboth') { c.save(); c.translate(4, 0); brace(false); c.restore(); dots(38); }
  if (kind === 'rclose' || kind === 'rboth') { c.save(); c.translate(-4, 0); brace(true); c.restore(); dots(-38); }
  if (kind === 'bar') line(c, x, y, h, end ? 3.5 : 3);
}

function drawBar(c, b, x, y, cw) {
  const h = ROW * 0.62; const by = y + ROW * 0.3;                     // the bar lines; the marks sit above them
  barline(c, b.left, x, by, h, false);
  if (b.right) barline(c, b.right, x + cw, by, h, true);
  c.textBaseline = 'alphabetic';
  if (b.rehearsal) {
    c.font = `32px ${FONT}`; c.textAlign = 'left';
    const w = c.measureText(b.rehearsal).width + 22;
    c.lineWidth = 3; c.beginPath(); c.roundRect(x + 2, y, w, 44, 9); c.fillStyle = '#fff'; c.fill(); c.stroke(); c.fillStyle = '#111';
    c.fillText(b.rehearsal, x + 13, y + 33);
  }
  if (b.ending) { c.font = `30px ${FONT}`; c.textAlign = 'left'; c.fillText('(' + b.ending.replace(/\.$/, '') + '.', x + (b.rehearsal ? 110 : 16), y + 34); }
  const marks = [b.segno ? 'Segno' : '', b.coda ? 'Coda' : '', ...(b.words || []), b.times ? `${b.times}x` : ''].filter(Boolean).join(' · ');
  if (marks) { c.font = `26px ${FONT}`; c.textAlign = 'right'; fit(c, marks, x + cw - 14, y + 32, cw * 0.7); }
  let left = x + 26 + (b.left === 'ropen' || b.left === 'rboth' ? 36 : 0);
  if (b.time) { c.font = `44px ${FONT}`; c.textAlign = 'center'; c.fillText(String(b.time.beats), x + 40, by + h * 0.46); c.fillText(String(b.time.beatType), x + 40, by + h * 0.92); left = x + 76; }
  if (b.simile) { c.font = `${Math.round(h * 0.62)}px ${FONT}`; c.textAlign = 'center'; c.fillText('%', x + cw / 2, by + h * 0.72); return; }
  if (!b.chords.length) return;
  const quarters = b.beats * 4 / b.beatType; const room = x + cw - 14 - left;
  const fs = Math.min(h * 0.82, cw * 0.36);
  b.chords.forEach((ch, k) => {
    const cx = left + (ch.at / quarters) * room;
    const nx = k < b.chords.length - 1 ? left + (b.chords[k + 1].at / quarters) * room - 12 : x + cw - 14;
    chord(c, ch, cx, by + h * 0.74, fs, Math.max(30, nx - cx));
  });
}

// a chord as a lead sheet writes it: the root big, its flat or sharp raised, minor / diminished small and low,
// the rest (7, Δ7, b9…) small and high, the bass after a slash
function chord(c, ch, x, base, fs, max) {
  c.textAlign = 'left';
  if (ch.nc) { c.font = `${fs * 0.6}px ${FONT}`; fit(c, 'N.C.', x, base, max); return; }
  const ac = s => s.replace('♭', 'b').replace('♯', '#');
  const parts = [];   // [text, size (of fs), raise (of fs), triangle]
  parts.push([ch.root[0], 1, 0]);
  if (ch.root.length > 1) parts.push([ac(ch.root.slice(1)), 0.55, 0.42]);
  const lo = ch.lo ? [[ch.lo === '-' ? '–' : ch.lo, 0.6, ch.lo === '-' ? 0.12 : 0]] : [];
  const hi = []; String(ch.hi || '').split('Δ').forEach((seg, i) => { if (i) hi.push(['', 0.5, 0.42, true]); if (seg) hi.push([seg, 0.5, 0.42]); });
  const tail = ch.bass ? [['/' + ac(ch.bass), 0.6, -0.16]] : [];
  const width = list => list.reduce((a, [tx, sz, , tri]) => { c.font = `${fs * sz}px ${FONT}`; return a + (tri ? fs * sz * 0.86 : c.measureText(tx).width) + 1; }, 0);
  // (minor / diminished under the high part, as the chart stacks them)
  const stack = Math.max(width(lo), width(hi));
  const total = width(parts) + stack + width(tail);
  const k = total > max ? max / total : 1;
  c.save(); c.translate(x, base); c.scale(k, k);
  let px = 0;
  const put = (list, x0) => { let q = x0; for (const [tx, sz, up, tri] of list) {
    c.font = `${fs * sz}px ${FONT}`;
    if (tri) { const w = fs * sz * 0.8, y0 = -fs * up; c.lineWidth = Math.max(2, fs * 0.045); c.beginPath(); c.moveTo(q + w / 2, y0 - w * 0.9); c.lineTo(q + w, y0); c.lineTo(q, y0); c.closePath(); c.stroke(); q += fs * sz * 0.86 + 1; continue; }
    c.fillText(tx, q, -fs * up); q += c.measureText(tx).width + 1;
  } return q; };
  px = put(parts, 0);
  put(lo, px); put(hi, px);
  put(tail, px + stack);
  c.restore();
}
