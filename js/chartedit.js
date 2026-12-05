// Writing chord symbols by hand on the chord chart: write in a bar (Apple Pencil or a finger), the strokes are
// read on the device (ink.js) and the best guess goes in the bar, with the next guesses a tap away. A tap on a
// chord: change it, type it or remove it. "שמירה" writes every chord into the song's MuseScore file (a new
// version; the one before stays in the history), so live mode and the PDFs have them too. What the player
// accepts teaches the reader that player's handwriting.
import { h, toast, confirmBox, promptBox, finePoints, penSurface } from './ui.js';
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
// a letter farther than this from every letter known is not a letter (measured: real letters against the other
// samples of the same hand stay under 1.1 nearly always, scribbles start at 1.15 and are mostly over 1.3)
const UNSURE = 1.35;
const RED = '#e5484d';

export class ChartWriter {
  constructor(eng) {
    this.e = eng; this.v = eng.v; this.strokes = []; this.held = new Map(); this.cur = null; this.timer = 0; this.undo = [];
  }
  get edits() { return this.e.edits; }

  // Apple Pencil only: once a pen has written on this device, a hand resting on the screen is not ink.
  // '1' pen only (set by itself the first time a pen writes), '0' the player chose fingers too, unset: not known yet
  get penOnly() { try { return localStorage.getItem(PEN) === '1'; } catch { return false; } }
  setPen(v) { try { localStorage.setItem(PEN, v ? '1' : '0'); } catch { /* private: only for now */ } this.renderDock(); }

