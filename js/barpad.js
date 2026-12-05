// One bar, big, written by hand (as in StaffPad): a double tap on a bar (chord chart or Live) opens it on a large
// staff; notes written with the pencil turn into engraved notes after a short pause. One bar at a time, one
// voice, the top staff of the part shown. Nothing is engraved by MuseScore while writing (that is what keeps
// it quick): the pad draws its own plain notes, and the song file is written once, on Done.
//
// What the hand may write: note heads (hollow, filled, or a quick slanted dash), stems, flags and beams (eighths, sixteenths), a dot
// after a head, a sharp or flat before it, heads stacked into a chord, a quarter rest (a zigzag), a half or
// whole rest (a short thick dash on / under a line), an eighth rest (a small "7"). A tap on a note removes it.
import { h, toast, confirmBox, finePoints, penSurface } from './ui.js';
import * as store from './store.js';
import { t } from './i18n.js';
import { classify } from './ink.js';

const TICKS = { whole: 1920, half: 960, quarter: 480, eighth: 240, '16th': 120, '32nd': 60 };
const ticksOf = it => { const b = TICKS[it.type] || 480; return it.dots ? b * 1.5 : b; };
const REST_GLYPH = { whole: '\u{1D13B}', half: '\u{1D13C}', quarter: '\u{1D13D}', eighth: '\u{1D13E}', '16th': '\u{1D13F}', '32nd': '\u{1D140}' };
const bboxOf = pts => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const p of pts) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); } return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 }; };
const pathLen = pts => pts.reduce((a, p, i) => a + (i ? Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) : 0), 0);

