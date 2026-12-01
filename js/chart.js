// Chord chart: the song's chord symbols (read from its MusicXML) in a grid of bars, four to a line, the way a
// lead sheet app shows them: rehearsal marks at the start of a line, repeats, 1st/2nd endings, segno, coda,
// D.S./D.C., time signatures, "%" for a bar that repeats the one before. In the song's key, the key chosen,
// or the written key of the part picked (a trumpet player sees trumpet chords).
import { h } from './ui.js';
import * as store from './store.js';
import { t } from './i18n.js';
import { transposeFifths, keyName } from './music.js';
import { concertInfo, myReadKey } from './concert.js';

const PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
const KIND = {
  major: '', minor: 'm', augmented: '+', diminished: 'o', dominant: '7', 'major-seventh': 'maj7', 'minor-seventh': 'm7',
  'diminished-seventh': 'o7', 'augmented-seventh': '+7', 'half-diminished': 'ø7', 'major-minor': 'm(maj7)',
  'major-sixth': '6', 'minor-sixth': 'm6', 'dominant-ninth': '9', 'major-ninth': 'maj9', 'minor-ninth': 'm9',
  'dominant-11th': '11', 'major-11th': 'maj11', 'minor-11th': 'm11', 'dominant-13th': '13', 'major-13th': 'maj13',
  'minor-13th': 'm13', 'suspended-second': 'sus2', 'suspended-fourth': 'sus4', power: '5', pedal: 'ped',
};
const NAV = /\b(D\.?\s*S\.?|D\.?\s*C\.?|Fine|Coda|al\s+Coda|Da\s+Capo|Dal\s+Segno|Segno)\b/i;
const acc = a => (a > 0 ? '♯'.repeat(a) : a < 0 ? '♭'.repeat(-a) : '');
const fix = s => String(s || '').replace(/b(?=\d)/g, '♭').replace(/#/g, '♯');
const num = (el, sel, d = 0) => { const x = el && el.querySelector(sel); return x ? +x.textContent.trim() : d; };
const txt = (el, sel) => { const x = el && el.querySelector(sel); return x ? x.textContent.trim() : ''; };
export const nameKey = s => (s || '').normalize('NFC').replace(/♭/g, 'b').replace(/♯/g, '#').replace(/\s+/g, '').toLowerCase();

// ==================================================================== reading the MusicXML
function readHarmony(el) {
  const kind = el.querySelector(':scope > kind');
  const kv = kind ? kind.textContent.trim() : 'major';
  if (kv === 'none') return { nc: true };
  const root = el.querySelector(':scope > root');
  if (!root) return null;
  const step = txt(root, 'root-step'); if (!(step in PC)) return null;
  const degs = [...el.querySelectorAll(':scope > degree')].filter(d => d.getAttribute('print-object') !== 'no').map(d => {
    const v = txt(d, 'degree-value'); const a = num(d, 'degree-alter'); const ty = txt(d, 'degree-type');
    return ty === 'subtract' ? 'no' + v : ty === 'add' ? (a ? acc(a) + v : 'add' + v) : acc(a) + v;
  }).join('');
  const text = kind && kind.hasAttribute('text') ? kind.getAttribute('text') : null;
  const bass = el.querySelector(':scope > bass');
  const bs = bass ? txt(bass, 'bass-step') : '';
  return {
    step, alter: Math.round(num(root, 'root-alter')),
    // MuseScore writes the whole name after the root as the kind's text (its degrees then only repeat it)
    q: fix(text ? text : (KIND[kv] ?? '') + degs),
    bass: bs in PC ? { step: bs, alter: Math.round(num(bass, 'bass-alter')) } : null,
  };
}

// → { measures: [{ i, n, chords: [{ at (quarters), step, alter, q, bass } | { at, nc }], time, beats, beatType, repStart,
//      repEnd, times, ending, endStop, dblL, dblR, final, rehearsal, segno, coda, words }], fifths, minor, nChords, src, toConcert }
export function parseChart(xml) {
  const d = typeof xml === 'string' ? new DOMParser().parseFromString(xml, 'application/xml') : xml;
  const parts = [...d.querySelectorAll('score-partwise > part')];
  const out = { measures: [], fifths: null, minor: false, nChords: 0, parts: [], transposing: new Map() };
  if (!parts.length) return out;
  const names = new Map([...d.querySelectorAll('part-list > score-part')].map(sp => [sp.getAttribute('id'), txt(sp, 'part-name')]));
  out.parts = parts.map(p => ({ id: p.getAttribute('id'), name: names.get(p.getAttribute('id')) || p.getAttribute('id') }));
  let info = { concert: false, parts: [] };
  try { info = concertInfo(d); } catch { /* no transposing parts known */ }
  for (const p of info.parts) out.transposing.set(p.id, p.chrom);
  // the chord symbols: from a part in C when there is one, else a transposing part's, back to concert pitch
  const withH = parts.filter(p => p.querySelector('harmony'));
  // (no chord symbols yet: where new ones go, a part in C that is not drums)
  const plain = p => !out.transposing.has(p.getAttribute('id')) && txt(p, 'attributes > clef > sign') !== 'percussion';
  const src = withH.find(p => !out.transposing.has(p.getAttribute('id'))) || withH[0] || parts.find(plain) || parts[0];
  const sid = src.getAttribute('id');
  const toConcert = out.transposing.has(sid) && !info.concert ? out.transposing.get(sid) : 0;
  out.src = sid; out.toConcert = toConcert;
  const kf = src.querySelector('attributes > key > fifths');
  if (kf) out.fifths = toConcert ? transposeFifths(+kf.textContent, toConcert) : +kf.textContent;
  out.minor = txt(src, 'attributes > key > mode') === 'minor';

  const rows = parts.map(p => [...p.querySelectorAll(':scope > measure')]);
  const head = rows[0];
  let beats = 4, beatType = 4, div = 1;
  head.forEach((m0, i) => {
    const m = { i, n: m0.getAttribute('number') || String(i + 1), chords: [], words: [] };
    const tm = m0.querySelector(':scope > attributes > time');
    if (tm) { beats = num(tm, 'beats', 4) || 4; beatType = num(tm, 'beat-type', 4) || 4; m.time = { beats, beatType, sym: tm.getAttribute('symbol') }; }
    m.beats = beats; m.beatType = beatType;
    if (m0.getAttribute('implicit') === 'yes') m.pickup = true;
    for (const bl of m0.querySelectorAll(':scope > barline')) {
      const left = bl.getAttribute('location') === 'left';
      const style = txt(bl, 'bar-style');
      const rep = bl.querySelector('repeat');
      if (rep && rep.getAttribute('direction') === 'forward') m.repStart = true;
      if (rep && rep.getAttribute('direction') === 'backward') { m.repEnd = true; m.times = +rep.getAttribute('times') || 0; }
      const end = bl.querySelector('ending');
      if (end) {
        const ty = end.getAttribute('type');
        if (ty === 'start') m.ending = (end.textContent.trim() || end.getAttribute('number') || '').replace(/\s+/g, '');
        else m.endStop = true;
      }
      if (style === 'light-light') { if (left) m.dblL = true; else m.dblR = true; }
      if (style === 'light-heavy' && !left) m.final = true;
      if (bl.querySelector('segno')) m.segno = true;
      if (bl.querySelector('coda')) m.coda = true;
    }
    // marks: written once in a part (usually the first), so from every part, once
    const seen = new Set();
    for (const row of rows) {
      const mm = row[i]; if (!mm) continue;
      for (const dir of mm.querySelectorAll(':scope > direction')) {
        const r = txt(dir, 'direction-type > rehearsal');
        if (r && !m.rehearsal) m.rehearsal = r;
        if (dir.querySelector('direction-type > segno')) m.segno = true;
        if (dir.querySelector('direction-type > coda')) m.coda = true;
        for (const w of dir.querySelectorAll('direction-type > words')) {
          const s = w.textContent.trim();
          if (s && NAV.test(s) && !seen.has(s)) { seen.add(s); m.words.push(s); }
        }
        const snd = dir.querySelector('sound');
        if (snd && snd.getAttribute('fine') && !seen.has('Fine') && !m.words.some(x => /fine/i.test(x))) { seen.add('Fine'); m.words.push('Fine'); }
      }
    }
    // the chord symbols and where in the bar each one is (in quarter notes)
    const sm = rows[parts.indexOf(src)][i];
    if (sm) {
      let pos = 0; let last = 0;
      for (const el of sm.children) {
        const tag = el.tagName;
        if (tag === 'attributes') { const dv = num(el, 'divisions'); if (dv) div = dv; }
        else if (tag === 'note') {
          if (el.querySelector(':scope > grace')) continue;
          const dur = num(el, ':scope > duration');
          if (el.querySelector(':scope > chord')) continue;
          last = dur; pos += dur;
        } else if (tag === 'backup') pos -= num(el, ':scope > duration');
        else if (tag === 'forward') pos += num(el, ':scope > duration');
        else if (tag === 'harmony') {
          if (el.getAttribute('print-object') === 'no') continue;
          const c = readHarmony(el); if (!c) continue;
          c.at = Math.max(0, (pos + num(el, ':scope > offset')) / div);
          if (!m.chords.some(x => Math.abs(x.at - c.at) < 1e-6)) m.chords.push(c);
        }
      }
      void last;
      m.chords.sort((a, b) => a.at - b.at);
      out.nChords += m.chords.length;
    }
    out.measures.push(m);
  });
  for (const m of out.measures) if (m.repEnd) m.final = false;   // (a repeat's own heavy line)
  return out;
}

// read once per version of a song, kept while the app is open
const CACHE = new Map();
export async function chartOf(score) {
  const key = score.version.xml.key;
  if (CACHE.has(key)) return CACHE.get(key);
  const p = store.loadXml(score).then(parseChart);
  CACHE.set(key, p);
  p.catch(() => CACHE.delete(key));
  if (CACHE.size > 30) CACHE.delete(CACHE.keys().next().value);
  return p;
}
// on every song's open: only a look for chord symbols in the file (the chart itself is read when it is shown)
const HAS = new Map();
export async function hasChords(score) {
  if (!score || !score.hasXml || store.state.guest) return false;
  const key = score.version.xml.key;
  if (!HAS.has(key)) {
    try { HAS.set(key, /<harmony[\s>]/.test(await store.loadXml(score))); } catch { return false; }
  }
  return HAS.get(key);
}

// a chord name moved by semis, spelled for the key it lands in
function spell(step, alter, shift, fifths) {
  if (!shift) return step + acc(alter);
  const pc = (((PC[step] + alter + shift) % 12) + 12) % 12;
  if (fifths >= 2) return SHARP[pc];
  return pc === 6 && fifths >= 0 ? 'F♯' : FLAT[pc];
}

// a chord's quality as a lead sheet writes it: [low, high]. Minor is "-", half-diminished "ø" (C-7♭5 → Cø7),
// diminished "o"; the low sign under the numbers, the rest (7, maj7, ♭9…) above
// the numbers over a chord as a jazz chart writes them: major seventh as a triangle (CΔ7, C-Δ7, CΔ9), no
// parentheses (C7♭9♯11), flats and sharps as the hand-written b and #
export function jazzHi(hi) {
  return hi
    .replace(/\(?(?:maj|Maj|MAJ|ma|M|Δ|\^)(\d*)\)?/, (m, d) => 'Δ' + (d || '7'))
    .replace(/[(),\s]/g, '')
    .replace(/♭/g, 'b').replace(/♯/g, '#');
}
const TRI = '<svg viewBox="0 0 20 18" aria-hidden="true"><path d="M10 2L18 16H2Z" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linejoin="round"/></svg>';

export function splitQ(q) {
  let m;
  if ((m = q.match(/^ø(7?)/))) return ['ø', '7' + q.slice(m[0].length)];
  if ((m = q.match(/^(?:min|mi|m|-)7\(?♭5\)?/))) return ['ø', '7' + q.slice(m[0].length)];
  if ((m = q.match(/^(?:min|mi|m|-)\(?♭5\)?(?!\d)/))) return ['o', q.slice(m[0].length)];
  if ((m = q.match(/^(?:dim|o(?!mit)|°)/))) return ['o', q.slice(m[0].length)];
  if ((m = q.match(/^(?:min(?!aj)|mi(?!n?aj)|m(?!aj)|-)/))) return ['-', q.slice(m[0].length)];
  if ((m = q.match(/^(?:\+|aug)/))) return ['+', q.slice(m[0].length)];
  return ['', q];
}

// drawn, not from a font: the music symbols are missing from many devices' fonts
const SEGNO = '<svg viewBox="0 0 20 28" aria-hidden="true"><path d="M14.5 7.5C13 4 6.5 4 6.5 8c0 5 8 4.5 8 10.5 0 4.5-6 5-8.5 2" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path d="M3 25L17 3" stroke="currentColor" stroke-width="1.8"/><circle cx="4" cy="13" r="1.9" fill="currentColor"/><circle cx="16" cy="15.5" r="1.9" fill="currentColor"/></svg>';
const CODA = '<svg viewBox="0 0 20 28" aria-hidden="true"><ellipse cx="10" cy="14" rx="6" ry="7.5" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M10 2v24M1 14h18" stroke="currentColor" stroke-width="1.6"/></svg>';

// a chord as written on the chart ("Bb-7/F", "F#ø7") → the parts the chart draws
function parseRaw(text) {
  const m = String(text).match(/^([A-G])([b#♭♯]?)(.*?)(?:\/([A-G])([b#♭♯]?))?$/);
  if (!m) return null;
  const a = x => (/[#♯]/.test(x) ? 1 : /[b♭]/.test(x) ? -1 : 0);
  return { step: m[1], alter: a(m[2]), q: fix(m[3]), bass: m[4] ? { step: m[4], alter: a(m[5]) } : null };
}

// the chords of a bar as they sound: its own, or the last chord before it going on through the bar
const sounding = (m, held) => (m.chords.length ? m.chords : held ? [{ ...held[held.length - 1], at: 0 }] : null);

// the line between two bars (l: the bar on its left, r: on its right; end: the end of a line):
// a repeat is a curly bracket with two dots, as in a lead sheet
const BRACE = '<svg viewBox="0 0 14 100" preserveAspectRatio="none" aria-hidden="true"><path d="M12 2C5 3 7 20 6 34S3 46 1 50c2 4 4 6 5 16s-1 31 6 32" fill="none" stroke="currentColor" stroke-width="2.2" vector-effect="non-scaling-stroke"/></svg>';
function lineKind(l, r, end = false) {
  const close = l && l.repEnd; const open = !end && r && r.repStart;
  if (open && close) return 'rboth';
  if (open) return 'ropen';
  if (close) return 'rclose';
  if (l && l.final) return 'fin';
  if ((l && l.dblR) || (r && r.dblL) || (r && r.rehearsal && l)) return 'dbl';
  return 'bar';
}
function barline(l, r, end = false) {
  const kind = lineKind(l, r, end);
  const el = h('span', { class: 'cc-bl ' + kind + (end ? ' end' : '') });
  if (kind === 'rclose' || kind === 'rboth') el.append(h('span', { class: 'dots' }), h('span', { class: 'br close', html: BRACE }));
  if (kind === 'ropen' || kind === 'rboth') el.append(h('span', { class: 'br open', html: BRACE }), h('span', { class: 'dots' }));
  return el;
}
const SIMILE = '<svg viewBox="0 0 40 30" aria-hidden="true"><path d="M8 26L32 4" stroke="currentColor" stroke-width="5" stroke-linecap="round"/><circle cx="10" cy="8" r="3.4" fill="currentColor"/><circle cx="30" cy="22" r="3.4" fill="currentColor"/></svg>';

// ==================================================================== the view
export class ChartEngine {
  constructor(v) { this.v = v; this.mpos = null; this.page = 0; this.pages = [[0, 0]]; this.rows = []; this.chart = null; }

  async open() {
    this.v.stage.replaceChildren(h('div', { class: 'busy' }, h('div', { class: 'spinner' })));
    this.chart = await chartOf(this.v.score);
    this.wrap = h('div', { class: 'chart', dir: 'ltr' });
    this.v.stage.replaceChildren(this.wrap);
  }
  destroy() { if (this.writer) this.writer.stop(); if (this.v.pad) this.v.pad.close(); }

  // the bar under a point of the screen, and the bars picked by a long press (bargest.js)
  barAt(x, y) {
    for (const el of document.elementsFromPoint(x, y)) { const b = el.closest && el.closest('.cc-bar[data-m]'); if (b) return { m: +b.dataset.m }; }
    return null;
  }
  markSel(r) { this.sel = r; for (const b of this.wrap.querySelectorAll('.cc-bar[data-m]')) b.classList.toggle('sel', !!r && +b.dataset.m >= r[0] && +b.dataset.m <= r[1]); }

  // writing chords by hand (chartedit.js)
  async startWrite(quiet = false) {
    if (this.writer || !this.chart) return;
    const { ChartWriter } = await import('./chartedit.js');
    this.writer = new ChartWriter(this);
    this.writer.start(quiet);
  }
  // a bar's chords with what was written on it (not saved yet)
  chordsFor(m) {
    if (!this.edits || !this.edits.size) return m.chords;
    let list = m.chords.slice();
    for (const ed of this.edits.values()) {
      if (ed.m !== m.i) continue;
      list = list.filter(c => Math.abs(c.at - ed.at) > 1e-6);
      if (ed.text) { const c = parseRaw(ed.text); if (c) list.push({ ...c, at: ed.at, raw: true, pending: true, text: ed.text }); }
    }
    return list.sort((x, y) => x.at - y.at);
  }

  partList() { return this.chart ? this.chart.parts.map(p => p.name) : []; }
  // semitones from concert pitch to what is shown: the key chosen, then the written key of the part picked
  // (all of one transposing instrument), or the player's own key for a part in C (Settings: "my instrument
  // reads in"), as live mode does. Not in concert pitch.
  readShift() {
    const c = this.chart; const v = this.v;
    if (v.meta.concert) return 0;
    const pn = v.partName;
    const sel = pn ? c.parts.filter(p => pn.split(' + ').map(nameKey).includes(nameKey(p.name))).map(p => p.id) : [];
    const shown = sel.length ? sel : c.parts.map(p => p.id);
    const chroms = [...new Set(shown.map(id => c.transposing.get(id)))];
    if (chroms.length === 1 && chroms[0] != null) return -chroms[0];
    if (chroms.length === 1 && chroms[0] == null) return myReadKey() || 0;
    return 0;
  }
  readKey() { return this.chart ? this.readShift() : 0; }

  // the player's own layout of the chart (kept with the song; while it is edited, the editor's copy):
  // per: bars in a line, brk: { measure: 1 a new line starts here | 0 no new line here }
  get lay() { const l = this.layoutEdit || this.v.meta.chartLayout || {}; return { per: Math.max(2, Math.min(8, l.per || 4)), brk: l.brk || {} }; }
  // the bars, with the section names being edited (not saved yet)
  bars() { const mk = this.marks; return mk && mk.size ? this.chart.measures.map(m => (mk.has(m.i) ? { ...m, rehearsal: mk.get(m.i) } : m)) : this.chart.measures; }

  // the lines: four bars (or as many as the player chose), a new line at each section name, and wherever
  // the player put a line break or took one away (never more than eight bars in a line)
  buildRows() {
    const { per, brk } = this.lay;
    const rows = []; let row = [];
    const gone = this.gone;
    for (const m of this.bars()) {
      if (gone && gone.has(m.i)) continue;                           // being deleted (not saved yet)
      if (m.pickup && !m.chords.length && !m.rehearsal) continue;   // an upbeat with no chord takes no place
      const b = brk[m.i];
      if (row.length && (b === 1 || row.length >= 8 || (b !== 0 && (row.length >= per || m.rehearsal)))) { rows.push(row); row = []; }
      row.push(m);
    }
    if (row.length) rows.push(row);
    return rows;
  }

  // the chart as plain data, to draw it somewhere else (the PDF that is shared): the lines of bars as on
  // screen, each bar with its lines, marks and chords spelled in the key and for the part shown
  model() {
    const c = this.chart;
    const shift = this.v.semis + this.readShift() + (c.toConcert || 0);
    this.shift = ((shift % 12) + 12) % 12;
    this.fifths = c.fifths != null ? transposeFifths(c.fifths, shift - (c.toConcert || 0)) : (this.shift ? -1 : 0);
    const mf = this.fifths + 3 > 7 ? this.fifths + 3 - 12 : this.fifths + 3;
    const sp = (st, al) => spell(st, al, this.shift, this.fifths);
    let held = null;
    const rows = this.buildRows().map(ms => ms.map((m, k) => {
      const chords = sounding(m, held);
      const same = !!chords && !!held && held.length === chords.length
        && chords.every((x, j) => { const q = held[j]; return Math.abs(q.at - x.at) < 1e-6 && !!q.nc === !!x.nc && q.step === x.step && q.alter === x.alter && q.q === x.q && JSON.stringify(q.bass) === JSON.stringify(x.bass); });
      held = chords;
      return {
        i: m.i, rehearsal: m.rehearsal || '', ending: m.ending || '', time: m.time && m.i > 0 ? m.time : null, beats: m.beats, beatType: m.beatType,
        segno: !!m.segno, coda: !!m.coda, words: m.words || [], times: m.repEnd && m.times > 2 ? m.times : 0,
        left: lineKind(ms[k - 1], m), right: k === ms.length - 1 ? lineKind(m, null, true) : null,
        simile: same && !m.ending && !m.rehearsal,
        chords: (chords || []).map(x => { if (x.nc) return { at: x.at, nc: true }; const [lo, hi] = splitQ(x.q || ''); return { at: x.at, root: sp(x.step, x.alter), lo, hi: jazzHi(hi), bass: x.bass ? sp(x.bass.step, x.bass.alter) : '' }; }),
      };
    }));
    return { rows, per: this.lay.per, key: c.fifths != null ? (c.minor ? keyName(mf) + 'm' : keyName(this.fifths)) : '' };
  }

  layout() {
    if (!this.chart || !this.wrap) return;
    const c = this.chart;
    const pos = this.position();
    this.rows = this.buildRows();
    const W = this.wrap.clientWidth || this.v.stage.clientWidth;
    const H = this.wrap.clientHeight || this.v.stage.clientHeight;
    const cols = this.cols = this.lay.per;
    const cellW = W / cols;
    const headH = this.headH = Math.round(Math.max(52, Math.min(96, cellW * 0.36)));
    // about six lines on a screen at the most (landscape too), as a lead sheet page
    let rowH = Math.max(60, Math.min(190, cellW * 0.62, (H - headH) / 6));
    let per = Math.max(1, Math.floor((H - headH) / rowH));
    // a little too long for one screen: smaller lines rather than a second page
    if (this.rows.length > per && this.rows.length <= per * 1.25) { per = this.rows.length; rowH = (H - headH) / per; }
    else if (this.rows.length <= per) rowH = Math.min(rowH * 1.15, (H - headH) / this.rows.length);
    this.per = per;
    this.pages = [];
    for (let i = 0; i < this.rows.length; i += per) this.pages.push([i, Math.min(this.rows.length, i + per)]);
    if (!this.pages.length) this.pages = [[0, 0]];
    this.rowH = rowH; this.fs = Math.max(16, Math.min(rowH * 0.5, cellW * 0.34));
    // (chord symbols read from a transposing part's written notes: back to concert pitch first)
    const shift = this.shiftAll = this.v.semis + this.readShift() + (c.toConcert || 0);
    this.shift = ((shift % 12) + 12) % 12;
    this.fifths = c.fifths != null ? transposeFifths(c.fifths, shift - (c.toConcert || 0)) : (this.shift ? -1 : 0);
    if (pos && pos.measure != null) this.page = this.pageOf(pos.measure); else this.page = Math.min(this.page, this.pages.length - 1);
    this.show();
  }

  pageOf(measure) {
    const r = this.rows.findIndex(row => row.some(m => m.i >= measure));
    const ri = r < 0 ? this.rows.length - 1 : (this.rows[r][0].i > measure && r > 0 ? r - 1 : r);
    return Math.max(0, this.pages.findIndex(([a, b]) => ri >= a && ri < b));
  }

  show() {
    const [a, b] = this.pages[this.page] || [0, 0];
    const s = this.v.score;
    // (a minor key: its own name, three fifths up from the major key that shares its signature)
    const mf = this.fifths + 3 > 7 ? this.fifths + 3 - 12 : this.fifths + 3;
    const key = this.chart.fifths != null ? (this.chart.minor ? keyName(mf) + 'm' : keyName(this.fifths)) : '';
    const style = (s.tags || [])[0];
    // as on a lead sheet: the title in the middle, the style on the left, the composer on the right
    const head = h('div', { class: 'cc-head', style: { height: this.headH + 'px' } },
      h('div', { class: 'cc-title', dir: 'auto' }, s.title),
      h('div', { class: 'cc-sub' },
        h('span', { class: 'cc-style' }, style ? h('span', { dir: 'auto' }, `(${style})`) : null, key ? h('small', {}, t('טון: {key}', { key })) : null),
        this.pages.length > 1 ? h('small', { class: 'cc-pg' }, `${this.page + 1} / ${this.pages.length}`) : null,
        h('span', { class: 'cc-comp', dir: 'auto' }, s.composer || '')));
    const grid = h('div', { class: 'cc-grid' });
    grid.style.setProperty('--rowh', this.rowH + 'px'); grid.style.setProperty('--fs', this.fs + 'px');
    // the chords that hold before this page (so a "%" at the top of a page means what it says)
    let held = null;
    const eff = m => (this.edits && this.edits.size ? { ...m, chords: this.chordsFor(m) } : m);
    for (const ms of this.bars()) {
      if (ms.i >= (this.rows[a] || [{ i: 0 }])[0].i) break;
      if (this.gone && this.gone.has(ms.i)) continue;
      held = sounding(eff(ms), held);
    }
    for (let r = a; r < b; r++) {
      const ms = this.rows[r];
      const row = h('div', { class: 'cc-row' });
      const cols = Math.max(this.cols || 4, ms.length);
      row.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
      ms.forEach((m0, k) => {
        const m = eff(m0);
        const el = this.bar(m, held);
        el.prepend(barline(ms[k - 1], m));
        if (k === ms.length - 1) el.append(barline(m, null, true));
        row.append(el);
        held = sounding(m, held);
      });
      for (let k = ms.length; k < cols; k++) row.append(h('div', { class: 'cc-bar cc-pad' }));
      grid.append(row);
    }
    const none = !this.chart.nChords && !(this.edits && this.edits.size);
    this.wrap.replaceChildren(...[head, none ? h('p', { class: 'cc-none' }, t('אין עדיין אקורדים בשיר. ✎ "כתיבת אקורדים" למעלה: כותבים ביד בתוך התיבות.')) : null, grid].filter(Boolean));
    if (this.sel) this.markSel(this.sel);
    // chords too long for their place: smaller, until they fit
    for (const el of grid.querySelectorAll('.cc-ch')) {
      const over = el.scrollWidth / Math.max(1, el.clientWidth);
      if (over > 1.02) el.style.fontSize = `calc(1em / ${Math.min(2.2, over).toFixed(2)})`;
    }
  }

  // a chord as a lead sheet writes it: the root big, its flat or sharp raised, minor / diminished small and low,
  // the rest (7, maj7, ♭9…) small and high, the bass under it after a slash
  chordEl(c, span) {
    const at = { 'data-at': c.at != null ? String(c.at) : null, 'data-text': c.text || null };
    if (c.nc) return h('span', { class: 'cc-ch nc', style: { gridColumn: span }, ...at }, 'N.C.');
    // written by hand (not saved yet): already in the key shown
    const sp = (st, al) => (c.raw ? st + acc(al) : spell(st, al, this.shift, this.fifths));
    const root = sp(c.step, c.alter);
    const bass = c.bass ? sp(c.bass.step, c.bass.alter) : '';
    const [lo, hi] = splitQ(c.q || '');
    // what the pen would write for it: a tap on a chord from the file opens the typing box with it
    if (!c.text) at['data-text'] = (root + lo + jazzHi(hi) + (bass ? '/' + bass : '')).replace(/♭/g, 'b').replace(/♯/g, '#');
    return h('span', { class: 'cc-ch' + (bass ? ' has-bass' : '') + (c.pending ? ' pending' : ''), style: { gridColumn: span }, ...at },
      h('span', { class: 'cr' }, root[0], root.length > 1 ? h('span', { class: 'cacc' }, root.slice(1).replace('♭', 'b').replace('♯', '#')) : null),
      lo || hi ? h('span', { class: 'cq' }, h('span', { class: 'chi' }, ...jazzHi(hi).split('Δ').flatMap((x, i) => (i ? [h('span', { class: 'tri', html: TRI }), x] : [x]))), h('span', { class: 'clo' + (lo === 'o' || lo === 'ø' ? ' sym' : lo === '-' ? ' minus' : '') }, lo)) : null,
      bass ? h('span', { class: 'cbs' }, '/' + bass.replace('♭', 'b').replace('♯', '#')) : null);
  }

  // held: the chords sounding before this bar (null at the start)
  bar(m, held) {
    const el = h('div', { class: 'cc-bar', 'data-m': m.i });
    if (m.rehearsal) el.append(h('span', { class: 'cc-reh' }, m.rehearsal));
    if (m.ending) el.append(h('span', { class: 'cc-end' }, '(' + m.ending.replace(/\.$/, '') + '.'));
    if (m.time && m.i > 0) el.append(h('span', { class: 'cc-time' }, h('i', {}, String(m.time.beats)), h('i', {}, String(m.time.beatType))));
    // segno, coda, D.S. al Coda…, ×3: together over the end of the bar
    if (m.segno || m.coda || m.words.length || (m.repEnd && m.times > 2)) el.append(h('span', { class: 'cc-marks' },
      m.segno ? h('span', { class: 'cc-sym', title: 'Segno', html: SEGNO }) : null,
      m.coda ? h('span', { class: 'cc-sym', title: 'Coda', html: CODA }) : null,
      m.words.length ? h('span', { class: 'cc-words' }, m.words.join(' · ')) : null,
      m.repEnd && m.times > 2 ? h('span', { class: 'cc-times' }, `${m.times}x`) : null));
    const chords = sounding(m, held);
    if (!chords) return el;
    const same = held && held.length === chords.length
      && chords.every((c, k) => { const p = held[k]; return Math.abs(p.at - c.at) < 1e-6 && !!p.nc === !!c.nc && p.step === c.step && p.alter === c.alter && p.q === c.q && JSON.stringify(p.bass) === JSON.stringify(c.bass); });
    // a bar with no chord of its own goes on with the chord before it: "%", as a bar that repeats the one before
    // (a new section or an ending writes its chord again)
    if (same && !m.ending && !m.rehearsal) el.append(h('span', { class: 'cc-sim', 'aria-label': t('כמו התיבה הקודמת'), html: SIMILE }));
    else el.append(this.chordsBox(m, chords));
    return el;
  }
  chordsBox(m, chords) {
    const cols = Math.max(1, m.beats);
    const colOf = at => Math.min(cols, Math.floor(at * m.beatType / 4 + 1e-6) + 1);
    const box = h('div', { class: 'cc-chords n' + Math.min(3, chords.length), style: { gridTemplateColumns: `repeat(${cols}, 1fr)` } });
    let used = 0;
    const starts = chords.map(c => { const s = Math.max(colOf(c.at), used + 1); used = Math.min(cols, s); return Math.min(cols, s); });
    chords.forEach((c, k) => {
      const end = k + 1 < starts.length ? Math.max(starts[k] + 1, starts[k + 1]) : cols + 1;
      box.append(this.chordEl(c, `${starts[k]} / ${end}`));
    });
    return box;
  }

  // ---------------------------------------------------------------- turning
  next() { if (this.page >= this.pages.length - 1) return false; this.page++; this.show(); return true; }
  prev() { if (this.page <= 0) return false; this.page--; this.show(); return true; }
  goEnd() { this.layout(); this.page = this.pages.length - 1; this.show(); }
  go(j) { this.page = this.pageOf(j.measureId); this.show(); }
  label() { return `${this.page + 1} / ${this.pages.length}`; }
  jumps() { return this.chart ? this.bars().filter(m => m.rehearsal).map(m => ({ label: m.rehearsal, measureId: m.i })) : []; }
  currentPage() { return this.page; }
  // the band: by measure, so a leader on the chart and a musician on the PDF are at the same place
  position() {
    if (!this.rows.length || !this.pages[this.page]) return null;
    const r = this.rows[this.pages[this.page][0]];
    return { measure: r ? r[0].i : 0, frac: this.pages.length > 1 ? this.page / (this.pages.length - 1) : 0 };
  }
  goMeasure(measure, frac) {
    if (!this.rows.length) return false;
    let p = measure != null ? this.pageOf(measure) : frac != null ? Math.round(frac * (this.pages.length - 1)) : null;
    if (p == null || p === this.page) return false;
    this.page = p; this.show(); return true;
  }

  displayControls() {
    return [h('p', { class: 'hint' }, t('צ׳ארט האקורדים נבנה מסימני האקורדים שבקובץ: ארבע תיבות בשורה, שורה חדשה בכל סימן חזרה (A, B…). "%" היא תיבה שחוזרת על הקודמת. בטון שנבחר, ובכתב של הפרט שנבחר.'))];
  }
}
