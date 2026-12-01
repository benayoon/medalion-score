// Writing chord symbols by hand on the chord chart: write in a bar (Apple Pencil or a finger), the strokes are
// read on the device (ink.js) and the best guess goes in the bar, with the next guesses a tap away. A tap on a
// chord: change it, type it or remove it. "שמירה" writes every chord into the song's MuseScore file (a new
// version; the one before stays in the history), so live mode and the PDFs have them too. What the player
// accepts teaches the reader that player's handwriting.
import { h, toast, confirmBox, promptBox, sheet } from './ui.js';
import * as store from './store.js';
import { t } from './i18n.js';
import { recognize, splitChords, setOwnSamples, sampleOf } from './ink.js';
import { transposeFifths } from './music.js';

const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const SAMPLES = 'inkSamples';
const loadSamples = () => { try { return JSON.parse(localStorage.getItem(SAMPLES) || '{}'); } catch { return {}; } };
function keepSamples(chars) {
  const all = loadSamples();
  for (const c of chars) { const l = all[c.ch] = all[c.ch] || []; l.push(sampleOf(c.strokes)); if (l.length > 12) l.shift(); }
  try { localStorage.setItem(SAMPLES, JSON.stringify(all)); } catch { /* full or private: the drawn shapes still work */ }
  setOwnSamples(all);
}

