// Bars under the finger, the same in Live and in the chord chart: a long press selects a bar, dragging on
// selects more, and letting go opens what can be done with them (slashes, one line, transpose, copy, delete).
// A double tap on a bar opens it big to write its notes by hand (barpad.js). A single tap still turns the
// page: on a bar it waits a moment for a second tap. Off in performance mode, for a guest, while editing.
import { h, toast, sheet, confirmBox } from './ui.js';
import * as store from './store.js';
import { t } from './i18n.js';

const HOLD = 500, DOUBLE = 320, WAIT = 260;
const STEP = [0, 2, 4, 5, 7, 9, 11];
const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'], FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
// "Bbm7/F" a few semitones away (flats stay flats, sharps stay sharps)
export function shiftChord(text, semis) {
  return String(text).replace(/(^|\/)([A-G])([b#♭♯]?)/g, (all, pre, L, acc) => {
    const a = /[#♯]/.test(acc) ? 1 : acc ? -1 : 0;
    const pc = (((STEP['CDEFGAB'.indexOf(L)] + a + semis) % 12) + 12) % 12;
    return pre + (a > 0 ? SHARP : FLAT)[pc];
  });
}

export class BarGestures {
  constructor(v) { this.v = v; this.sel = null; this.timer = 0; this.fired = false; this.first = null; this.clip = null; this.hit = null; }
  // only in edit mode (the pencil at the top): in the chart that is the chord writer, in Live the edit bar
  ok() {
    const v = this.v; const e = v.engine;
    const on = v.mode === 'chords' ? !!(e && e.writer) : v.mode === 'live' ? !!v.editing : false;
    return on && !v.perform && !v.locked && !store.state.guest && !v.noteEd && !(v.annot && v.annot.editing) && !v.pad && !!e.barAt && !e.edit;
  }
  off() { clearTimeout(this.timer); this.timer = 0; }
  down(e) {
    this.off(); this.fired = false; this.hit = null;
    if (!e.isPrimary || !this.ok() || e.target.closest('button, a, input, select')) return;
    const hit = this.hit = this.v.engine.barAt(e.clientX, e.clientY);
    if (this.sel) this.select(null);
    if (!hit) return;
    this.sx = e.clientX; this.sy = e.clientY;
    this.timer = setTimeout(() => { this.timer = 0; if (!this.ok()) return; if (hit.mm) { this.hit = null; this.openBars(); return; } this.fired = true; this.anchor = hit.m; this.select([hit.m, hit.m]); if (this.first) { clearTimeout(this.first.timer); this.first = null; } }, HOLD);
  }
  move(e) {
    if (this.timer && Math.hypot(e.clientX - this.sx, e.clientY - this.sy) > 10) this.off();
    if (!this.fired) return;
    const hit = this.v.engine.barAt(e.clientX, e.clientY);
    if (hit) this.select([Math.min(this.anchor, hit.m), Math.max(this.anchor, hit.m)]);
  }
  // → true: this release was the end of a long press (nothing else happens with it)
  up() { this.off(); if (!this.fired) return false; this.fired = false; if (this.sel) this.menu(); return true; }
  cancel() { this.off(); if (this.fired) { this.fired = false; this.select(null); } }
  // a tap that did not move → true: taken here (act, the viewer's own tap, runs a moment later unless a second tap comes)
  tap(e, act) {
    if (!this.ok() || !this.hit) return false;
    const hit = this.hit;
    if (this.clip) { this.paste(hit.m); return true; }
    const f = this.first;
    if (f && Date.now() - f.t < DOUBLE && Math.hypot(e.clientX - f.x, e.clientY - f.y) < 32) { clearTimeout(f.timer); this.first = null; if (hit.mm) this.openBars(); else this.openPad(hit); return true; }
    if (f) { clearTimeout(f.timer); f.act(); }
    this.first = { t: Date.now(), x: e.clientX, y: e.clientY, act, timer: setTimeout(() => { this.first = null; act(); }, WAIT) };
    return true;
  }
  // a multi-measure rest was touched: the song's long rests open into bars, so the bar meant can be picked
  async openBars() {
    const v = this.v;
    store.updateMeta(v.scoreId, { openBars: true });
    toast(t('השתיקות הארוכות נפתחו לתיבות. עכשיו אפשר לבחור תיבה'), 4500);
    await v.setMode('live');
  }
  select(r) { this.sel = r; const e = this.v.engine; if (e && e.markSel) e.markSel(r); }
  // what the chord writer holds and has not saved (chords, section names, layout, deleted bars) goes into the
  // file first: the next step writes the file itself. → false: the player said no
  async settle() {
    const w = this.v.engine && this.v.engine.writer;
    if (!w || !w.changes) return true;
    if (!await confirmBox(t('קודם נשמרים השינויים שעוד לא נשמרו (אקורדים, שמות חלקים, פריסה). להמשיך?'), t('שמירה'))) return false;
    await w.save();
    await this.v.startEdit(true);
    return !(this.v.engine.writer && this.v.engine.writer.changes);
  }
  async openPad(hit) {
    if (!await this.settle()) return;
    const { openBarPad } = await import('./barpad.js');
    this.v.pad = openBarPad(this.v, hit);
  }

  // ---------------------------------------------------------------- what to do with the bars picked
  menu() {
    const [m0, m1] = this.sel; const n = m1 - m0 + 1; const v = this.v;
    const w = v.mode === 'chords' ? v.engine.writer : null;
    let sh; let acted = false;
    const go = fn => () => { acted = true; sh.close(); fn(); };
    const tr = s => go(() => this.transpose(m0, m1, s));
    let layout = null;
    if (w) {
      // the chart: where its lines break, how many bars in a line, the name of the section that starts here
      const rows = v.engine.rows; const ri = rows.findIndex(r => r.some(m => m.i === m0));
      const first = ri >= 0 && rows[ri][0].i === m0;
      const name = (v.engine.bars()[m0] || {}).rehearsal || '';
      const L = v.engine.layoutEdit;
      const mark = x => go(() => { this.select(null); w.setMark(m0, x); });
      layout = [
        h('div', { class: 'row' },
          first && ri === 0 ? null : first ? h('button', { class: 'btn labeled', onclick: go(() => { this.select(null); w.layChange(l => { l.brk[m0] = 0; }); }) }, t('חיבור לשורה הקודמת'))
            : h('button', { class: 'btn labeled', onclick: go(() => { this.select(null); w.layChange(l => { l.brk[m0] = 1; }); }) }, t('שורה חדשה מכאן')),
          h('span', { class: 'cc-per' },
            h('button', { class: 'btn ghost', disabled: L.per <= 2, 'aria-label': t('פחות תיבות בשורה'), onclick: go(() => { this.select(null); w.setPer(L.per - 1); }) }, '−'),
            h('span', {}, t('{n} בשורה', { n: L.per })),
            h('button', { class: 'btn ghost', disabled: L.per >= 8, 'aria-label': t('יותר תיבות בשורה'), onclick: go(() => { this.select(null); w.setPer(L.per + 1); }) }, '+'))),
        h('h4', {}, t('שם החלק שמתחיל כאן')),
        h('div', { class: 'chips', dir: 'ltr' },
          ...['Intro', 'A', 'B', 'C', 'Verse', 'Pre', 'Chorus', 'Bridge', 'Solo', 'Outro'].map(x => h('button', { class: 'chip' + (x === name ? ' on' : ''), onclick: mark(x) }, x)),
          h('button', { class: 'chip add', onclick: go(async () => { this.select(null); const { promptBox } = await import('./ui.js'); const val = await promptBox(t('שם החלק בתיבה {m}', { m: m0 + 1 }), name, 'Intro, A, Verse, Chorus, בית, פזמון'); if (val != null) w.setMark(m0, val.trim()); }) }, t('שם אחר…')),
          name ? h('button', { class: 'chip', onclick: mark('') }, t('בלי שם')) : null),
        h('h4', {}, t('התווים')),
      ];
    }
    const body = h('div', { class: 'cc-barmenu' },
      this.clip ? h('button', { class: 'btn labeled big primary', onclick: go(() => this.paste(m0)) }, t('הדבקה כאן')) : null,
      ...(layout || []),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn labeled', onclick: go(() => this.slashes(m0, m1)) }, t('מילוי בסלאשים')),
        h('button', { class: 'btn labeled', onclick: go(() => this.lock(m0, m1)) }, t('נעילה בשורה אחת')),
        h('button', { class: 'btn labeled', onclick: go(() => this.repeat(m0, m1)) }, t('סימני חזרה')),
        h('button', { class: 'btn labeled', onclick: go(() => { this.clip = { m0, m1 }; this.select(null); toast(t('הועתק. געו בתיבה שממנה להדביק'), 5000); }) }, t('העתקה'))),
      h('h4', {}, t('טרנספוזיציה')),
      h('div', { class: 'chips', dir: 'ltr' },
        h('button', { class: 'chip', onclick: tr(-12) }, t('אוקטבה ↓')), h('button', { class: 'chip', onclick: tr(-2) }, t('טון ↓')), h('button', { class: 'chip', onclick: tr(-1) }, t('חצי טון ↓')),
        h('button', { class: 'chip', onclick: tr(1) }, t('חצי טון ↑')), h('button', { class: 'chip', onclick: tr(2) }, t('טון ↑')), h('button', { class: 'chip', onclick: tr(12) }, t('אוקטבה ↑'))),
      h('button', { class: 'btn labeled danger', onclick: go(() => this.remove(m0, m1)) }, n === 1 ? t('מחיקת התיבה') : t('מחיקת {n} תיבות', { n })),
      h('p', { class: 'hint' }, v.partName && !v.partName.includes(' + ') ? t('הפעולות נעשות על הפרט "{part}" (מחיקה: על כל השיר).', { part: v.partName }) : t('הפעולות נעשות על כל הפרטים.')));
    sh = sheet(n === 1 ? t('תיבה {m}', { m: m0 + 1 }) : t('תיבות {a}–{b}', { a: m0 + 1, b: m1 + 1 }), body, { onClose: () => { if (!acted) this.select(null); } });
  }

  // the song's MuseScore file, changed by fn and saved as a new version; the view comes back as it was
  async edit(fn) {
    const v = this.v; const mode = v.mode;
    this.select(null);
    if (!await this.settle()) return;
    const s = v.score;
    if (!s.version.mscz && !await confirmBox(t('השיר יישמר כקובץ MuseScore, והתווים (גם ה-PDF והתפקידים) ייכתבו מחדש ב-MuseScore שבאייפד. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.'), t('שמירה'))) return;
    toast(t('שומר…'), 60000);
    try {
      const { MsDoc } = await import('./msedit.js');
      let bytes;
      if (s.version.mscz) bytes = new Uint8Array(await store.blobBuffer(s.version.mscz.key));
      else { const { xmlToEditable } = await import('./live.js'); bytes = await xmlToEditable(await store.loadXml(s), { title: s.title, composer: s.composer }); }
      const d = await MsDoc.open(bytes);
      const pn = v.partName;
      const all = d.staves();
      const ids = pn && !pn.includes(' + ') ? d.stavesOfPart(pn) : all.map(x => x.id);
      const notes = ids.filter(id => !(all.find(x => x.id === id) || {}).drums);
      if (await fn(d, { ids, notes, all }) === false) { toast(''); return; }
      const { saveEdited } = await import('./importer.js');
      const res = await saveEdited(v.scoreId, d.save(), d.ops ? d.ops.slice() : []);
      toast(res.status === 'same' ? t('אין שינוי בקובץ') : t('נשמר: גרסה {v}', { v: v.score.version.v }));
      if (mode === 'chords') store.updateMeta(v.scoreId, { view: 'chords' });
      await v.loadSong({});
      if (v.mode !== mode) await v.setMode(mode);
      await v.startEdit(true);   // still editing: the next bar can be picked at once
    } catch (err) { console.error(err); toast(t('השמירה נכשלה: {msg}', { msg: err.message || err }), 6000); }
  }
  slashes(m0, m1) { return this.edit((d, { notes }) => { d.fillSlashes(notes, m0, m1); }); }
  async remove(m0, m1) {
    const n = m1 - m0 + 1;
    // in the chart: with the rest of what is being edited (↶ brings the bars back, Save deletes them)
    const w = this.v.mode === 'chords' ? this.v.engine.writer : null;
    if (w) { this.select(null); w.remove(Array.from({ length: n }, (_, k) => m0 + k)); return; }
    if (!await confirmBox(n === 1 ? t('למחוק את התיבה מהשיר? התווים שבה יימחקו מהפרטיטורה ומכל התפקידים. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.')
      : t('למחוק {n} תיבות מהשיר? התווים שבהן יימחקו מהפרטיטורה ומכל התפקידים. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.', { n }), t('מחיקה'), true)) return this.select(null);
    return this.edit(d => {
      if (n >= d.measureCount()) throw new Error(t('אי אפשר למחוק את כל התיבות של השיר'));
      for (let g = m1; g >= m0; g--) d.deleteMeasure(g);
      // the chart's own line breaks move with the bars that stay
      const L = this.v.meta.chartLayout;
      if (L && L.brk) {
        const brk = Object.fromEntries(Object.entries(L.brk).filter(([m]) => +m < m0 || +m > m1).map(([m, x]) => [+m > m1 ? +m - n : +m, x]));
        // a line that started on a deleted bar now starts on the bar that took its place
        if (Object.entries(L.brk).some(([m, x]) => +m >= m0 && +m <= m1 && x === 1) && brk[m0] == null) brk[m0] = 1;
        store.updateMeta(this.v.scoreId, { chartLayout: { per: L.per, brk } });
      }
    });
  }
  transpose(m0, m1, semis) {
    return this.edit(async (d, { notes, all }) => {
      const { transposeTpc } = await import('./mstranspose.js');
      const iv = Math.abs(semis) === 12 ? null : [Math.sign(semis), semis];   // a second up or down: the next letter
      d.batch(() => {
        for (const st of notes) for (let m = m0; m <= m1; m++) for (let voice = 0; voice < 4; voice++) {
          const ev = d.events(st, m, voice); if (!ev) continue;
          ev.events.forEach((e, i) => { if (e.rest || e.slash) return; e.notes.forEach((nt, k) => d.setPitch({ staff: st, m, voice, i, n: k }, nt.pitch + semis, iv ? transposeTpc(nt.tpc, iv, false) : nt.tpc)); });
        }
        // the chord symbols over these bars, wherever they are written
        if (iv) for (const s of all) for (let m = m0; m <= m1; m++) for (const c of d.chordSymbols(s.id, m)) d.setChordSymbol(s.id, m, c.tick, shiftChord(c.text, semis));
      });
    });
  }
  // repeat signs around the bars: one at the start of the first, one at the end of the last (in the score and
  // in every part). Both there already: they are taken away
  repeat(m0, m1) {
    return this.edit(d => {
      const a = d.repeats(m0).start, b = !!d.repeats(m1).end;
      d.batch(() => {
        if (a && b) { d.toggleRepeat(m0, 'start'); d.toggleRepeat(m1, 'end'); return; }
        if (!a) d.toggleRepeat(m0, 'start');
        if (!b) d.toggleRepeat(m1, 'end');
      });
    });
  }
  paste(at) {
    const c = this.clip; this.clip = null;
    return this.edit((d, { ids }) => { d.batch(() => d.paste(d.copy(ids, c.m0, c.m1), at)); });
  }
  // the bars in one line of their own: in the chart its own layout (kept with the song), in Live line breaks
  // in the file, around the bars and none inside (in the score and in every part)
  lock(m0, m1) {
    const v = this.v;
    if (v.mode === 'chords') {
      this.select(null);
      v.engine.writer.layChange(l => { l.brk[m0] = 1; for (let k = m0 + 1; k <= m1; k++) l.brk[k] = 0; l.brk[m1 + 1] = 1; });
      toast(t('התיבות בשורה אחת'));
      return;
    }
    return this.edit(d => {
      d.snapshot();
      for (const f of d.files) {
        const top = [...f.toLocal.keys()][0]; if (!top) continue;
        const ms = d.measures(f, top);
        const set = (el, on) => {
          if (!el) return;
          for (const b of [...el.children].filter(c => c.tagName === 'LayoutBreak' && /line|page/.test((c.querySelector('subtype') || {}).textContent || ''))) b.remove();
          if (!on) return;
          const lb = f.doc.createElement('LayoutBreak'); const st = f.doc.createElement('subtype'); st.textContent = 'line'; lb.append(st); el.prepend(lb);
        };
        if (m0 > 0) set(ms[m0 - 1], true);
        for (let k = m0; k < m1; k++) set(ms[k], false);
        set(ms[m1], true);
      }
    });
  }
}