// ---------------------------------------------------------------- strokes → notes and rests (geometry)
// strokes: [[{x, y, t}…]…], sp: the distance between two staff lines, y0: the top line.
// → { items: [{ x, rest, type, dots, heads: [{ hs, acc }] }], taps: [{x, y}] } (hs: half-spaces from the top line)
export function readNotes(strokes, sp, y0) {
  const S = strokes.filter(s => s.length).map(pts => { const b = bboxOf(pts); return { pts, b, L: pathLen(pts), used: false }; });
  const taps = [];
  const heads = [], stems = [], beams = [], dots = [], rests = [], slashes = [];
  const closed = s => Math.hypot(s.pts[0].x - s.pts.at(-1).x, s.pts[0].y - s.pts.at(-1).y) < 0.6 * Math.max(s.b.w, s.b.h, 1);
  const dense = s => s.L / Math.max(1, s.b.w + s.b.h);
  // the part of a stroke within `band` of one of its ends (top or bottom): its width and the ink in it
  const end = (s, top, band) => {
    const pts = s.pts.filter(p => (top ? p.y <= s.b.y0 + band : p.y >= s.b.y1 - band));
    if (pts.length < 2) return { w: 0, L: 0, cx: s.b.cx, cy: top ? s.b.y0 : s.b.y1 };
    const b = bboxOf(pts); return { w: b.w, L: pathLen(pts), cx: b.cx, cy: b.cy, b, pts };
  };
  for (const s of S) {
    const { w, h: hh } = s.b;
    if (Math.max(w, hh) < 0.45 * sp) { s.kind = 'dot'; dots.push(s); continue; }
    if (hh >= 2.1 * sp && w < 0.75 * hh) {
      // a quarter rest: a tall zigzag (the pen turns left and right), no head on it
      let turns = 0, dir = 0, run = 0;
      for (let i = 1; i < s.pts.length; i++) { const dx = s.pts[i].x - s.pts[i - 1].x; if (!dx) continue; const d = Math.sign(dx); if (d !== dir) { if (Math.abs(run) > 0.3 * sp) turns++; run = 0; dir = d; } run += dx; }
      if (Math.abs(run) > 0.3 * sp) turns++;
      const tp = end(s, true, 1.1 * sp), bt = end(s, false, 1.1 * sp);
      const blobTop = tp.w >= 0.7 * sp && tp.L >= 2.2 * sp, blobBot = bt.w >= 0.7 * sp && bt.L >= 2.2 * sp;
      // (a stem is thin in its middle; a zigzag is as wide there as at its ends)
      const mid = s.pts.filter(p => p.y > s.b.y0 + 0.3 * hh && p.y < s.b.y1 - 0.3 * hh);
      const midW = mid.length > 1 ? bboxOf(mid).w : 0;
      if (turns >= 3 && midW >= 0.45 * sp && hh < 4.4 * sp) { s.kind = 'rest'; rests.push({ x: s.b.cx, type: 'quarter' }); continue; }
      // a stem; the head may be drawn with it in one stroke (at the end with more ink), a flag at the other
      const x = mid.length ? mid.reduce((a, p) => a + p.x, 0) / mid.length : s.b.cx;
      const st = { s, x, y0: s.b.y0, y1: s.b.y1, flags: 0, beams: 0, heads: [] };
      const headAt = blobTop && (!blobBot || tp.L > bt.L) ? 'top' : blobBot ? 'bottom' : null;
      if (headAt) {
        const e = headAt === 'top' ? tp : bt;
        const hd = { x: e.cx, y: e.cy, filled: !(e.L / Math.max(1, e.b.w + e.b.h) <= 2.6 && e.b.w > 0.8 * sp), stem: st, inStem: true };
        heads.push(hd); st.heads.push(hd); st.headEnd = headAt;
      }
      const other = headAt === 'top' ? bt : headAt === 'bottom' ? tp : null;
      if (other && other.w >= 0.55 * sp) st.flags = 1;
      s.kind = 'stem'; stems.push(st); continue;
    }
    if (w >= 1.8 * sp && hh < 0.55 * w) { s.kind = 'bar'; beams.push(s); continue; }
    if (w >= 0.45 * sp && w <= 2.4 * sp && hh >= 0.35 * sp && hh <= 1.9 * sp && (closed(s) || dense(s) > 2.2)) {
      s.kind = 'head'; heads.push({ x: s.b.cx, y: s.b.cy, filled: !(closed(s) && dense(s) <= 2.7), s }); continue;
    }
    // a quick slanted dash: the filled head of fast handwriting (a short straight stroke, neither flat nor upright)
    const diag = Math.hypot(w, hh);
    if (diag >= 0.5 * sp && diag <= 1.9 * sp && s.L / diag < 1.25 && hh >= 0.3 * w && hh <= 3.2 * w) { s.kind = 'slash'; slashes.push(s); continue; }
    s.kind = 'other';
  }
  // heads on stems (a stem takes every head near its line, at either end or along it: a chord)
  for (const hd of heads) {
    if (hd.stem) continue;
    let best = null, bd = 1.3 * sp;
    for (const st of stems) { if (hd.y < st.y0 - 0.9 * sp || hd.y > st.y1 + 0.9 * sp) continue; const d = Math.abs(hd.x - st.x); if (d < bd) { bd = d; best = st; } }
    if (best) { hd.stem = best; best.heads.push(hd); }
  }
  // the slanted dashes: on a stem that has no head yet, the one at its end is the head (the one at the other
  // end, if there is one, a flag); on a stem that has its head, a dash at the free end is a flag; with no stem
  // near, a head alone (a quarter)
  const asHead = (s, st) => { const hd = { x: s.b.cx, y: s.b.cy, filled: true, s, stem: st || null }; heads.push(hd); if (st) st.heads.push(hd); s.kind = 'head'; };
  const nearEnd = (s, st) => Math.abs(s.b.cx - st.x) < 1.1 * sp && Math.min(Math.abs(s.b.cy - st.y0), Math.abs(s.b.cy - st.y1)) < 1.1 * sp;
  const along = (s, st) => Math.abs(s.b.cx - st.x) < 1.1 * sp && s.b.cy > st.y0 - 0.9 * sp && s.b.cy < st.y1 + 0.9 * sp;
  for (const st of stems) {
    const mine = slashes.filter(s => s.kind === 'slash' && along(s, st));
    if (!mine.length) continue;
    const top = s => Math.abs(s.b.cy - st.y0) < Math.abs(s.b.cy - st.y1);
    let headTop;
    if (st.heads.length) { const my = st.heads.reduce((a, q) => a + q.y, 0) / st.heads.length; headTop = Math.abs(my - st.y0) < Math.abs(my - st.y1); }
    else {
      // the head: the dash that stays at the stem's end (a flag starts there and hangs along the stem)
      const ends = mine.filter(s => nearEnd(s, st)); if (!ends.length) continue;
      const hang = s => (top(s) ? s.b.y1 - st.y0 : st.y1 - s.b.y0);
      ends.sort((a, b) => hang(a) - hang(b));
      headTop = top(ends[0]); asHead(ends[0], st);
    }
    // the others: at the far end a flag (sorted out below), anywhere else one more note of the chord
    for (const s of mine) { if (s.kind !== 'slash') continue; if (nearEnd(s, st) && top(s) !== headTop) s.kind = 'other'; else asHead(s, st); }
  }
  for (const s of slashes) if (s.kind === 'slash') asHead(s, null);
  // which end of a stem is free (flags and beams go there)
  const freeEnd = st => { if (st.headEnd) return st.headEnd === 'top' ? st.y1 : st.y0; const ys = st.heads.map(x => x.y); if (!ys.length) return st.y0; const my = ys.reduce((a, b) => a + b, 0) / ys.length; return Math.abs(my - st.y0) < Math.abs(my - st.y1) ? st.y1 : st.y0; };
  for (const b of beams) {
    const on = stems.filter(st => st.x >= b.b.x0 - 0.6 * sp && st.x <= b.b.x1 + 0.6 * sp && Math.abs(freeEnd(st) - b.b.cy) < 1.6 * sp);
    if (on.length >= 2) { b.kind = 'beam'; on.forEach(st => st.beams++); }
  }
  const leftover = S.filter(s => s.kind === 'other' || s.kind === 'bar');
  for (const s of leftover) {
    // a flag: a short stroke that starts at the free end of a stem
    const st = stems.find(q => q.heads.length && Math.abs(freeEnd(q) - (Math.abs(s.b.y0 - freeEnd(q)) < Math.abs(s.b.y1 - freeEnd(q)) ? s.b.y0 : s.b.y1)) < 0.9 * sp && s.b.x0 > q.x - 0.7 * sp && s.b.x0 < q.x + 0.9 * sp && s.b.w < 2.4 * sp);
    if (st && s.kind === 'other') { st.flags++; s.kind = 'flag'; continue; }
    // a sharp or a flat: left of a head, at its height
    const hd = heads.find(q => s.b.cx < q.x - 0.5 * sp && s.b.cx > q.x - 3 * sp && s.b.y1 > q.y - 1.2 * sp && s.b.y0 < q.y + 1.2 * sp);
    if (hd) { (hd.accInk ||= []).push(s); s.kind = 'acc'; continue; }
    // a short thick dash: whole rest (hangs under the second line) or half rest (sits on the middle line)
    if (s.b.w >= 0.6 * sp && s.b.w < 2.4 * sp && s.b.h < 0.6 * sp) { const hs = (s.b.cy - y0) / (sp / 2); rests.push({ x: s.b.cx, type: hs < 3.3 ? 'whole' : 'half' }); s.kind = 'rest'; continue; }
    // a small hook standing alone: an eighth rest
    if (s.b.h >= 0.8 * sp && s.b.h <= 2.4 * sp && s.b.w >= 0.4 * sp && s.b.w <= 1.8 * sp) { rests.push({ x: s.b.cx, type: 'eighth' }); s.kind = 'rest'; }
  }
  for (const hd of heads) if (hd.accInk) {
    const r = classify(hd.accInk.map(s => s.pts)).filter(c => c.ch === '#' || c.ch === 'b');
    hd.acc = hd.accInk.length >= 3 ? '#' : r.length ? r[0].ch : null;
  }
  // notes: the heads of one stem, or heads without a stem that stand over each other
  const items = [];
  const hsOf = y => Math.max(-10, Math.min(18, Math.round((y - y0) / (sp / 2))));
  const group = (hds, st) => {
    const filled = hds.some(q => q.filled);
    const n = st ? Math.max(st.flags, st.beams) : 0;
    const type = !st ? (filled ? 'quarter' : 'whole') : !filled ? 'half' : n >= 2 ? '16th' : n === 1 ? 'eighth' : 'quarter';
    const x = hds.reduce((a, q) => a + q.x, 0) / hds.length;
    const dot = dots.find(d => !d.used && d.b.cx > x + 0.4 * sp && d.b.cx < x + 2.4 * sp && hds.some(q => Math.abs(d.b.cy - q.y) < 0.9 * sp));
    if (dot) dot.used = true;
    const seen = new Set(); const out = [];
    for (const q of hds) { const hs = hsOf(q.y); if (!seen.has(hs)) { seen.add(hs); out.push({ hs, acc: q.acc || null }); } }
    items.push({ x, rest: false, type, dots: dot ? 1 : 0, heads: out });
  };
  for (const st of stems) if (st.heads.length) group(st.heads, st);
  const free = heads.filter(q => !q.stem).sort((a, b) => a.x - b.x);
  for (let i = 0; i < free.length;) { let j = i + 1; while (j < free.length && free[j].x - free[i].x < 0.8 * sp) j++; group(free.slice(i, j), null); i = j; }
  for (const r of rests) items.push({ x: r.x, rest: true, type: r.type, dots: 0, heads: [] });
  for (const d of dots) if (!d.used) taps.push({ x: d.b.cx, y: d.b.cy });
  items.sort((a, b) => a.x - b.x);
  return { items, taps };
}

