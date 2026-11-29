// One PDF with every part in it (the score, then the trumpet's pages, then the sax's…): split into parts.
// The app reads the text at the top of each page (a part's first page names its instrument there) and
// suggests where each part starts; the player checks it page by page and fixes it. A scanned or
// photographed PDF has no text: there every part is marked by hand.
//
//   detectPages(buf) → [{ names: [instrument names at the top], guess: name | SCORE | '' (goes on) }]
//   splitPdf(buf, labels) → { score: Uint8Array | null, parts: [{ name, pdf }] }
import { pdfjs } from './pdfdoc.js';
import { pdfLib } from './importer.js';
import { instrumentOf } from './instruments.js';

export const SCORE = '\u0000score';

// the lines of text on a page, where they are (pdf.js gives words and pieces: put together by height)
async function lines(page) {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const rows = [];
  for (const it of tc.items) {
    const s = (it.str || '').trim();
    if (!s) continue;
    const y = it.transform[5]; const x = it.transform[4];
    let r = rows.find(r => Math.abs(r.y - y) < 3 && Math.abs(r.x2 - x) < 40);
    if (!r) { r = { y, x, x2: x, parts: [] }; rows.push(r); }
    r.parts.push({ x, s }); r.x = Math.min(r.x, x); r.x2 = Math.max(r.x2, x + (it.width || s.length * 5));
  }
  return rows.map(r => ({
    text: r.parts.sort((a, b) => a.x - b.x).map(p => p.s).join(' ').replace(/[\s\p{Z}\u200b-\u200f\ufeff]+/gu, ' ').trim(),
    top: r.y > vp.height * 0.8, margin: r.x < vp.width * 0.2,
  }));
}
// an instrument's name, as a part's header or a staff's label prints it (not the title, a tempo or a credit)
const isName = l => l.length <= 32 && !/[=♩]|\d{3}|©|arr\.|words|music|lyrics/i.test(l) && !['other', 'score'].includes(instrumentOf(l));

export async function detectPages(buf) {
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false }).promise;
  const out = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const ls = await lines(await doc.getPage(i)).catch(() => []);
      // the labels of a score's staves, at the left of the page: two or more instruments → the score
      const labels = [...new Set(ls.filter(l => l.margin && isName(l.text)).map(l => l.text))];
      // a part's name in the page's header: a part starts here
      const names = [...new Set(ls.filter(l => l.top && isName(l.text)).map(l => l.text))];
      const guess = labels.length > 1 ? SCORE : names.length === 1 ? names[0] : names.length > 1 ? SCORE : '';
      out.push({ names: guess === SCORE ? labels : names, text: ls.length > 0, guess });
    }
  } finally { doc.destroy(); }
  // a name again on a part's next page (a running header) is the same part going on
  for (let i = 1; i < out.length; i++) if (out[i].guess && out[i].guess === out[i - 1].guess && out[i].guess !== SCORE) out[i].guess = '';
  for (let i = 1; i < out.length; i++) if (out[i].guess === SCORE && labelAt(out.map(p => p.guess), i - 1) === SCORE) out[i].guess = '';
  return out;
}

// the part a page belongs to: its own label, else the one of the page before ('' at the start: the score)
export function labelAt(labels, i) {
  for (let j = i; j >= 0; j--) if (labels[j]) return labels[j];
  return SCORE;
}
// the parts in order: [{ name, pages: [0-based] }] (a part marked twice gets both runs of pages)
export function groups(labels) {
  const out = [];
  labels.forEach((_, i) => {
    const name = labelAt(labels, i);
    let g = out.find(x => x.name.toLowerCase() === name.toLowerCase());
    if (!g) { g = { name, pages: [] }; out.push(g); }
    g.pages.push(i);
  });
  return out;
}

export async function splitPdf(buf, labels) {
  const { PDFDocument } = await pdfLib();
  const src = await PDFDocument.load(buf, { ignoreEncryption: true });
  const make = async pages => {
    const d = await PDFDocument.create();
    for (const p of await d.copyPages(src, pages)) d.addPage(p);
    return d.save();
  };
  const gs = groups(labels);
  const sc = gs.find(g => g.name === SCORE);
  const parts = [];
  for (const g of gs) if (g.name !== SCORE) parts.push({ name: g.name, pdf: await make(g.pages) });
  return { score: sc ? await make(sc.pages) : null, parts };
}

// a small picture of a page, for checking it by eye
export async function pageThumbs(buf, width = 96) {
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false }).promise;
  return {
    count: doc.numPages,
    async draw(i) {
      const p = await doc.getPage(i + 1);
      const vp0 = p.getViewport({ scale: 1 });
      const vp = p.getViewport({ scale: width * 2 / vp0.width });
      const c = document.createElement('canvas');
      c.width = vp.width; c.height = vp.height;
      const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await p.render({ canvasContext: ctx, viewport: vp }).promise;
      return c;
    },
    close() { doc.destroy(); },
  };
}

// ---------------------------------------------------------------- the screen: each page, and the part it starts
import { h, sheet, toast } from './ui.js';
import { t } from './i18n.js';
import * as store from './store.js';
import { PICKS, instIcon } from './instruments.js';