// "Bb-7/F" (as written on the chart) → { root, acc, q, bass: { root, acc } }
export function parseWritten(text) {
  const m = String(text || '').trim().match(/^([A-G])([b#♭♯]?)(.*?)(?:\/([A-G])([b#♭♯]?))?$/);
  if (!m) return null;
  const a = x => (/[#♯]/.test(x) ? 1 : /[b♭]/.test(x) ? -1 : 0);
  return { step: m[1], alter: a(m[2]), q: m[3], bass: m[4] ? { step: m[4], alter: a(m[5]) } : null };
}
// the chart's way of writing a quality → MuseScore's ("-7" → "m7", "ø7" → "m7b5", "Δ7" → "maj7", "o7" → "dim7")
export function msQuality(q) {
  return String(q || '')
    .replace(/^-Δ7?/, 'm(maj7)').replace(/^ø7?/, 'm7b5').replace(/^o7/, 'dim7').replace(/^o/, 'dim')
    .replace(/^-/, 'm').replace(/^\+/, 'aug').replace(/Δ(\d*)/, (x, d) => 'maj' + (d || '7'));
}

const PEN = 'inkPenOnly';

export class ChartWriter {
  constructor(eng) {
    this.e = eng; this.v = eng.v; this.strokes = []; this.cur = null; this.timer = 0; this.undo = [];
  }
  get edits() { return this.e.edits; }

  // Apple Pencil only: once a pen has written on this device, a hand resting on the screen is not ink.
  // '1' pen only (set by itself the first time a pen writes), '0' the player chose fingers too, unset: not known yet
  get penOnly() { try { return localStorage.getItem(PEN) === '1'; } catch { return false; } }
  setPen(v) { try { localStorage.setItem(PEN, v ? '1' : '0'); } catch { /* private: only for now */ } this.renderDock(); }

  start() {
    setOwnSamples(loadSamples());
    this.e.edits = new Map();
    // section names (measure → text, '' removes one) and the layout, edited here and kept on Save
    this.e.marks = new Map();
    const l = this.v.meta.chartLayout || {};
    this.e.layoutEdit = { per: l.per || 4, brk: { ...(l.brk || {}) } };
    this.layMode = false; this.layDirty = false;
    this.e.gone = new Set();   // bars being deleted from the song
    this.v.el.classList.add('cc-writing');
    this.canvas = h('canvas', { class: 'cc-ink' });
    this.v.stage.append(this.canvas);
    this.size();
    this.ro = new ResizeObserver(() => this.size()); this.ro.observe(this.v.stage);
    const stop = e => e.stopPropagation();
    for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) this.canvas.addEventListener(ev, stop);
    this.canvas.addEventListener('pointerdown', e => this.down(e));
    this.canvas.addEventListener('pointermove', e => this.move(e));
    this.canvas.addEventListener('pointerup', e => this.up(e));
    this.canvas.addEventListener('pointercancel', e => this.up(e));
    this.dock = h('div', { class: 'cc-dock', dir: 'auto' });
    this.v.el.append(this.dock);
    this.renderDock();
    this.e.show();
    toast(t('כותבים אקורד בתוך תיבה. נגיעה באקורד: תיקון או מחיקה'), 4000);
  }
  size() {
    const r = this.v.stage.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(r.width * dpr); this.canvas.height = Math.round(r.height * dpr);
    this.canvas.style.width = r.width + 'px'; this.canvas.style.height = r.height + 'px';
    this.ctx = this.canvas.getContext('2d'); this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.paint();
  }
  get changes() { return this.edits.size + this.e.marks.size + (this.layDirty ? 1 : 0) + this.e.gone.size; }
  renderDock() {
    const n = this.changes; const L = this.e.layoutEdit;
    this.dock.replaceChildren(...[
      h('button', { class: 'btn labeled', onclick: () => this.cancel() }, t('ביטול')),
      h('button', { class: 'btn ghost', disabled: !this.undo.length, title: t('ביטול הפעולה האחרונה'), onclick: () => this.back() }, '↶'),
      h('button', { class: 'btn ghost cc-pen' + (this.layMode ? ' on' : ''), 'aria-pressed': String(this.layMode),
        title: t('פריסה: שורות ושמות חלקים. נוגעים בתיבה'), onclick: () => this.setLayMode(!this.layMode) }, t('פריסה')),
      this.layMode ? h('span', { class: 'cc-per' },
        h('button', { class: 'btn ghost', disabled: L.per <= 2, 'aria-label': t('פחות תיבות בשורה'), onclick: () => this.setPer(L.per - 1) }, '−'),
        h('span', {}, t('{n} בשורה', { n: L.per })),
        h('button', { class: 'btn ghost', disabled: L.per >= 8, 'aria-label': t('יותר תיבות בשורה'), onclick: () => this.setPer(L.per + 1) }, '+')) : null,
      this.layMode ? null : h('button', { class: 'btn ghost cc-pen' + (this.penOnly ? ' on' : ''), 'aria-pressed': String(this.penOnly),
        title: this.penOnly ? t('כותבים רק ב-Apple Pencil: היד על המסך לא נחשבת. נגיעה: לכתוב גם באצבע') : t('כותבים גם באצבע. נגיעה: רק Apple Pencil'),
        onclick: () => this.setPen(!this.penOnly) }, this.penOnly ? t('עט בלבד') : t('גם אצבע')),
      h('span', { class: 'cc-dock-hint' }, n ? (n === 1 ? t('שינוי אחד') : t('{n} שינויים', { n })) : this.layMode ? t('געו בתיבה') : t('כתבו אקורד בתוך תיבה')),
      this.e.pages.length > 1 ? h('button', { class: 'btn ghost', title: t('עמוד קודם'), onclick: () => this.turn(-1) }, '‹') : null,
      this.e.pages.length > 1 ? h('button', { class: 'btn ghost', title: t('עמוד הבא'), onclick: () => this.turn(1) }, '›') : null,
      h('button', { class: 'btn labeled primary', disabled: this.busy, onclick: () => this.save() }, n ? t('שמירה') : t('סיום'))].filter(Boolean));
  }
  turn(d) { this.closePop(); if (d > 0 ? this.e.next() : this.e.prev()) this.v.afterTurn(); this.renderDock(); }

  // ---------------------------------------------------------------- ink
  pt(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, t: e.timeStamp }; }
  down(e) {
    // laying out: a touch on a bar (finger or pen) opens its menu, nothing is drawn
    if (this.layMode) { const bar = this.barAt(e.clientX, e.clientY); if (bar) this.barMenu(+bar.dataset.m); return; }
    if (e.pointerType === 'pen') {
      // the first time a pen writes here: from now on pen only. Anything the hand drew before it is gone
      let known = null; try { known = localStorage.getItem(PEN); } catch { /* */ }
      if (known == null) this.setPen(true);
      if (this.penOnly) {
        this.strokes = this.strokes.filter(x => x.pen);
        if (this.cur && !this.cur.pen) this.cur = null;
      }
    } else if (this.penOnly) return;
    if (!e.isPrimary || this.cur) return;
    clearTimeout(this.timer); this.closePop();
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* (no capture for this pointer: fine) */ }
    this.cur = [this.pt(e)]; this.cur.pen = e.pointerType === 'pen'; this.cur.id = e.pointerId;
    this.strokes.push(this.cur); this.paint();
  }
  move(e) {
    if (!this.cur || e.pointerId !== this.cur.id) return;
    const co = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    for (const x of (co.length ? co : [e])) this.cur.push(this.pt(x));
    this.paint();
  }
  up(e) {
    if (!this.cur || e.pointerId !== this.cur.id) return;
    const s = this.cur; this.cur = null;
    const len = s.reduce((a, p, i) => a + (i ? Math.hypot(p.x - s[i - 1].x, p.y - s[i - 1].y) : 0), 0);
    // a tap, not a stroke: on a chord, its menu
    if (len < 8 && s.at(-1).t - s[0].t < 350 && this.strokes.length === 1) {
      this.strokes = []; this.paint();
      return this.tapAt(e.clientX, e.clientY);
    }
    this.timer = setTimeout(() => this.read(), e.pointerType === 'pen' ? 650 : 900);
  }
  paint() {
    const c = this.ctx; if (!c) return;
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.strokeStyle = getComputedStyle(this.v.el).getPropertyValue('--accent').trim() || '#0a84ff';
    c.lineWidth = 3; c.lineCap = 'round'; c.lineJoin = 'round';
    for (const s of this.strokes) { c.beginPath(); s.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y))); if (s.length === 1) c.lineTo(s[0].x + 0.1, s[0].y); c.stroke(); }
  }

  // the bar under a point on the screen
  barAt(x, y) {
    for (const el of document.elementsFromPoint(x, y)) { const b = el.closest && el.closest('.cc-bar[data-m]'); if (b) return b; }
    return null;
  }

  // ---------------------------------------------------------------- reading what was written
  read() {
    const all = this.strokes; this.strokes = []; this.paint();
    if (!all.length) return;
    const r = this.canvas.getBoundingClientRect();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of all) for (const p of s) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    const bar = this.barAt(r.left + x0 + Math.min(20, (x1 - x0) / 4), r.top + (y0 + y1) / 2) || this.barAt(r.left + (x0 + x1) / 2, r.top + (y0 + y1) / 2);
    if (!bar) { toast(t('כתבו בתוך תיבה')); return; }
    const m = this.e.chart.measures[+bar.dataset.m];
    const br = bar.getBoundingClientRect();
    let last = null;
    for (const strokes of splitChords(all)) {
      const cands = recognize(strokes, 4);
      if (!cands.length) { toast(t('לא זיהיתי את האקורד. אפשר לכתוב שוב, או לגעת בתיבה ולהקליד')); continue; }
      // where in the bar: the beat under the start of the writing
      let sx = Infinity; for (const s of strokes) for (const p of s) sx = Math.min(sx, p.x);
      const frac = (r.left + sx - br.left) / br.width;
      const col = Math.max(0, Math.min(m.beats - 1, Math.floor(frac * m.beats + 0.3)));
      const at = col * 4 / m.beatType;
      last = this.set(m, at, cands[0].text, { cands, chars: cands[0].chars });
    }
    this.e.show(); this.renderDock();
    if (last) this.popFor(last);
  }

  // an edit: text '' removes the chord there
  set(m, at, text, extra = {}) {
    const key = m.i + ':' + at;
    this.undo.push([key, this.edits.has(key) ? this.edits.get(key) : undefined]);
    const ed = { m: m.i, at, text, ...extra };
    this.edits.set(key, ed);
    return ed;
  }
  back() {
    const u = this.undo.pop(); if (!u) return;
    if (u.gone) { for (const m of u.gone) this.e.gone.delete(m); this.e.layout(); this.renderDock(); return; }
    if (u.lay) { this.e.layoutEdit = JSON.parse(u.lay); this.layDirty = u.dirty; this.e.layout(); this.renderDock(); return; }
    if (u.mark != null) { if (u.prev === undefined) this.e.marks.delete(u.mark); else this.e.marks.set(u.mark, u.prev); this.e.layout(); this.renderDock(); return; }
    if (u[1] === undefined) this.edits.delete(u[0]); else this.edits.set(u[0], u[1]);
    this.closePop(); this.e.show(); this.renderDock();
  }

  // ---------------------------------------------------------------- layout: lines and section names
  setLayMode(on) {
    this.layMode = on; clearTimeout(this.timer); this.strokes = []; this.cur = null; this.paint(); this.closePop();
    this.v.el.classList.toggle('cc-laying', on);
    this.renderDock();
    if (on) toast(t('נוגעים בתיבה: שורה חדשה, חיבור לשורה הקודמת, או שם לחלק (Intro, A, פזמון…)'), 4000);
  }
  layChange(fn) {
    this.undo.push({ lay: JSON.stringify(this.e.layoutEdit), dirty: this.layDirty });
    fn(this.e.layoutEdit); this.layDirty = true;
    this.e.layout(); this.renderDock();
  }
  setPer(n) { this.layChange(L => { L.per = Math.max(2, Math.min(8, n)); }); }
  setMark(mi, text) {
    const cur = this.e.chart.measures[mi].rehearsal || '';
    this.undo.push({ mark: mi, prev: this.e.marks.has(mi) ? this.e.marks.get(mi) : undefined });
    if (text === cur) this.e.marks.delete(mi); else this.e.marks.set(mi, text);
    this.e.layout(); this.renderDock();
  }
  // bars out of the song (on Save: from the file, in the score and every part)
  remove(list) {
    const left = this.e.chart.measures.length - this.e.gone.size;
    const add = list.filter(m => !this.e.gone.has(m));
    if (!add.length) return;
    if (add.length >= left) return toast(t('אי אפשר למחוק את כל התיבות של השיר'));
    this.undo.push({ gone: add });
    for (const m of add) this.e.gone.add(m);
    this.e.layout(); this.renderDock();
  }
  barMenu(mi) {
    const rows = this.e.rows; const ri = rows.findIndex(r => r.some(m => m.i === mi));
    if (ri < 0) return;
    const first = rows[ri][0].i === mi;
    const name = (this.e.bars()[mi] || {}).rehearsal || '';
    const L = this.e.layoutEdit;
    const custom = L.per !== 4 || Object.keys(L.brk).length;
    let sh;
    const go = fn => () => { sh.close(); fn(); };
    const chip = x => h('button', { class: 'chip' + (x === name ? ' on' : ''), onclick: go(() => this.setMark(mi, x)) }, x);
    const body = h('div', { class: 'cc-barmenu' },
      first && ri === 0 ? null
        : first ? h('button', { class: 'btn labeled big', onclick: go(() => this.layChange(l => { l.brk[mi] = 0; })) }, t('חיבור לשורה הקודמת'))
          : h('button', { class: 'btn labeled big', onclick: go(() => this.layChange(l => { l.brk[mi] = 1; })) }, t('שורה חדשה מכאן')),
      h('h4', {}, t('שם החלק שמתחיל כאן')),
      h('div', { class: 'chips', dir: 'ltr' }, ...['Intro', 'A', 'B', 'C', 'D', 'Verse', 'Pre', 'Chorus', 'Bridge', 'Solo', 'Inter', 'Outro'].map(chip)),
      h('div', { class: 'row' },
        h('button', { class: 'btn labeled', onclick: go(async () => { const v = await promptBox(t('שם החלק בתיבה {m}', { m: mi + 1 }), name, 'Intro, A, Verse, Chorus, בית, פזמון'); if (v != null) this.setMark(mi, v.trim()); }) }, t('שם אחר…')),
        name ? h('button', { class: 'btn labeled danger', onclick: go(() => this.setMark(mi, '')) }, t('בלי שם')) : null),
      h('h4', {}, t('מחיקה מהשיר')),
      h('div', { class: 'row' },
        h('button', { class: 'btn labeled danger', onclick: go(() => this.remove([mi])) }, t('מחיקת התיבה')),
        rows[ri].length > 1 ? h('button', { class: 'btn labeled danger', onclick: go(() => this.remove(rows[ri].map(m => m.i))) }, t('מחיקת השורה ({n} תיבות)', { n: rows[ri].length })) : null),
      custom ? h('button', { class: 'btn labeled ghost-line', onclick: go(() => this.layChange(l => { l.per = 4; l.brk = {}; })) }, t('איפוס הפריסה: ארבע תיבות בשורה')) : null);
    sh = sheet(t('תיבה {m}', { m: mi + 1 }), body);
  }

  // ---------------------------------------------------------------- the little menu over a chord
  closePop() { if (this.pop) { this.pop.remove(); this.pop = null; } }
  popFor(ed) {
    this.closePop();
    const el = this.v.stage.querySelector(`.cc-bar[data-m="${ed.m}"] .cc-ch[data-at="${ed.at}"]`) || this.v.stage.querySelector(`.cc-bar[data-m="${ed.m}"]`);
    if (!el) return;
    const m = this.e.chart.measures[ed.m];
    const choose = c => { this.set(m, ed.at, c.text, { cands: ed.cands, chars: c.chars }); this.closePop(); this.e.show(); this.renderDock(); };
    const others = (ed.cands || []).filter(c => c.text !== ed.text).slice(0, 3);
    const pop = h('div', { class: 'cc-pop', dir: 'ltr' },
      ...others.map(c => h('button', { class: 'cc-pop-c', onclick: () => choose(c) }, this.e.chordEl({ raw: true, ...parseWritten(c.text), q: parseWritten(c.text).q.replace(/b(?=\d)/g, '♭').replace(/#/g, '♯') }, '1 / 2'))),
      h('button', { class: 'cc-pop-b', title: t('הקלדה'), 'aria-label': t('הקלדה'), onclick: () => this.type(m, ed.at, ed.text) }, 'Aa'),
      h('button', { class: 'cc-pop-b danger', title: t('מחיקה'), 'aria-label': t('מחיקה'), onclick: () => { this.set(m, ed.at, ''); this.closePop(); this.e.show(); this.renderDock(); } }, '✕'));
    this.v.stage.append(pop);
    const r = el.getBoundingClientRect(); const sr = this.v.stage.getBoundingClientRect();
    pop.style.left = Math.max(4, Math.min(sr.width - pop.offsetWidth - 4, r.left - sr.left)) + 'px';
    pop.style.top = Math.max(4, r.top - sr.top - pop.offsetHeight - 6) + 'px';
    this.pop = pop;
  }
  tapAt(x, y) {
    const bar = this.barAt(x, y); if (!bar) return;
    const m = this.e.chart.measures[+bar.dataset.m];
    let ch = null;
    for (const el of document.elementsFromPoint(x, y)) { const c = el.closest && el.closest('.cc-ch[data-at]'); if (c) { ch = c; break; } }
    if (!ch) {
      // an empty place: type a chord there
      const br = bar.getBoundingClientRect();
      const col = Math.max(0, Math.min(m.beats - 1, Math.floor((x - br.left) / br.width * m.beats + 0.3)));
      return this.type(m, col * 4 / m.beatType, '');
    }
    const at = +ch.dataset.at;
    const ed = this.edits.get(m.i + ':' + at);
    this.popFor(ed || { m: m.i, at, text: ch.dataset.text || '', cands: [] });
  }
  async type(m, at, cur) {
    this.closePop();
    const v = await promptBox(t('אקורד בתיבה {m}', { m: m.i + 1 }), cur, 'Bb-7, F#ø7, CΔ7, G7b9, D/F#');
    if (v == null) return;
    const txt = v.replace(/\s+/g, '');
    if (txt && !parseWritten(txt)) return toast(t('לא הבנתי את האקורד. למשל: Am7, F#m7b5, Bb/D'));
    this.set(m, at, txt); this.e.show(); this.renderDock();
  }

  // ---------------------------------------------------------------- leaving
  stop() {
    clearTimeout(this.timer); this.closePop();
    if (this.ro) this.ro.disconnect();
    this.canvas.remove(); this.dock.remove();
    this.v.el.classList.remove('cc-writing', 'cc-laying');
    this.e.edits = null; this.e.marks = null; this.e.layoutEdit = null; this.e.gone = null; this.e.writer = null;
    this.e.show();
  }
  async cancel() {
    if (this.changes && !await confirmBox(t('לצאת בלי לשמור את האקורדים שנכתבו?'), t('יציאה בלי שמירה'), true)) return;
    this.stop();
  }

  // the chord as the file keeps it: in the key of the part the chords are written in (shown: in the key chosen,
  // for the part picked), named the way MuseScore names it
  fileText(text) {
    if (!text) return '';
    const c = parseWritten(text); if (!c) return null;
    const e = this.e; const ch = e.chart;
    const shift = (((e.shiftAll || 0) % 12) + 12) % 12;
    const fifths = ch.fifths != null ? transposeFifths(ch.fifths, -(ch.toConcert || 0)) : 0;
    const names = fifths >= 2 ? SHARP : FLAT;
    const nm = (step, alter) => (shift ? names[(((PC[step] + alter - shift) % 12) + 12) % 12] : step + (alter > 0 ? '#' : alter < 0 ? 'b' : ''));
    return nm(c.step, c.alter) + msQuality(c.q).replace(/♭/g, 'b').replace(/♯/g, '#') + (c.bass ? '/' + nm(c.bass.step, c.bass.alter) : '');
  }

  async save() {
    if (!this.changes) return this.stop();
    if (this.busy) return;
    const gone = [...this.e.gone].sort((a, b) => b - a);
    if (gone.length && !await confirmBox(gone.length === 1 ? t('למחוק את התיבה מהשיר? התווים שבה יימחקו מהפרטיטורה ומכל התפקידים. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.')
      : t('למחוק {n} תיבות מהשיר? התווים שבהן יימחקו מהפרטיטורה ומכל התפקידים. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.', { n: gone.length }), t('מחיקה'), true)) return;
    // the layout after the bars leave: its line breaks move with the bars that stay
    const after = m => m - gone.filter(g => g < m).length;
    const moved = L => ({ per: L.per, brk: Object.fromEntries(Object.entries(L.brk).filter(([m]) => !this.e.gone.has(+m)).map(([m, v]) => [after(+m), v])) });
    const layout = this.layDirty || gone.length ? moved(this.e.layoutEdit) : null;
    // only the layout: kept with the song, the file stays as it is
    if (!this.edits.size && !this.e.marks.size && !gone.length) {
      store.updateMeta(this.v.scoreId, { chartLayout: layout });
      const e = this.e; this.stop(); e.layout(); toast(t('הפריסה נשמרה'));
      return;
    }
    const marks = [...this.e.marks].filter(([m]) => !this.e.gone.has(m));
    // a section name on a deleted bar goes to the next bar that stays (when that one has no name)
    const named = this.e.bars();
    for (const g of [...gone].reverse()) {
      const name = named[g] && named[g].rehearsal; if (!name) continue;
      let nx = g + 1; while (this.e.gone.has(nx)) nx++;
      if (named[nx] && !named[nx].rehearsal && !marks.some(([m]) => m === nx)) marks.push([nx, name]);
    }
    const s = this.v.score; const ver = s.version;
    if (!ver.mscz && !await confirmBox(t('השיר יישמר כקובץ MuseScore, והתווים (גם ה-PDF והתפקידים) ייכתבו מחדש ב-MuseScore שבאייפד. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.'), t('שמירה'))) return;
    this.busy = true; this.renderDock();
    toast(t('שומר את האקורדים: MuseScore כותב את השיר מחדש…'), 60000);
    try {
      const { MsDoc } = await import('./msedit.js');
      let bytes;
      if (ver.mscz) bytes = new Uint8Array(await store.blobBuffer(ver.mscz.key));
      else { const { xmlToEditable } = await import('./live.js'); bytes = await xmlToEditable(await store.loadXml(s), { title: s.title, composer: s.composer }); }
      const d = await MsDoc.open(bytes);
      // the staff the chord symbols are on (the chart's part)
      const idx = Math.max(0, this.e.chart.parts.findIndex(p => p.id === this.e.chart.src));
      const pEl = d.main.parts[idx] || d.main.parts[0];
      const staff = d.main.ids.get(pEl.querySelector(':scope > Staff'));
      let moved = 0;
      const eds = [...this.edits.values()].filter(ed => !this.e.gone.has(ed.m)).sort((a, b) => a.m - b.m || a.at - b.at);
      const used = new Set();
      for (const ed of eds) {
        const txt = this.fileText(ed.text);
        if (txt == null) continue;
        // a chord symbol stands on a note or a rest: the nearest one to the beat written on
        const ev = d.events(staff, ed.m, 0);
        if (!ev) continue;
        const want = Math.round(ed.at * 480);
        const starts = ev.events.filter(x => !x.grace).map(x => x.tick);
        let tick = starts.length ? starts.reduce((a, x) => (Math.abs(x - want) < Math.abs(a - want) || (Math.abs(x - want) === Math.abs(a - want) && x < a) ? x : a), starts[0]) : 0;
        if (tick !== want) moved++;
        if (txt && used.has(ed.m + ':' + tick)) { moved++; continue; }
        if (txt) used.add(ed.m + ':' + tick);
        d.setChordSymbol(staff, ed.m, tick, txt);
      }
      // section names: rehearsal marks, at the start of their bar (in the score and in every part)
      for (const [mi, text] of marks) d.setSystemText(mi, 0, 'RehearsalMark', text);
      for (const g of gone) d.deleteMeasure(g);   // from the last one back: the numbers before it stay
      const { saveEdited } = await import('./importer.js');
      const res = await saveEdited(this.v.scoreId, d.save(), d.ops.slice());
      if (layout) store.updateMeta(this.v.scoreId, { chartLayout: layout });
      // the chosen guesses teach the reader this handwriting
      for (const ed of eds) if (ed.chars && ed.text) keepSamples(ed.chars);
      toast(res.status === 'same' ? t('אין שינוי בקובץ') : moved ? t('האקורדים נשמרו. {n} מהם הוזזו לצליל הקרוב בתיבה', { n: moved }) : !eds.length ? t('נשמר: גרסה {v}', { v: this.v.score.version.v }) : t('האקורדים נשמרו: גרסה {v}', { v: this.v.score.version.v }), 4000);
      this.busy = false;
      this.stop();
      store.updateMeta(this.v.scoreId, { view: 'chords' });
      await this.v.loadSong({});
    } catch (err) {
      console.error(err);
      this.busy = false; this.renderDock();
      toast(t('השמירה נכשלה: {msg}', { msg: err.message || err }), 6000);
    }
  }
}