// ---------------------------------------------------------------- the pad
// hit: { m, staff? (in Live: the place of the staff tapped among the staves of its line), nStaves? }
export function openBarPad(v, hit) { const p = new BarPad(v, hit); p.open(); return p; }

class BarPad {
  constructor(v, hit) { this.v = v; this.e = v.engine; this.hit0 = hit; this.mi = hit.m; this.mode = v.mode; this.items = []; this.undo = []; this.strokes = []; this.cur = null; this.timer = 0; this.ready = false; this.dirty = false; }
  get penOnly() { try { return localStorage.getItem('inkPenOnly') === '1'; } catch { return false; } }

  open() {
    this.note = h('span', { class: 'bp-note' }, t('טוען…'));
    this.staffC = h('canvas', { class: 'bp-staff' }); this.inkC = h('canvas', { class: 'bp-ink' });
    this.undoB = h('button', { class: 'btn ghost', disabled: true, title: t('ביטול הפעולה האחרונה'), onclick: () => this.back() }, '↶');
    this.doneB = h('button', { class: 'btn labeled primary', onclick: () => this.done() }, t('סיום'));
    this.el = h('div', { class: 'barpad', dir: 'auto' },
      h('div', { class: 'bp-head' },
        h('button', { class: 'btn labeled', onclick: () => this.cancel() }, t('ביטול')),
        h('b', { class: 'bp-title' }, t('תיבה {m}', { m: this.mi + 1 })), this.note,
        this.undoB,
        h('button', { class: 'btn labeled', onclick: () => this.change(() => { this.items = []; }) }, t('ריקון')),
        this.doneB),
      h('div', { class: 'bp-stage' }, this.staffC, this.inkC),
      h('p', { class: 'bp-hint' }, t('כותבים תווים בעיפרון: ראש (מלא, חלול, או קו קצר באלכסון), קו, דגל או קורה, נקודה, ♯ או ♭ לפני הראש. שתיקות: זיגזג (רבע), קו עבה קצר וישר (חצי / שלם), "7" קטן (שמינית). נגיעה בתו מוחקת אותו.')));
    this.v.el.append(this.el);
    for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click', 'contextmenu']) this.el.addEventListener(ev, e => { e.stopPropagation(); if (ev === 'contextmenu') e.preventDefault(); });
    penSurface(this.inkC);
    this.inkC.addEventListener('pointerdown', e => this.down(e));
    this.inkC.addEventListener('pointermove', e => this.move(e));
    this.inkC.addEventListener('pointerup', e => this.up(e));
    this.inkC.addEventListener('pointercancel', e => this.up(e));
    this.ro = new ResizeObserver(() => this.size()); this.ro.observe(this.staffC.parentElement);
    this.size();
    this.load().catch(err => { console.error(err); toast(t('התיבה לא נפתחה: {msg}', { msg: err.message || err }), 6000); this.close(); });
  }
  close() { clearTimeout(this.timer); if (this.ro) this.ro.disconnect(); this.el.remove(); this.v.pad = null; }
  async cancel() { if (this.dirty && !await confirmBox(t('לצאת בלי לשמור את מה שנכתב בתיבה?'), t('יציאה בלי שמירה'), true)) return; this.close(); }