export async function openSplit(scoreId, onDone = null) {
  const s = store.scoreById(scoreId);
  if (!s || !s.version.score) return toast(t('לשיר הזה אין PDF של פרטיטורה לחלק'));
  toast(t('קורא את העמודים…'), 20000);
  const buf = await store.blobBuffer(s.version.score.pdfKey);
  let pages; let thumbs;
  try { [pages, thumbs] = await Promise.all([detectPages(buf), pageThumbs(buf)]); }
  catch (e) { toast(t('לא הצלחתי לקרוא את ה-PDF: {msg}', { msg: e.message })); return; }
  toast('', 1);
  const labels = pages.map(p => p.guess);
  const shown = x => (x === SCORE ? t('פרטיטורה') : x);
  const fromInput = v => { const x = v.trim(); return !x ? '' : x === t('פרטיטורה') || /^score$/i.test(x) ? SCORE : x; };
  const names = [...new Set([...pages.flatMap(p => p.names), ...s.version.parts.map(p => p.name), ...PICKS.map(p => p[1])])];
  const listId = 'split-names';
  const datalist = h('datalist', { id: listId }, h('option', { value: t('פרטיטורה') }), ...names.map(n => h('option', { value: n })));
  const summary = h('p', { class: 'split-sum', dir: 'auto' });
  const rows = [];
  const paint = () => {
    rows.forEach((r, i) => {
      r.input.placeholder = '↳ ' + shown(labelAt(labels, i));
      r.el.classList.toggle('starts', !!labels[i] || i === 0);
      r.icon.replaceChildren(instIcon(labelAt(labels, i) === SCORE ? '' : labelAt(labels, i), { score: true }));
    });
    const gs = groups(labels);
    const range = ps => { const out = []; for (const p of ps) { const l = out[out.length - 1]; if (l && l[1] === p - 1) l[1] = p; else out.push([p, p]); } return out.map(([a, b]) => a === b ? `${a + 1}` : `${a + 1}–${b + 1}`).join(', '); };
    summary.replaceChildren(...gs.flatMap((g, i) => [i ? ' · ' : '', h('b', {}, shown(g.name)), ' ', t('עמ׳ {p}', { p: range(g.pages) })]));
    save.disabled = !gs.some(g => g.name !== SCORE);
  };
  const list = h('div', { class: 'split-list' });
  pages.forEach((p, i) => {
    const input = h('input', { class: 'input', value: labels[i] ? shown(labels[i]) : '', list: listId, dir: 'auto', 'aria-label': t('עמוד {n}', { n: i + 1 }) });
    input.oninput = () => { labels[i] = fromInput(input.value); paint(); };
    const pic = h('div', { class: 'split-pic' });
    const icon = h('span', {});
    const el = h('div', { class: 'split-row' }, pic, h('div', { class: 'split-side' }, h('b', {}, t('עמוד {n}', { n: i + 1 })), h('div', { class: 'split-field' }, icon, input),
      p.guess === SCORE ? h('span', { class: 'muted' }, t('נראה כמו פרטיטורה: כמה כלים בעמוד')) : null));
    rows.push({ el, input, icon, pic });
    list.append(el);
  });
  const noText = pages.every(p => !p.text);
  const save = h('button', { class: 'btn labeled primary' }, t('חלוקה ושמירה'));
  const sh = sheet(t('חלוקה לפרטים'), h('div', { class: 'split' },
    h('p', { class: 'hint' }, noText
      ? t('אין טקסט ב-PDF הזה (סריקה או צילום), אז מסמנים ביד: בעמוד הראשון של כל פרט כותבים את שם הכלי. עמוד ריק ממשיך את הפרט שלפניו.')
      : t('הוצע לפי השם שבראש כל עמוד. בעמוד הראשון של כל פרט כתוב שם הכלי, ועמוד ריק ממשיך את הפרט שלפניו. אפשר לתקן.')),
    datalist, list, summary,
    h('p', { class: 'hint' }, t('נשמרת גרסה חדשה של השיר, והקודמת נשארת בהיסטוריה.')),
    h('div', { class: 'row end' }, h('button', { class: 'btn labeled', onclick: () => sh.close() }, t('ביטול')), save)),
  { wide: true, onClose: () => { obs.disconnect(); thumbs.close(); } });
  // the pictures as they come into view
  const obs = new IntersectionObserver(es => {
    for (const e of es) {
      if (!e.isIntersecting) continue;
      const i = rows.findIndex(r => r.pic === e.target); obs.unobserve(e.target);
      thumbs.draw(i).then(c => e.target.replaceChildren(c)).catch(() => {});
    }
  }, { root: sh.el.querySelector('.sheet-body') });
  rows.forEach(r => obs.observe(r.pic));
  save.onclick = async () => {
    save.disabled = true; save.textContent = t('שומר…');
    try {
      const { replacePdfs } = await import('./importer.js');
      const r = await splitPdf(buf, labels);
      await replacePdfs(scoreId, r);
      sh.close();
      toast(t('נשמר: {n} פרטים', { n: r.parts.length }));
      if (onDone) onDone();
    } catch (e) {
      console.error(e); save.disabled = false; save.textContent = t('חלוקה ושמירה');
      toast(t('החלוקה נכשלה: {msg}', { msg: e.message }), 5000);
    }
  };
  paint();
}