  start(quiet = false) {
    setOwnSamples(loadSamples());
    this.e.edits = new Map();
    // section names (measure → text, '' removes one) and the layout, edited here and kept on Save
    this.e.marks = new Map();
    const l = this.v.meta.chartLayout || {};
    this.e.layoutEdit = { per: l.per || 4, brk: { ...(l.brk || {}) } };
    this.layDirty = false;
    this.e.gone = new Set();   // bars being deleted from the song
    this.v.el.classList.add('cc-writing');
    this.canvas = h('canvas', { class: 'cc-ink' });
    this.v.stage.append(this.canvas);
    this.size();
    this.ro = new ResizeObserver(() => this.size()); this.ro.observe(this.v.stage);
    const stop = e => e.stopPropagation();
    for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) this.canvas.addEventListener(ev, stop);
    penSurface(this.canvas);
    this.canvas.addEventListener('pointerdown', e => this.down(e));
    this.canvas.addEventListener('pointermove', e => this.move(e));
    this.canvas.addEventListener('pointerup', e => this.up(e));
    this.canvas.addEventListener('pointercancel', e => this.up(e));
    this.dock = h('div', { class: 'cc-dock', dir: 'auto' });
    this.v.el.append(this.dock);
    this.renderDock();
    this.e.show();
    if (!quiet) toast(t('מצב עריכה: כותבים אקורד בעט בתוך תיבה, בלי לחץ זמן. הוא הופך לאקורד כשנוגעים בתיבה אחרת או מחוץ לתיבה · החזקה על תיבה מסמנת (וגרירה: כמה תיבות) · הקשה כפולה פותחת את התיבה לתווים'), 6000);
  }
  size() {
    const r = this.v.stage.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(r.width * dpr); this.canvas.height = Math.round(r.height * dpr);
    this.canvas.style.width = r.width + 'px'; this.canvas.style.height = r.height + 'px';
    this.ctx = this.canvas.getContext('2d'); this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.paint();
  }
  // (ink not read yet counts: Save and leaving read it first)
  get changes() { return this.edits.size + this.e.marks.size + (this.layDirty ? 1 : 0) + this.e.gone.size + (this.strokes.length ? 1 : 0) + this.held.size; }
  renderDock() {
    const n = this.changes; const L = this.e.layoutEdit;
    this.dock.replaceChildren(...[
      h('button', { class: 'btn labeled', onclick: () => this.cancel() }, t('ביטול')),
      h('button', { class: 'btn ghost', disabled: !this.undo.length && !this.strokes.length, title: t('ביטול הפעולה האחרונה'), onclick: () => this.back() }, '↶'),
      h('button', { class: 'btn ghost cc-pen' + (this.penOnly ? ' on' : ''), 'aria-pressed': String(this.penOnly),
        title: this.penOnly ? t('כותבים רק ב-Apple Pencil: היד על המסך לא נחשבת. נגיעה: לכתוב גם באצבע') : t('כותבים גם באצבע. נגיעה: רק Apple Pencil'),
        onclick: () => this.setPen(!this.penOnly) }, this.penOnly ? t('עט בלבד') : t('גם אצבע')),
      h('span', { class: 'cc-dock-hint' }, n ? (n === 1 ? t('שינוי אחד') : t('{n} שינויים', { n })) : t('עט: אקורד (נגיעה מחוץ לתיבה מזהה) · החזקה: סימון תיבות · הקשה כפולה: תווים')),
      this.e.pages.length > 1 ? h('button', { class: 'btn ghost', title: t('עמוד קודם'), onclick: () => this.turn(-1) }, '‹') : null,
      this.e.pages.length > 1 ? h('button', { class: 'btn ghost', title: t('עמוד הבא'), onclick: () => this.turn(1) }, '›') : null,
      h('button', { class: 'btn labeled primary', disabled: this.busy, onclick: () => this.save() }, n ? t('שמירה') : t('סיום'))].filter(Boolean));
    this.paint();
  }
  turn(d) { this.flush(); this.closePop(); if (d > 0 ? this.e.next() : this.e.prev()) this.v.afterTurn(); this.renderDock(); }

  // ---------------------------------------------------------------- ink
  // The ink of one bar at a time, as on paper: it stays as written, nothing is read while writing. The bar is the
  // one the first stroke starts in; the writing may run over its barline. It turns into chords when the pen
  // touches somewhere else (another bar, outside the bars), or on page turn, Save and leaving.
  pt(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, t: e.timeStamp, p: e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5 }; }
  actEl() { return this.act == null ? null : this.v.stage.querySelector(`.cc-bar[data-m="${this.act}"]`); }
  // where more writing still belongs to the bar being written in (screen coordinates): the bar, and the ink
  // already there with a little room after it (the next letter of a chord that runs over the barline)
  inZone(x, y) {
    if (!this.strokes.length) return true;
    const r = this.canvas.getBoundingClientRect();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of this.strokes) for (const p of s) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    // (handwriting is loose: the gap before the next letter can be most of a letter's height)
    const ih = Math.max(20, y1 - y0); const pad = Math.max(24, 0.6 * ih);
    if (x >= r.left + x0 - pad && x <= r.left + x1 + pad && y >= r.top + y0 - pad && y <= r.top + y1 + pad) return true;
    const b = this.actEl(); if (!b) return false;
    // the bar, and some room above and under it (a raised 7, a low "-" or a bass after "/")
    const br = b.getBoundingClientRect(); const vy = 0.4 * br.height;
    return x >= br.left - 6 && x <= br.right + 6 && y >= br.top - vy && y <= br.bottom + vy;
  }
  // the bar a first stroke belongs to: the one under it, or the nearest one close by (a stroke started in
  // the gap between lines or just over a barline)
  nearBar(x, y) {
    const b = this.barAt(x, y); if (b) return b;
    let best = null, bd = 48;
    for (const el of this.v.stage.querySelectorAll('.cc-bar[data-m]')) {
      const q = el.getBoundingClientRect();
      const d = Math.hypot(Math.max(q.left - x, 0, x - q.right), Math.max(q.top - y, 0, y - q.bottom));
      if (d < bd) { bd = d; best = el; }
    }
    return best;
  }
  // the bar's ink into chords now (→ true: there was some)
  flush() { if (this.cur || !this.strokes.length) return false; this.read(); return true; }
  down(e) {
    if (e.pointerType === 'pen') {
      // the first time a pen writes here: from now on pen only. Anything the hand drew before it is gone
      let known = null; try { known = localStorage.getItem(PEN); } catch { /* */ }
      if (known == null) this.setPen(true);
      if (this.penOnly) this.strokes = this.strokes.filter(x => x.pen);
      // a hand that touched the screen first is not writing: the pencil is (also with "fingers too")
      if (this.cur && !this.cur.pen) this.dropCur();
    } else if (this.penOnly) return;
    // while the pencil's ink waits in a bar, a hand on the screen is nothing: it neither writes nor reads the ink
    else if (this.strokes.some(x => x.pen)) return;
    if (!e.isPrimary) return;
    // a stroke whose lifting never came (Safari loses one now and then): it ended, and this one is written
    if (this.cur) { if (this.cur.id === e.pointerId || this.cur.pen === (e.pointerType === 'pen')) this.cur = null; else return; }
    // the pen somewhere else: what was written in the bar before becomes chords
    const read = this.strokes.length && !this.inZone(e.clientX, e.clientY) ? (this.closePop(), this.read(), true) : false;
    // held still: bars are being picked, not written on (bargest.js; with "pencil only", only the pencil does it).
    // Not while a chord is being written in this bar: a pencil that rests before the next letter is writing
    if (read || !this.strokes.length) this.v.gest.down(e); else { this.v.gest.off(); this.v.gest.fired = false; }
    if (!read) this.closePop();
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* (no capture for this pointer: fine) */ }
    // the touch that read the bar before also writes: it is the first stroke in the bar it touches
    if (!this.strokes.length) {
      // the first stroke: the bar it starts in is the one written in
      const b = this.nearBar(e.clientX, e.clientY);
      this.act = b ? +b.dataset.m : null;
      var woke = b ? this.wake(this.act, b) : false;
    }
    this.cur = [this.pt(e)]; this.cur.pen = e.pointerType === 'pen'; this.cur.id = e.pointerId; this.cur.read = read; this.cur.woke = !!woke;
    this.strokes.push(this.cur); this.paint();
  }
  dropCur() {
    if (!this.cur) return;
    this.strokes = this.strokes.filter(x => x !== this.cur); this.cur = null;
    if (!this.strokes.length) this.act = null;
    this.paint();
  }
  move(e) {
    this.v.gest.move(e);
    if (this.v.gest.fired) return this.dropCur();
    if (!this.cur || e.pointerId !== this.cur.id) return;
    for (const x of finePoints(e)) this.cur.push(this.pt(x));
    this.paint();
  }
  up(e) {
    if (this.v.gest.up()) return this.dropCur();
    if (!this.cur || e.pointerId !== this.cur.id) return;
    const s = this.cur; this.cur = null;
    const len = s.reduce((a, p, i) => a + (i ? Math.hypot(p.x - s[i - 1].x, p.y - s[i - 1].y) : 0), 0);
    const tap = len < 8 && s.at(-1).t - s[0].t < 350;
    // the touch that turned the ink into chords, as a tap and not a stroke: no dot of its own. On a chord it
    // opens that chord's choices, and a second tap still opens the bar to write its notes
    if (s.read && tap) {
      this.strokes = this.strokes.filter(x => x !== s); if (!this.strokes.length) this.act = null;
      this.paint(); this.renderDock();
      const x = e.clientX, y = e.clientY; this.v.gest.tap(e, null); if (this.chordAt(x, y)) this.tapAt(x, y);
      return;
    }
    // a tap on a red bar: its ink is the ink written again, and the tap is no dot in it
    if (tap && s.woke) { this.strokes = this.strokes.filter(x => x !== s); this.paint(); this.renderDock(); return; }
    // a tap, not a stroke (alone: with ink in the bar it is a dot of the writing)
    if (tap && this.strokes.length === 1) {
      this.strokes = []; this.act = null; this.paint();
      const x = e.clientX, y = e.clientY;
      // on a chord, its menu (a second tap opens the bar to write its notes: the tap waits a moment for it)
      if (this.v.gest.tap(e, () => this.tapAt(x, y))) return;
      return this.tapAt(x, y);
    }
    if (this.scratch(s)) return;
    this.renderDock();
  }
  chordAt(x, y) {
    for (const el of document.elementsFromPoint(x, y)) { const c = el.closest && el.closest('.cc-ch[data-at]'); if (c) return c; }
    return null;
  }

  // A scribble (back and forth, as when crossing something out) over a chord deletes it; over ink not read yet,
  // it rubs that ink out. A scribble over nothing is just ink. → true: it crossed something out
  scratch(s) {
    if (s.length < 8) return false;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, len = 0;
    for (let i = 0; i < s.length; i++) {
      const p = s[i]; x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      if (i) len += Math.hypot(p.x - s[i - 1].x, p.y - s[i - 1].y);
    }
    const w = x1 - x0, hh = y1 - y0;
    if (w < 12) return false;
    // turns from left to right and back, each of a fair part of the width (a letter's curves are not that)
    const step = Math.max(4, 0.3 * w);
    let dir = 0, turns = 0, hi = s[0].x, lo = s[0].x;
    for (const p of s) {
      if (dir !== -1 && p.x > hi) hi = p.x;
      if (dir !== 1 && p.x < lo) lo = p.x;
      if (dir !== -1 && hi - p.x > step) { if (dir === 1) turns++; dir = -1; lo = p.x; }
      else if (dir !== 1 && p.x - lo > step) { if (dir === -1) turns++; dir = 1; hi = p.x; }
    }
    // (the bows of a B or a 3 turn three times and are about three times as long as they are tall: four turns
    // and more ink than that is a scribble)
    if (turns < 4 || len < 3.3 * Math.max(w, hh)) return false;
    const r = this.canvas.getBoundingClientRect();
    // what is crossed out lies under the scribble, not at its edge (the stem of a B stands at the edge of its bows)
    const mx = 0.12 * w;
    const inside = (cx, cy) => cx >= x0 + mx && cx <= x1 - mx && cy >= y0 - 6 && cy <= y1 + 6;
    // ink not read yet under it
    const rubbed = this.strokes.filter(o => {
      if (o === s) return false;
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      for (const p of o) { a = Math.min(a, p.x); b = Math.min(b, p.y); c = Math.max(c, p.x); d = Math.max(d, p.y); }
      return inside((a + c) / 2, (b + d) / 2);
    });
    // chords under it (from the file or written now)
    // (where the chord's letters are: its box may run to the end of the bar)
    const hit = [...this.v.stage.querySelectorAll('.cc-bar[data-m] .cc-ch[data-at]')].filter(el => {
      const rg = document.createRange(); rg.selectNodeContents(el);
      const q = rg.getBoundingClientRect(); return inside((q.left + q.right) / 2 - r.left, (q.top + q.bottom) / 2 - r.top);
    });
    if (!rubbed.length && !hit.length) return false;
    this.strokes = this.strokes.filter(o => o !== s && !rubbed.includes(o));
    if (!this.strokes.length) this.act = null;
    for (const el of hit) this.set(this.e.chart.measures[+el.closest('.cc-bar').dataset.m], +el.dataset.at, '');
    this.closePop(); this.paint();
    if (hit.length) this.e.show();
    this.renderDock();
    return true;
  }
  paint() {
    const c = this.ctx; if (!c) return;
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const accent = getComputedStyle(this.v.el).getPropertyValue('--accent').trim() || '#0a84ff';
    // the bar being written in, lightly marked
    const b = this.strokes.length && this.actEl();
    if (b) {
      const r = this.canvas.getBoundingClientRect(); const br = b.getBoundingClientRect();
      c.save(); c.globalAlpha = 0.08; c.fillStyle = accent;
      c.fillRect(br.left - r.left, br.top - r.top, br.width, br.height); c.restore();
    }
    // the ink as written: thicker where the pencil presses harder
    c.lineCap = 'round'; c.lineJoin = 'round';
    const draw = (list, color) => {
      c.strokeStyle = color; c.fillStyle = color;
      for (const s of list) {
        if (s.length === 1) { c.beginPath(); c.arc(s[0].x, s[0].y, 1 + 2 * s[0].p, 0, Math.PI * 2); c.fill(); continue; }
        for (let i = 1; i < s.length; i++) {
          c.lineWidth = 1.4 + 2.6 * (s[i].p + s[i - 1].p) / 2;
          c.beginPath(); c.moveTo(s[i - 1].x, s[i - 1].y); c.lineTo(s[i].x, s[i].y); c.stroke();
        }
      }
    };
    // the bars that were not understood (on this page): red, with their ink where it was written
    if (this.held.size) {
      const r = this.canvas.getBoundingClientRect();
      for (const [mi, list] of this.held) {
        const el = this.v.stage.querySelector(`.cc-bar[data-m="${mi}"]`); if (!el) continue;
        const br = el.getBoundingClientRect(); const ox = br.left - r.left, oy = br.top - r.top;
        c.save(); c.globalAlpha = 0.13; c.fillStyle = RED; c.fillRect(ox, oy, br.width, br.height); c.restore();
        c.save(); c.strokeStyle = RED; c.lineWidth = 2; c.strokeRect(ox + 1, oy + 1, br.width - 2, br.height - 2); c.restore();
        draw(list.map(s => s.map(p => ({ x: ox + p.fx * br.width, y: oy + p.fy * br.height, p: p.p }))), RED);
      }
    }
    draw(this.strokes, accent);
  }

  // the bar under a point on the screen
  barAt(x, y) {
    for (const el of document.elementsFromPoint(x, y)) { const b = el.closest && el.closest('.cc-bar[data-m]'); if (b) return b; }
    return null;
  }

  // ---------------------------------------------------------------- reading what was written
  read() {
    // all of it goes in the bar the writing started in, even what ran over its barline
    const bar = this.actEl();
    const all = this.strokes.filter(s => s !== this.cur);
    this.strokes = this.cur ? [this.cur] : []; this.act = null;
    if (!all.length) { this.paint(); return; }
    if (!bar) { this.paint(); toast(t('כתבו בתוך תיבה')); return; }
    const r = this.canvas.getBoundingClientRect();
    const m = this.e.chart.measures[+bar.dataset.m];
    const br = bar.getBoundingClientRect();
    // every chord of the bar has to be clear: one that is not (strokes that are no chord, a letter too far from
    // any letter known, two chords on one beat) and the bar is not read at all
    const found = []; let clear = true;
    // dots and very short lines are no part of a chord (a pen that touched down on its way, a slip): the reading
    // leaves them out. Short is under an eighth of the tallest stroke (the shortest real strokes, as the bar of an
    // A, G or #, are about a quarter of a letter's height)
    const sz = s => { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity, l = 0; for (let i = 0; i < s.length; i++) { const p = s[i]; a = Math.min(a, p.x); b = Math.min(b, p.y); c = Math.max(c, p.x); d = Math.max(d, p.y); if (i) l += Math.hypot(p.x - s[i - 1].x, p.y - s[i - 1].y); } return { h: d - b, l }; };
    const tall = Math.max(...all.map(s => sz(s).h));
    const real = all.filter(s => { const l = sz(s).l; return l >= 5 && l >= 0.125 * tall; });
    if (!real.length) { this.paint(); this.renderDock(); return; }
    for (const strokes of splitChords(real)) {
      const cands = recognize(strokes, 4);
      if (!cands.length || cands[0].chars.some(c => c.d > UNSURE)) { clear = false; break; }
      // where in the bar: the beat under the start of the writing
      let sx = Infinity; for (const s of strokes) for (const p of s) sx = Math.min(sx, p.x);
      const frac = (r.left + sx - br.left) / br.width;
      const col = Math.max(0, Math.min(m.beats - 1, Math.floor(frac * m.beats + 0.3)));
      const at = col * 4 / m.beatType;
      if (found.some(f => f.at === at)) { clear = false; break; }
      found.push({ at, cands });
    }
    if (!clear) {
      // not understood: the bar turns red and keeps its ink, to go on writing in it or to cross out and write again
      this.hold(m.i, all, r, br);
      this.renderDock();
      if (Date.now() - (this.toldRed || 0) > 8000) { this.toldRed = Date.now(); toast(t('לא הבנתי את מה שכתוב בתיבה, והיא מסומנת באדום. אפשר להמשיך לכתוב בה, או לקשקש על הכתב ולכתוב מחדש'), 5000); }
      return;
    }
    // the bar written last keeps its guesses: a tap on one of its chords shows them again, also after Save
    const ink = this.v.lastInk = { score: this.v.scoreId, m: m.i, list: [] };
    for (const f of found) {
      ink.list.push({ at: f.at, text: f.cands[0].text, cands: f.cands });
      this.set(m, f.at, f.cands[0].text, { cands: f.cands, chars: f.cands[0].chars });
    }
    this.e.show(); this.renderDock();
  }
  // ink that was not understood waits in its bar (red), kept by its place in the bar: it stays with the bar when
  // the page is laid out again
  hold(mi, strokes, r, br) {
    this.held.set(mi, strokes.map(s => {
      const o = s.map(p => ({ fx: (p.x + r.left - br.left) / br.width, fy: (p.y + r.top - br.top) / br.height, p: p.p, t: p.t }));
      o.pen = s.pen; return o;
    }));
  }
  // the pen is back in a red bar: its ink is the ink being written again
  wake(mi, bar) {
    const list = this.held.get(mi); if (!list) return false;
    this.held.delete(mi);
    const r = this.canvas.getBoundingClientRect(); const br = bar.getBoundingClientRect();
    this.strokes = list.map(s => {
      const o = s.map(p => ({ x: br.left - r.left + p.fx * br.width, y: br.top - r.top + p.fy * br.height, p: p.p, t: p.t }));
      o.pen = s.pen; return o;
    });
    return true;
  }

  // an edit: text '' removes the chord there
  set(m, at, text, extra = {}) {
    const key = m.i + ':' + at;
    this.undo.push([key, this.edits.has(key) ? this.edits.get(key) : undefined]);
    const ed = { m: m.i, at, text, ...extra };
    this.edits.set(key, ed);
    // (the guesses of the bar written last follow what was chosen or deleted there)
    const L = this.inkOf(m.i);
    if (L) { const x = L.list.find(o => o.at === at); if (x && text) x.text = text; else if (x) L.list = L.list.filter(o => o !== x); }
    return ed;
  }
  inkOf(mi) { const L = this.v.lastInk; return L && L.score === this.v.scoreId && L.m === mi ? L : null; }
  // the guesses for a chord of the bar written last (after Save its chord may sit on the nearest note: nearest)
  guessFor(mi, at) {
    const L = this.inkOf(mi); if (!L || !L.list.length) return null;
    // (not a guess whose own place still has a chord of its own: that chord is another one)
    const free = L.list.filter(o => o.at === at || !this.v.stage.querySelector(`.cc-bar[data-m="${mi}"] .cc-ch[data-at="${o.at}"]`));
    if (!free.length) return null;
    const x = free.reduce((a, o) => (Math.abs(o.at - at) < Math.abs(a.at - at) ? o : a));
    return { m: mi, at, text: x.text, cands: x.cands };
  }
  back() {
    // ink not read yet: its last stroke
    if (this.strokes.length && !this.cur) { this.strokes.pop(); if (!this.strokes.length) this.act = null; this.paint(); this.renderDock(); return; }
    const u = this.undo.pop(); if (!u) return;
    if (u.gone) { for (const m of u.gone) this.e.gone.delete(m); this.e.layout(); this.renderDock(); return; }
    if (u.lay) { this.e.layoutEdit = JSON.parse(u.lay); this.layDirty = u.dirty; this.e.layout(); this.renderDock(); return; }
    if (u.mark != null) { if (u.prev === undefined) this.e.marks.delete(u.mark); else this.e.marks.set(u.mark, u.prev); this.e.layout(); this.renderDock(); return; }
    if (u[1] === undefined) this.edits.delete(u[0]); else this.edits.set(u[0], u[1]);
    this.closePop(); this.e.show(); this.renderDock();
  }

  // ---------------------------------------------------------------- layout: lines and section names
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
    this.popFor(ed && ed.cands ? ed : this.guessFor(m.i, at) || ed || { m: m.i, at, text: ch.dataset.text || '', cands: [] });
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
    this.flush();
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
    if (this.busy) return;
    // the ink still in a bar: read now, and saved with the rest
    this.flush();
    if (this.held.size) {
      const n = this.held.size;
      if (!await confirmBox(n === 1 ? t('תיבה אחת מסומנת באדום: מה שכתוב בה לא הובן ולא יישמר. לשמור את השאר?') : t('{n} תיבות מסומנות באדום: מה שכתוב בהן לא הובן ולא יישמר. לשמור את השאר?', { n }), t('שמירה'))) return;
      this.held.clear(); this.paint();
    }
    if (!this.changes) return this.stop();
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
        // on the beat it was written on, also in the middle of a long note or rest (msedit: <location>)
        const ev = d.events(staff, ed.m, 0);
        if (!ev) continue;
        const tick = Math.max(0, Math.min(Math.round(ed.at * 480), Math.max(0, ev.len - 1)));
        d.setChordSymbol(staff, ed.m, tick, txt);
      }
      // section names: rehearsal marks, at the start of their bar (in the score and in every part)
      for (const [mi, text] of marks) d.setSystemText(mi, 0, 'RehearsalMark', text);
      for (const g of gone) d.deleteMeasure(g);   // from the last one back: the numbers before it stay
      const { saveEdited } = await import('./importer.js');
      const res = await saveEdited(this.v.scoreId, d.save(), d.ops.slice());
      if (layout) store.updateMeta(this.v.scoreId, { chartLayout: layout });
      // (the bar written last, after the bars deleted before it)
      const L = this.inkOf(this.v.lastInk && this.v.lastInk.m);
      if (L && gone.length) { if (this.e.gone.has(L.m)) this.v.lastInk = null; else L.m = after(L.m); }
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