  // the song's MuseScore file (made from its MusicXML when it has none), the staff, the bar as it is now
  async load() {
    const s = this.v.score; const ver = s.version;
    const { MsDoc, tpcAlter } = await import('./msedit.js');
    const hit = await import('./staffhit.js');
    let bytes;
    if (ver.mscz) bytes = new Uint8Array(await store.blobBuffer(ver.mscz.key));
    else { const { xmlToEditable } = await import('./live.js'); bytes = await xmlToEditable(await store.loadXml(s), { title: s.title, composer: s.composer }); }
    const d = this.d = await MsDoc.open(bytes); this.hit = hit; this.tpcAlter = tpcAlter;
    const pn = this.v.partName;
    const nk = x => (x || '').normalize('NFC').replace(/♭/g, 'b').replace(/♯/g, '#').replace(/\s+/g, '').toLowerCase();
    const c = this.e.chart;
    if (c) {
      // the chart: the part shown (one part picked), else the part the chords are on: its top staff
      let idx = pn && !pn.includes(' + ') ? c.parts.findIndex(p => nk(p.name) === nk(pn)) : -1;
      if (idx < 0) idx = Math.max(0, c.parts.findIndex(p => p.id === c.src));
      const pEl = d.main.parts[idx] || d.main.parts[0];
      this.staff = d.main.ids.get(pEl.querySelector(':scope > Staff'));
    } else {
      // Live: the staff that was tapped, among the staves on screen (the parts shown; top staves only when
      // the keyboard is shown with its treble staff alone)
      // (the parts by their place in the song, as Live itself knows them: a part's name in the file can differ)
      const sel = this.e.selectedParts ? this.e.selectedParts() : null;
      let shown = [];
      (this.e.parts || []).forEach((ep, i) => {
        if (sel && !sel.includes(ep.id)) return;
        const p = d.main.parts[i]; if (!p) return;
        const ids = [...p.children].filter(x => x.tagName === 'Staff').map(x => d.main.ids.get(x));
        shown.push(...(this.v.treble ? ids.slice(0, 1) : ids));
      });
      if (!shown.length) shown = d.staves().map(x => x.id);
      // (staves hidden on that line because they are empty: fewer on screen than in the file, the top one is taken)
      this.staff = shown.length === this.hit0.nStaves ? shown[this.hit0.staff] || shown[0] : shown[0];
    }
    const info = d.staves().find(x => x.id === this.staff) || {};
    this.label = info.label || '';
    if (info.drums) throw new Error(t('כתיבה ביד עוד לא עובדת בתופים'));
    const ev = d.events(this.staff, this.mi, 0);
    if (!ev) throw new Error(t('התיבה לא נמצאה בקובץ'));
    const v2 = d.events(this.staff, this.mi, 1);
    this.len = ev.len; this.key = hit.writtenKey(d, this.staff, ev.key); this.clef = d.clefAt(this.staff, this.mi, 0);
    this.timesig = d.context(this.staff, this.mi).timesig;
    this.locked = ev.complex === 'tuplet' || (v2 && v2.events.some(x => !x.rest)) || ev.events.some(x => x.grace || x.slash || !(x.rest || TICKS[x.type]) || x.dots > 1);
    this.orig = [];
    if (!this.locked) for (const x of ev.events) {
      if (x.rest) { if (x.type !== 'measure') this.orig.push({ rest: true, type: x.type, dots: x.dots, heads: [] }); continue; }
      this.orig.push({ rest: false, type: x.type, dots: x.dots, heads: x.notes.map(n => {
        const w = hit.toWritten(d, this.staff, n.pitch, n.tpc); const hs = d.staffLineOf(this.staff, this.mi, x.tick, w.pitch, w.tpc);
        const nat = d.noteOnStaff(this.staff, this.mi, x.tick, hs, this.key);
        const al = tpcAlter(w.tpc);
        return { hs, acc: w.tpc === nat.tpc ? null : al > 0 ? '#' : al < 0 ? 'b' : 'n', pitch: n.pitch, tpc: n.tpc };
      }) });
    }
    // rests at the end are only what is left of the bar: room to write in
    while (this.orig.length && this.orig.at(-1).rest) this.orig.pop();
    this.items = this.orig.map(x => ({ ...x, heads: x.heads.map(q => ({ ...q })) }));
    this.ready = true;
    const other = this.mode === 'live' && (this.v.semis || (this.e.readKey && this.e.readKey()));
    this.note.textContent = (info.label || '') + (other ? ' · ' + t('כאן בטון הכתוב בקובץ') : '') + (this.locked ? ' · ' + t('בתיבה יש שלשות, קול שני או סלאשים: כאן אפשר רק לראות אותה') : '');
    if (this.locked) this.doneB.disabled = true;
    this.draw();
  }

  // ---------------------------------------------------------------- drawing (the pad's own plain notes)
  size() {
    const box = this.staffC.parentElement.getBoundingClientRect(); const dpr = window.devicePixelRatio || 1;
    this.W = box.width; this.H = box.height;
    for (const c of [this.staffC, this.inkC]) { c.width = Math.round(box.width * dpr); c.height = Math.round(box.height * dpr); c.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0); }
    this.sp = Math.max(12, Math.min(this.H / 13, this.W / 22));
    this.y0 = this.H / 2 - 2 * this.sp;
    this.xa = 5.6 * this.sp; this.xb = this.W - 1.2 * this.sp;
    this.draw(); this.paintInk();
  }
  // where each note stands: by its place in time, short notes given a little more room than their length
  place() {
    const wt = tk => 0.9 + tk / 480 * 0.7;
    const used = this.items.reduce((a, it) => a + ticksOf(it), 0);
    const all = this.items.reduce((a, it) => a + wt(ticksOf(it)), 0) + (this.len > used ? wt(this.len - used) : 0);
    let tick = 0, w = 0;
    for (const it of this.items) { it.tick = tick; it.px = this.xa + 1.4 * this.sp + (w / (all || 1)) * (this.xb - this.xa - 2.4 * this.sp); tick += ticksOf(it); w += wt(ticksOf(it)); }
    return tick;
  }
  draw() {
    const c = this.staffC.getContext('2d'); const { sp, y0 } = this; if (!c || !sp) return;
    const ink = getComputedStyle(this.el).color || '#111';
    c.clearRect(0, 0, this.W, this.H); c.strokeStyle = ink; c.fillStyle = ink; c.lineCap = 'round';
    c.lineWidth = Math.max(1, sp * 0.07);
    for (let i = 0; i < 5; i++) { c.beginPath(); c.moveTo(sp * 0.6, y0 + i * sp); c.lineTo(this.W - sp * 0.6, y0 + i * sp); c.stroke(); }
    c.lineWidth = Math.max(1.5, sp * 0.12);
    for (const x of [sp * 0.6, this.W - sp * 0.6]) { c.beginPath(); c.moveTo(x, y0); c.lineTo(x, y0 + 4 * sp); c.stroke(); }
    if (!this.ready) return;
    c.textBaseline = 'middle'; c.textAlign = 'center';
    const clef = /^F/.test(this.clef) ? '\u{1D122}' : /^C/.test(this.clef) ? '\u{1D121}' : '\u{1D11E}';
    c.font = `${sp * 3.6}px "Apple Symbols", "Noto Music", "Segoe UI Symbol", serif`;
    c.fillText(clef, sp * 2, y0 + (/^F/.test(this.clef) ? 1.6 : 2.3) * sp);
    c.font = `600 ${sp * 1.9}px Georgia, serif`;
    const [n, dd] = String(this.timesig || '4/4').split('/'); c.fillText(n, sp * 4.4, y0 + sp); c.fillText(dd, sp * 4.4, y0 + 3 * sp);
    if (this.key) { c.font = `${sp * 0.95}px -apple-system, sans-serif`; c.fillText(Math.abs(this.key) + (this.key > 0 ? '♯' : '♭'), sp * 2, y0 - 1.6 * sp); }
    this.place();
    for (const it of this.items) {
      const x = it.px;
      if (it.rest) { c.font = `${sp * 3}px "Apple Symbols", "Noto Music", "Segoe UI Symbol", serif`; c.fillText(REST_GLYPH[it.type] || '\u{1D13D}', x, y0 + 2 * sp); if (it.dots) { c.beginPath(); c.arc(x + sp, y0 + 1.5 * sp, sp * 0.16, 0, 7); c.fill(); } continue; }
      const hss = it.heads.map(q => q.hs); const lo = Math.max(...hss), hi = Math.min(...hss);
      c.lineWidth = Math.max(1, sp * 0.09);
      for (let l = 10; l <= lo; l += 2) { c.beginPath(); c.moveTo(x - sp, y0 + l * sp / 2); c.lineTo(x + sp, y0 + l * sp / 2); c.stroke(); }
      for (let l = -2; l >= hi; l -= 2) { c.beginPath(); c.moveTo(x - sp, y0 + l * sp / 2); c.lineTo(x + sp, y0 + l * sp / 2); c.stroke(); }
      const hollow = it.type === 'whole' || it.type === 'half';
      for (const q of it.heads) {
        const y = y0 + q.hs * sp / 2;
        c.beginPath(); c.ellipse(x, y, sp * 0.62, sp * 0.44, -0.35, 0, Math.PI * 2);
        if (hollow) { c.lineWidth = sp * 0.16; c.stroke(); } else c.fill();
        if (q.acc) { c.font = `${sp * 1.5}px -apple-system, "Apple Symbols", sans-serif`; c.fillText(q.acc === '#' ? '♯' : q.acc === 'b' ? '♭' : '♮', x - sp * 1.35, y); }
        if (it.dots) { c.beginPath(); c.arc(x + sp * 1.05, y - (q.hs % 2 === 0 ? sp * 0.25 : 0), sp * 0.15, 0, 7); c.fill(); }
      }
      if (it.type === 'whole') continue;
      const up = (lo + hi) / 2 > 4; const sx = x + (up ? 0.56 : -0.56) * sp;
      const ya = y0 + (up ? lo : hi) * sp / 2, yb = y0 + (up ? hi : lo) * sp / 2 + (up ? -3.3 : 3.3) * sp;
      c.lineWidth = Math.max(1.2, sp * 0.11); c.beginPath(); c.moveTo(sx, ya); c.lineTo(sx, yb); c.stroke();
      const flags = it.type === 'eighth' ? 1 : it.type === '16th' ? 2 : it.type === '32nd' ? 3 : 0;
      for (let k = 0; k < flags; k++) { const fy = yb + (up ? 1 : -1) * k * sp * 0.75; c.lineWidth = sp * 0.16; c.beginPath(); c.moveTo(sx, fy); c.quadraticCurveTo(sx + sp * 1.1, fy + (up ? 0.6 : -0.6) * sp, sx + sp * 0.8, fy + (up ? 1.7 : -1.7) * sp); c.stroke(); }
    }
    this.undoB.disabled = !this.undo.length;
  }
  paintInk() { const c = this.inkC.getContext('2d'); c.clearRect(0, 0, this.W, this.H); for (const s of this.strokes) for (let i = 1; i < s.length; i++) this.seg(s[i - 1], s[i]); }
  seg(a, b) { const c = this.inkC.getContext('2d'); c.strokeStyle = getComputedStyle(this.el).getPropertyValue('--accent').trim() || '#0a84ff'; c.lineWidth = Math.max(2.5, this.sp * 0.16); c.lineCap = 'round'; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke(); }

  // ---------------------------------------------------------------- ink (only the new piece of line is drawn)
  pt(e) { const r = this.inkC.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top, t: e.timeStamp }; }
  down(e) {
    if (!this.ready || this.locked) return;
    if (e.pointerType !== 'pen' && this.penOnly) return;
    if (this.cur) {
      // the pencil after a hand that touched first: the hand's line goes, the pencil writes
      if (e.pointerType === 'pen' && !this.cur.pen) { this.strokes = this.strokes.filter(x => x !== this.cur); this.cur = null; this.paintInk(); }
      // a stroke whose lifting never came (Safari loses one now and then): it ended
      else if (this.cur.id === e.pointerId || this.cur.pen === (e.pointerType === 'pen')) this.cur = null;
      else return;
    }
    clearTimeout(this.timer);
    try { this.inkC.setPointerCapture(e.pointerId); } catch { /* (no capture for this pointer: fine) */ }
    this.cur = [this.pt(e)]; this.cur.id = e.pointerId; this.cur.pen = e.pointerType === 'pen'; this.strokes.push(this.cur);
  }
  move(e) {
    if (!this.cur || e.pointerId !== this.cur.id) return;
    for (const x of finePoints(e)) { const p = this.pt(x); this.seg(this.cur.at(-1), p); this.cur.push(p); }
  }
  up(e) {
    if (!this.cur || e.pointerId !== this.cur.id) return;
    const s = this.cur; this.cur = null;
    if (s.length === 1) this.seg(s[0], { x: s[0].x + 0.1, y: s[0].y });
    this.timer = setTimeout(() => this.read(), s.pen ? 700 : 950);
  }

  // what was written → notes, put into the bar where they were written (after, between or on the notes there)
  read() {
    const strokes = this.strokes; this.strokes = []; this.paintInk();
    if (!strokes.length) return;
    const { sp, y0 } = this;
    const { items, taps } = readNotes(strokes, sp, y0);
    this.place();
    const next = this.items.map(x => ({ ...x, heads: x.heads.map(q => ({ ...q })) }));
    let did = false;
    // a tap on a note takes it out (only when nothing else was written with it)
    if (!items.length) for (const tp of taps) {
      const k = next.findIndex(it => Math.abs(it.px - tp.x) < 0.9 * sp && (it.rest ? Math.abs(tp.y - (y0 + 2 * sp)) < 1.8 * sp : it.heads.some(q => Math.abs(y0 + q.hs * sp / 2 - tp.y) < 0.8 * sp)));
      if (k < 0) continue;
      const it = next[k]; const hi = it.rest ? -1 : it.heads.findIndex(q => Math.abs(y0 + q.hs * sp / 2 - tp.y) < 0.8 * sp);
      if (it.rest || it.heads.length === 1) next.splice(k, 1); else it.heads.splice(hi, 1);
      did = true;
    }
    for (const it of items) {
      // a bare head over a note that is there: one more note of that chord
      const on = !it.rest && (it.type === 'quarter' || it.type === 'whole') && it.dots === 0 ? next.find(x => !x.rest && x.px != null && Math.abs(x.px - it.x) < 0.9 * sp) : null;
      if (on) { for (const q of it.heads) if (!on.heads.some(z => z.hs === q.hs)) on.heads.push(q); did = true; continue; }
      const k = next.findIndex(x => x.px != null && x.px > it.x);
      const fresh = { rest: it.rest, type: it.type, dots: it.dots, heads: it.heads };
      if (k < 0) next.push(fresh); else next.splice(k, 0, fresh);
      did = true;
    }
    if (!did) return toast(t('לא זיהיתי תו. ראש התו צריך להיות עיגול קטן על קו או ברווח'));
    const total = next.reduce((a, x) => a + ticksOf(x), 0);
    if (total > this.len) return toast(t('אין מקום בתיבה לתו הזה ({n} רבעים בתיבה)', { n: +(this.len / 480).toFixed(2) }));
    this.change(() => { this.items = next; });
  }
  change(fn) { if (!this.ready || this.locked) return; this.undo.push(JSON.stringify(this.items)); fn(); this.dirty = true; this.draw(); }
  back() { const u = this.undo.pop(); if (u == null) return; this.items = JSON.parse(u); this.draw(); }

  // ---------------------------------------------------------------- into the song file (once, on Done)
  async done() {
    if (!this.ready || this.busy) return;
    const same = JSON.stringify(this.items.map(x => [x.rest, x.type, x.dots, x.heads.map(q => [q.hs, q.acc])])) === JSON.stringify(this.orig.map(x => [x.rest, x.type, x.dots, x.heads.map(q => [q.hs, q.acc])]));
    if (same || this.locked) return this.close();
    const s = this.v.score;
    if (!s.version.mscz && !await confirmBox(t('השיר יישמר כקובץ MuseScore, והתווים (גם ה-PDF והתפקידים) ייכתבו מחדש ב-MuseScore שבאייפד. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.'), t('שמירה'))) return;
    this.busy = true; this.doneB.disabled = true; this.note.textContent = t('שומר…');
    try {
      const d = this.d; const st = this.staff; const m = this.mi;
      // the chord symbols of the bar are kept: the bar is emptied and written again, then they go back
      const chords = d.chordSymbols(st, m);
      d.clear([st], m, m);
      let a = { staff: st, m, voice: 0, i: 0 };
      for (const it of this.items) {
        if (!a || a.m !== m) break;
        const notes = it.rest ? null : it.heads.map(q => {
          let w = d.noteOnStaff(st, m, 0, q.hs, this.key);
          if (q.acc) { const n0 = d.noteOnStaff(st, m, 0, q.hs, 0); const al = q.acc === '#' ? 1 : q.acc === 'b' ? -1 : 0; w = { pitch: n0.pitch + al, tpc: n0.tpc + 7 * al }; }
          const cn = this.hit.toConcert(d, st, w.pitch, w.tpc); return [cn.pitch, cn.tpc];
        });
        a = d.enter(a, { type: it.type, dots: it.dots, notes, rest: it.rest });
      }
      // (never a silent miss: what was written must be in the bar now)
      const wrote = d.events(st, m, 0).events.filter(x => !x.rest).length;
      if (this.items.some(x => !x.rest) && !wrote) throw new Error(t('התווים לא נכתבו לתיבה'));
      const starts = d.events(st, m, 0).events.filter(x => !x.grace).map(x => x.tick);
      const used = new Set();
      for (const ch of chords) {
        const tick = starts.reduce((b, x) => (Math.abs(x - ch.tick) < Math.abs(b - ch.tick) ? x : b), starts[0] || 0);
        if (used.has(tick)) continue; used.add(tick);
        d.setChordSymbol(st, m, tick, ch.text);
      }
      const { saveEdited } = await import('./importer.js');
      const res = await saveEdited(this.v.scoreId, d.save(), d.ops ? d.ops.slice() : []);
      toast(res.status === 'same' ? t('אין שינוי בקובץ') : t('נשמר ב"{staff}", תיבה {m}: גרסה {v}', { staff: this.label || '', m: m + 1, v: this.v.score.version.v }), 4000);
      const mode = this.mode; const v = this.v;
      this.close();
      if (mode === 'chords' || mode === 'live') store.updateMeta(v.scoreId, { view: mode });   // back to the view the bar was opened from, now and when the song is opened again
      await v.loadSong({});
      if (v.mode !== mode) await v.setMode(mode);
      await v.startEdit(true);   // the bar was opened from edit mode: still in it
    } catch (err) {
      console.error(err); this.busy = false; this.doneB.disabled = false; this.note.textContent = '';
      toast(t('השמירה נכשלה: {msg}', { msg: err.message || err }), 6000);
    }
  }
}
