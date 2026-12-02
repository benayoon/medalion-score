// Score viewer: page mode (the exact PDFs exported from MuseScore) and live mode (Verovio), page turning,
// pedal, half-page turns, jumps, pencil, metronome, reference audio, setlist + performance mode.
import { h, $, icon, btn, toast, sheet, segmented, toggle, fmtDateTime, onLongPress, confirmBox, fullscreenButton } from './ui.js';
import * as store from './store.js';
import { t, locale } from './i18n.js';
import { openPdf } from './pdfdoc.js';
import { Annotator } from './annot.js';
import { Metronome, audioCtx } from './metronome.js';
import { keyAfter, keyName, semisLabel, matchPart, ALL_KEYS, semisBetween } from './music.js';
import { audioSheet } from './player.js';
import { canEngrave, engraveKey } from './importer.js';
import { ScoreEditor } from './scoreedit.js';
import { itemSeconds, fmtDur } from './duration.js';

// when each setlist's performance started (kept across a reload; a new one after 8 hours)
function setStart(id, reset = false) {
  let all = {};
  try { all = JSON.parse(localStorage.getItem('setStart') || '{}'); } catch { /* private mode */ }
  if (reset || !all[id] || Date.now() - all[id] > 8 * 3600e3) {
    all[id] = Date.now();
    try { localStorage.setItem('setStart', JSON.stringify(all)); } catch { /* private mode */ }
  }
  return all[id];
}
import { report as bandReport, band, openBand, bandLabel, onBand, setReady as bandReady, leadOpts, setLeadOpt, setFollow } from './band.js';
import { instIcon, withInst } from './instruments.js';
import { readKeyLabel } from './concert.js';
import { liveReason, isPhone, partFor, showSongs, prepareShow } from './prepare.js';

let current = null;
// margins cut off: when chosen, and always for a guest on a phone (every millimetre of a small screen counts)
const cropOn = () => !!store.state.settings.crop || (!!store.state.guest && Math.min(window.innerWidth, window.innerHeight) < 600);
let shown = null;   // the show made ready last ({ key, rep }): not again for the next song
export const currentViewer = () => current;

export async function openViewer(opts) {
  if (current) current.destroy();
  current = new Viewer(opts);
  await current.init();
}

// a part for two hands, by its name (where the staves aren't known: the PDF page)
const KEYS_RE = /piano|keys|keyboard|rhodes|wurli|organ|synth|clav|harp|קלידים|פסנתר|אורגן|רודס/i;

import { BarGestures } from './bargest.js';

class Viewer {
  constructor({ scoreId, setlistId = null, index = 0, perform = false, onClose }) {
    this.setlist = setlistId ? store.state.setlists.find(s => s.id === setlistId) : null;
    this.index = index;
    this.scoreId = this.setlist ? this.setlist.items[index].scoreId : scoreId;
    this.perform = perform;
    this.onClose = onClose;
    this.mode = 'page';
    this.engine = null;
    this.chrome = !perform;
    this.locked = perform;
    this.metro = new Metronome();
    this.metro.sub = store.state.settings.metroSub || 1;
    this.metro.sound = store.state.settings.metroSound !== false;
    this.annot = null;
    this.wake = null;
  }

  get item() { return this.setlist ? this.setlist.items[this.index] : null; }
  get score() { return store.scoreById(this.scoreId); }
  get meta() { return store.metaFor(this.scoreId); }

  // ---------------------------------------------------------------- per song settings
  get semis() { const it = this.item; return (it && it.semis != null ? it.semis : this.meta.semis) || 0; }
  set semis(v) { if (this.item) { this.item.semis = v; store.save('setlists'); } else store.updateMeta(this.scoreId, { semis: v }); }
  get partName() {
    // while the notes are edited the part on screen stays (a first save gives the song parts of its own,
    // and the default part would step in under the editor)
    if (this.pinPart != null) return this.pinPart;
    const s = this.score;
    return s ? partFor(s, this.item) : '';
  }
  set partName(v) { if (this.pinPart != null) this.pinPart = v; if (this.item) { this.item.part = v; this.item.treble = false; store.save('setlists'); } else store.updateMeta(this.scoreId, { part: v, treble: false }); }
  // a keyboard part with only its treble staff (the right hand): for the player who reads the tune and the chords.
  // Kept with the part picked (in the setlist's song, or the song itself); picking any part turns it off
  get treble() { const it = this.item; return !!(it && it.part != null ? it.treble : this.meta.treble); }
  set treble(v) { if (this.item && this.item.part != null) { this.item.treble = !!v; store.save('setlists'); } else store.updateMeta(this.scoreId, { treble: !!v }); }
  get tempo() { const it = this.item; return (it && it.tempo) || this.score.tempo || 100; }

  // ---------------------------------------------------------------- lifecycle
  async init() {
    this.el = h('div', { class: 'viewer theme-' + store.state.settings.theme });
    this.stage = h('div', { class: 'stage' });
    this.top = h('div', { class: 'chrome-top' });
    this.bottom = h('div', { class: 'chrome-bottom' });
    this.strip = h('div', { class: 'perform-strip' });
    this.flash = h('div', { class: 'flash' });
    this.lockBadge = h('button', { class: 'lockbadge', 'aria-label': t('לחיצה ארוכה לשחרור נעילה') }, icon('lock'));
    onLongPress(this.lockBadge, () => this.setLocked(false), 800);
    this.lockBadge.onclick = () => toast(t('לחיצה ארוכה לשחרור הנעילה'));
    this.el.append(this.strip, this.stage, this.top, this.bottom, this.flash, this.lockBadge);
    document.getElementById('app').append(this.el);
    document.body.classList.add('in-viewer');

    this.metro.onBeat = (b, accent) => this.blink(accent);
    this.keyHandler = e => this.onKey(e);
    window.addEventListener('keydown', this.keyHandler);
    this.resizeObs = new ResizeObserver(() => { clearTimeout(this._rt); this._rt = setTimeout(() => this.engine && this.engine.layout(), 120); });
    this.resizeObs.observe(this.stage);
    this.bindStage();
    if (this.perform) this.acquireWake();
    this.visHandler = () => { if (document.visibilityState === 'visible' && this.perform) this.acquireWake(); };
    document.addEventListener('visibilitychange', this.visHandler);
    this.offBand = onBand(() => this.renderBandBadge());
    await this.loadSong({});
    if (this.perform) this.prepareShow();
  }

  // a show starts: every song made ready now (PDFs MuseScore can make here), and what will still be
  // drawn live is said once, before the first song
  async prepareShow() {
    if (this._prep) return this._prep;
    store.state.performing = true;
    this._prep = (async () => {
      const songs = showSongs(this);
      // the same show again (a musician's iPad opens each song the leader turns to): nothing to do
      const key = JSON.stringify([songs.map(x => [x.s && x.s.id, x.s && store.songHash(x.s), x.part, x.semis].join('|')).sort(), store.state.settings.readKey, isPhone(this.score)]);
      if (shown && shown.key === key) { bandReady(shown.rep); return shown.rep; }
      const rep = await prepareShow(songs, (done, n, title) => {
        if (n && title) toast(t('מכין את ההופעה: PDF {i} מתוך {n} ({title})', { i: done + 1, n, title }), 60000);
      });
      bandReady(rep);
      shown = { key, rep };
      if (this.el && !this.el.isConnected) return rep;
      // a guest (the public link) only gets PDFs: the guest's screen says what is still coming
      if (store.state.guest) { if (!rep.none.length && !rep.failed.length) toast(t('ההופעה מוכנה: {n} שירים, כולם כ-PDF', { n: rep.total }), 3000); return rep; }
      const bad = [...rep.none, ...rep.failed, ...rep.live];
      if (!bad.length) { toast(t('ההופעה מוכנה: {n} שירים, כולם כ-PDF', { n: rep.total }), 3500); return rep; }
      toast('', 1);
      const row = (x, cls) => h('div', { class: 'li prep-' + cls }, h('b', { dir: 'auto' }, x.title), h('span', { class: 'muted', dir: 'auto' }, x.why));
      sheet(t('לפני ההופעה'), h('div', {},
        h('p', {}, t('{ok} מתוך {n} שירים מוכנים כ-PDF.', { ok: rep.ready, n: rep.total })),
        rep.none.length || rep.failed.length ? h('p', { class: 'hint' }, t('חסרים:')) : null,
        h('div', { class: 'list' }, ...rep.none.map(x => row(x, 'none')), ...rep.failed.map(x => row(x, 'none'))),
        rep.live.length ? h('p', { class: 'hint' }, t('יצוירו במצב חי בזמן ההופעה (MuseScore עובד באייפד כשהם נפתחים):')) : null,
        h('div', { class: 'list' }, ...rep.live.map(x => row(x, 'live')))));
      return rep;
    })().finally(() => { this._prep = null; });
    return this._prep;
  }

  destroy() {
    this.metro.stop();
    clearInterval(this._clock);
    if (this.engine) this.engine.destroy();
    window.removeEventListener('keydown', this.keyHandler);
    document.removeEventListener('visibilitychange', this.visHandler);
    this.resizeObs.disconnect();
    if (this.wake) { this.wake.release().catch(() => {}); this.wake = null; }
    if (this.offBand) this.offBand();
    this.el.remove();
    document.body.classList.remove('in-viewer');
    if (current === this) current = null;
    store.state.performing = false;
  }
  close() {
    if (this.noteEd && this.noteEd.dirty) { this.stopNoteEdit().then(() => { if (!this.noteEd) this.close(); }); return; }
    this.destroy();
    bandReport(null);
    this.onClose && this.onClose();
  }

  async acquireWake() {
    try { if ('wakeLock' in navigator) this.wake = await navigator.wakeLock.request('screen'); }
    catch { /* not allowed: the user can set Auto-Lock to Never */ }
  }

  async loadSong({ atEnd = false }) {
    const s = this.score;
    if (!s) { toast(t('השיר לא נמצא בספרייה')); return this.close(); }
    store.updateMeta(this.scoreId, { lastOpened: Date.now() });
    this.metro.stop();
    this.metro.bpm = this.tempo; this.metro.beats = parseInt(s.timesig) || 4;
    this.annot = new Annotator({
      scoreId: this.scoreId,
      docName: () => this.docName(),
      mpos: () => (this.engine && this.engine.mpos) || null,
    });
    await this.annot.load();
    // songs open in page mode (the exact PDF). In another key: MuseScore's PDF of that key (engraved here
    // from the .mscz when the song has one), else live mode (Verovio)
    // (decided first: a song that will be drawn live anyway is not engraved for nothing)
    // a chord chart, when the song has chord symbols; chosen once for a song, it opens that way again
    // (a song with no chord symbols yet has a chart too: they can be written into it by hand)
    this.chords = !!s.hasXml && !store.state.guest;
    if (this.chords && this.meta.view === 'chords') return this.setMode('chords', { atEnd });
    // Live chosen for this song (or the song was edited in Live): it opens in Live again. Without this a song
    // that got its PDFs from its first edit would reopen as a PDF page, where bars can't be edited
    if (this.meta.view === 'live' && s.hasXml && !store.state.guest) return this.setMode('live', { atEnd });
    const phone = isPhone(s);
    const why = phone ? '' : await this.liveReason();
    let exact = !this.semis || store.pdfKeys(s).includes(this.semis);
    if (!exact && !phone && !why && s.hasPdf && canEngrave(s)) exact = await this.engrave(this.semis);
    const want = !s.hasPdf || (!exact && s.hasXml) || phone ? 'live' : 'page';
    await this.setMode(want, { atEnd });
  }

  docName() { return this.partName ? 'part:' + this.partName : 'score'; }

  // why this part should not be shown from its PDF ('' when it is right): see prepare.js
  async liveReason() { return this.noteEd ? '' : liveReason(this.score, this.partName); }

  async setMode(mode, { atEnd = false, chosen = false } = {}) {
    if (this.editing && mode !== 'live') this.stopEdit();
    const s = this.score;
    if (chosen) store.updateMeta(this.scoreId, { view: mode === 'chords' ? 'chords' : mode === 'live' ? 'live' : null });
    if (mode === 'chords' && !this.chords) mode = s.hasPdf ? 'page' : 'live';
    if (mode === 'page' && !s.hasPdf) { toast(t('לשיר הזה אין PDF – רק מצב חי')); mode = 'live'; }
    if (mode === 'page') {
      const why = await this.liveReason();
      const said = s.id + '|' + this.partName;
      // chosen by hand: the PDF is shown, with a warning
      if (why && chosen) toast(t('שימו לב: ה-PDF הזה בצליל קונצרטי או לא בטון של הכלי שלך'));
      else if (why) { mode = 'live'; if (this._liveSaid !== said) toast(why); }
      this._liveSaid = said;
    }
    if (mode === 'live' && !s.hasXml) { toast(t('מצב חי צריך MusicXML. ב-MuseScore: ייצוא ← MusicXML, וייבוא מחדש')); mode = 'page'; }
    if (this.engine) { this.engine.destroy(); this.engine = null; }
    this.stage.replaceChildren();
    this.mode = mode;
    this.el.classList.toggle('mode-live', mode === 'live');
    this.el.classList.toggle('mode-chart', mode === 'chords');
    if (mode === 'live') {
      const { LiveEngine } = await import('./live.js');
      this.engine = new LiveEngine(this);
    } else if (mode === 'chords') {
      const { ChartEngine } = await import('./chart.js');
      this.engine = new ChartEngine(this);
    } else {
      this.engine = new PageEngine(this);
    }
    this.renderChrome();
    try {
      await this.engine.open();
      if (atEnd) this.engine.goEnd(); else this.engine.layout();
    } catch (e) {
      console.error(e);
      this.stage.replaceChildren(h('div', { class: 'stage-msg' }, h('p', {}, t('לא הצלחתי לפתוח את התווים')), h('p', { class: 'hint' }, String(e.message || e))));
    }
    this.renderChrome();
    if (this.chrome && !this.perform) { clearTimeout(this._hide); this._hide = setTimeout(() => this.toggleChrome(false), 2500); }
    bandReport(this);
  }

  // band: go where the leader is (by measure, so every part turns at the same place)
  followTo(measure, frac) {
    if (!this.engine || !this.engine.goMeasure) return;
    if (this.annot && this.annot.editing) return;
    if (this.engine.goMeasure(measure, frac)) this.afterTurn(true);
  }
  renderBandBadge() {
    if (!this.top) return;
    const b = this.top.querySelector('.band-badge');
    const label = bandLabel();
    if (b) { b.querySelector('span').textContent = label || t('להקה'); b.classList.toggle('on', !!band.role); }
    this.paintFollow();
  }
  // in a show with a band: following on or off in one tap (the leader for everyone, a musician for itself).
  // One button kept and repainted in place, so a tap is never lost under a new copy of it
  followChip() {
    if (!this._follow) {
      this._follow = h('button', { class: 'ps-follow' });
      this._follow.onclick = e => {
        e.stopPropagation();
        if (band.role === 'leader') {
          const on = !leadOpts().lead;
          setLeadOpt('lead', on);
          toast(on ? t('הנגנים עוקבים אחריך') : t('המעקב כבוי: כל נגן עובר בשירים לבד'), 2500);
        } else if (band.role === 'member') {
          if (!band.leader) return toast(t('אין חיבור ללידר כרגע. מנסה להתחבר שוב לבד, ובינתיים מדפדפים לבד'), 3000);
          if (band.last && band.last.lead === false) return toast(t('הלידר כיבה את המעקב: כל נגן עובר לבד'), 2500);
          const on = !band.follow;
          setFollow(on);
          toast(on ? t('עוקב אחרי הלידר') : t('המעקב כבוי: אתה מדפדף ועובר שירים לבד'), 2500);
        }
      };
    }
    this.paintFollow();
    return this._follow;
  }
  paintFollow() {
    const b = this._follow; if (!b) return;
    let on = false; let label = '';
    if (band.role === 'leader') { on = leadOpts().lead; label = on ? t('מעקב: פועל') : t('מעקב: כבוי'); }
    else if (band.role === 'member') {
      const leaderOff = band.last && band.last.lead === false;
      on = !leaderOff && band.follow;
      label = !band.leader ? t('לא מחובר') : leaderOff ? t('כל אחד לבד') : on ? t('עוקב אחרי הלידר') : t('לא עוקב');
      if (!band.leader) on = false;
    }
    b.hidden = !band.role;
    b.classList.toggle('on', on);
    b.textContent = label; b.setAttribute('aria-label', label);
    b.title = band.role === 'leader' ? t('האם השיר והדף שלך עוברים לכל הנגנים') : t('האם לעבור עם הלידר לשיר ולדף שלו');
  }

  // ---------------------------------------------------------------- navigation
  async next() {
    if (this.annot && this.annot.editing) return;
    if (this.engine && this.engine.next()) return this.afterTurn();
    if (this.setlist && this.index < this.setlist.items.length - 1) return this.gotoItem(this.index + 1);
    this.nudge();
  }
  async prev() {
    if (this.annot && this.annot.editing) return;
    if (this.engine && this.engine.prev()) return this.afterTurn();
    if (this.setlist && this.index > 0) return this.gotoItem(this.index - 1, true);
    this.nudge();
  }
  async gotoItem(i, atEnd = false) {
    // the note editor works on one song: finish it before moving on
    if (this.noteEd) { toast(t('קודם מסיימים את עריכת התווים (שמירה או סיום)')); this.nudge(); return; }
    this.index = i;
    this.scoreId = this.setlist.items[i].scoreId;
    await this.loadSong({ atEnd });
  }
  afterTurn(remote = false) { this.updateIndicator(); this.renderStrip(); if (!remote) bandReport(this); }
  nudge() { this.stage.classList.remove('nudge'); void this.stage.offsetWidth; this.stage.classList.add('nudge'); }

  onKey(e) {
    if (e.target.closest && e.target.closest('input, textarea, select')) return;
    const st = store.state.settings;
    if (st.keysNext.includes(e.key)) { e.preventDefault(); this.next(); }
    else if (st.keysPrev.includes(e.key)) { e.preventDefault(); this.prev(); }
    else if (e.key === 'Escape') { if (this.noteEd) this.stopNoteEdit(); else if (this.annot.editing) this.stopPencil(); else if (!this.locked) this.close(); }
  }

  bindStage() {
    let sx = 0, sy = 0, st = 0, multi = false;
    // bars: a long press picks them, a double tap opens one to write in (bargest.js)
    this.gest = new BarGestures(this);
    this.stage.addEventListener('pointermove', e => this.gest.move(e));
    this.stage.addEventListener('pointercancel', () => this.gest.cancel());
    // (once bars are being picked, the finger no longer scrolls the page under it)
    this.stage.addEventListener('touchmove', e => { if (this.gest.fired) e.preventDefault(); }, { passive: false });
    this.stage.addEventListener('contextmenu', e => { if (this.mode !== 'page') e.preventDefault(); });
    this.stage.addEventListener('pointerdown', e => {
      if (e.target.closest('.annot.editing') && !(store.state.settings.pencilOnly && e.pointerType === 'touch')) return;
      sx = e.clientX; sy = e.clientY; st = Date.now(); multi = !e.isPrimary;
      this.gest.down(e);
    });
    this.stage.addEventListener('pointerup', e => {
      if (this.gest.up()) return;
      if (!e.isPrimary || multi) return;
      if (e.target.closest('.annot.editing') && !(store.state.settings.pencilOnly && e.pointerType === 'touch')) return;
      if (e.target.closest('button, a, input, select')) return;
      const dx = e.clientX - sx; const dy = e.clientY - sy; const dt = Date.now() - st;
      const editing = this.annot && this.annot.editing;
      const scrollMode = this.mode === 'live' && this.engine && this.engine.scroll;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 600) {
        // swipe: finger moving left reveals the next page (like a book)
        this.swipedAt = Date.now();
        if (dx < 0) this.next(); else this.prev();
        return;
      }
      // note editing: a tap on the music is for the editor
      if (this.noteEd) { if (Math.abs(dx) <= 12 && Math.abs(dy) <= 12 && dt <= 700) this.noteEd.tap(e); return; }
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10 || dt > 500 || editing) return;
      const r = this.stage.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width;
      const zone = x > 0.7 ? 'right' : x < 0.3 ? 'left' : 'mid';
      const act = () => {
        if (zone === 'mid') { if (!this.locked) this.toggleChrome(); return; }
        if (scrollMode) return;
        const forward = zone === store.state.settings.nextSide;
        if (forward) this.next(); else this.prev();
      };
      // on a bar the tap waits a moment: a second tap opens the bar instead
      if (this.gest.tap(e)) return;
      act();
    });
  }

  toggleChrome(force) {
    clearTimeout(this._hide);
    this.chrome = force ?? !this.chrome;
    this.el.classList.toggle('chrome', this.chrome);
  }
  setLocked(v) {
    this.locked = v;
    this.el.classList.toggle('locked', v);
    if (v) this.toggleChrome(false);
    toast(v ? t('המסך נעול – רק דפדוף. לחיצה ארוכה על המנעול משחררת') : t('הנעילה שוחררה'));
  }
  blink(accent) {
    if (!this.perform && !this.metroVisual && this.metro.sound) return;
    this.flash.classList.remove('on', 'accent'); void this.flash.offsetWidth;
    this.flash.classList.add('on'); if (accent) this.flash.classList.add('accent');
  }

  // ---------------------------------------------------------------- chrome
  renderChrome() {
    const s = this.score;
    if (!s) return;
    this.el.classList.toggle('chrome', this.chrome);
    this.el.classList.toggle('locked', this.locked);
    this.el.classList.toggle('perform', this.perform);
    const keyLabel = s.keysig != null ? keyAfter(s.keysig, this.semis) : semisLabel(this.semis);
    const parts = s.version.parts;
    const pdfOnly = s.hasPdf && !s.hasXml && !canEngrave(s);
    const guest = !!store.state.guest;
    const top = [
      btn('back', guest ? t('חזרה') : t('חזרה לספרייה'), () => this.close(), 'ghost'),
      h('div', { class: 'vt-title' },
        h('strong', { dir: 'auto' }, s.title),
        this.setlist ? h('span', { class: 'muted' }, `${this.setlist.name} · ${this.index + 1}/${this.setlist.items.length}`) : (s.composer ? h('span', { class: 'muted', dir: 'auto' }, s.composer) : null)),
      // only what is used while playing; the rest is in "more"
      h('div', { class: 'vt-tools' },
        guest ? null : pdfOnly ? h('button', { class: 'vt-text pdf-only', onclick: () => this.pdfOnlySheet() }, t('PDF בלבד'))
          : segmented([{ value: 'page', label: t('דף') }, { value: 'live', label: t('חי') }, ...(this.chords ? [{ value: 'chords', label: t('אקורדים') }] : [])], this.mode, m => this.setMode(m, { chosen: true })),
        guest ? (keyLabel ? h('span', { class: 'vt-text static' }, keyLabel) : null) : h('button', { class: 'vt-text', onclick: () => this.keySheet(), title: t('טון') },
          h('span', {}, keyLabel || t('טון')), this.semis ? h('small', {}, semisLabel(this.semis)) : null),
        (guest ? parts.length > 1 : parts.length || this.mode === 'live' || this.mode === 'chords') ? h('button', { class: 'vt-text vt-part', onclick: () => this.partSheet(), title: t('פרט') }, ...(this.partName || '').split(' + ').map(n => instIcon(n, { score: true })), h('span', { dir: 'auto' }, this.partName || t('פרטיטורה')), this.treble && this.mode === 'live' ? h('small', { class: 'vt-readkey' }, t('מפתח סול')) : null, this.mode !== 'page' && this.engine && this.engine.readKey && this.engine.readKey() ? h('small', { class: 'vt-readkey' }, t('ב-{key}', { key: readKeyLabel(this.engine.readKey()) })) : null) : null,
        this.mode === 'page' && !guest ? btn('pen', t('עיפרון'), () => this.startPencil(), 'ghost') : null,
        (this.mode === 'chords' || this.mode === 'live') && !guest ? btn('pen', t('עריכה'), () => this.toggleEdit(), 'ghost' + (this.editing || (this.engine && this.engine.writer) ? ' on' : '')) : null,
        guest ? null : btn('share', t('שיתוף'), () => this.shareSheet(), 'ghost'),
        fullscreenButton(),
        this.mode === 'live' ? btn('play', t('ניגון'), () => this.engine.playSheet && this.engine.playSheet(), 'ghost') : null,
        // a running metronome stays in reach so it can be stopped
        this.metro.running ? btn('metronome', t('מטרונום'), () => this.metroSheet(), 'ghost on') : null,
        h('button', { class: 'btn ghost band-badge' + (band.role ? ' on' : ''), onclick: () => openBand(), title: t('להקה'), 'aria-label': t('להקה') }, icon('sync'), band.role ? h('span', {}, bandLabel()) : null),
        guest ? null : btn('more', t('עוד'), () => this.moreSheet(), 'ghost')),
    ];
    this.top.replaceChildren(...top);
    this.renderBottom();
    this.renderStrip();
  }

  renderBottom() {
    const jumps = this.engine ? this.engine.jumps() : [];
    const bar = h('div', { class: 'jumpbar', role: 'navigation', 'aria-label': t('קפיצה לחלק') },
      ...jumps.map(j => h('button', { class: 'jump', onclick: () => { this.engine.go(j); this.afterTurn(); } }, j.label)),
      this.mode === 'page' ? h('button', { class: 'jump add', onclick: () => this.addBookmark(), 'aria-label': t('סימניה חדשה') }, '+') : null);
    this.indicator = h('span', { class: 'indicator' });
    const review = this.annot && this.mode === 'page' ? this.annot.reviewCount() : 0;
    bar.dir = 'ltr';
    this.indicator.dir = 'ltr';
    this.bottom.replaceChildren(...[bar,
      review ? h('button', { class: 'btn labeled warn', onclick: () => this.reviewSheet() }, t('{n} הערות לבדיקה', { n: review })) : null,
      this.indicator].filter(Boolean));
    this.updateIndicator();
  }
  updateIndicator() { if (this.indicator && this.engine) this.indicator.textContent = this.engine.label(); }

  renderStrip() {
    if (!this.perform) { this.strip.replaceChildren(); return; }
    const s = this.score;
    const nextItem = this.setlist && this.setlist.items[this.index + 1];
    const ns = nextItem && store.scoreById(nextItem.scoreId);
    const clock = h('span', { class: 'clock' });
    // set timer: how long the set has run, and roughly how long the songs after this one take
    const l = this.setlist;
    const timer = l ? h('button', { class: 'ps-timer', 'aria-label': t('זמן הסט. לחיצה ארוכה מאפסת') }) : null;
    let left = 0, leftExact = true, leftKnown = false;
    if (l) for (const it of l.items.slice(this.index + 1)) { const d = itemSeconds(it); if (d) { left += d.sec; leftKnown = true; leftExact = leftExact && d.exact; } else leftExact = false; }
    const tick = () => {
      clock.textContent = new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
      if (timer) timer.replaceChildren(h('span', { dir: 'ltr' }, '⏱ ' + fmtDur((Date.now() - setStart(l.id)) / 1000)),
        leftKnown ? h('span', { class: 'ps-left' }, ' · ' + t('נותר') + ' ', h('span', { dir: 'ltr' }, (leftExact ? '' : '≈') + fmtDur(left))) : '');
    };
    if (timer) {
      onLongPress(timer, () => { setStart(l.id, true); tick(); toast(t('זמן הסט אופס')); }, 800);
      timer.onclick = () => toast(t('הזמן מתחילת הסט, ובערך כמה נשאר אחרי השיר הזה. לחיצה ארוכה מאפסת'));
    }
    tick(); clearInterval(this._clock); this._clock = setInterval(tick, 1000);
    const item = this.item;
    this.strip.replaceChildren(...[
      this.mode === 'page' && this.engine && this.engine.transposedMissing ? h('span', { class: 'ps-warn' }, t('⚠ מוצג בטון המקורי') + (s.keysig != null ? ` (${keyName(s.keysig)})` : '')) : null,
      h('span', { class: 'ps-now', dir: 'auto' }, h('b', {}, s.title), s.keysig != null ? [' · ', h('bdi', { dir: 'ltr' }, keyAfter(s.keysig, this.semis))] : '',
        item && item.note ? h('em', {}, ' · ' + item.note) : ''),
      ns ? h('span', { class: 'ps-next', dir: 'auto' }, t('הבא:') + ' ', h('b', {}, ns.title),
        ns.keysig != null ? [' · ', h('bdi', { dir: 'ltr' }, keyAfter(ns.keysig, nextItem.semis ?? store.metaFor(ns.id).semis ?? 0))] : '') : h('span', { class: 'ps-next' }, this.setlist ? t('שיר אחרון') : ''),
      this.engine ? h('span', { class: 'ps-page', dir: 'ltr' }, this.engine.label()) : null,
      timer,
      clock,
      this.followChip(),
      fullscreenButton('btn ghost ps-fs'),
      h('button', { class: 'btn ghost ps-exit', 'aria-label': t('לחיצה ארוכה ליציאה ממצב הופעה') }, icon('close')),
    ].filter(Boolean));
    const exit = $('.ps-exit', this.strip);
    onLongPress(exit, () => this.close(), 800);
    exit.onclick = () => toast(t('לחיצה ארוכה ליציאה ממצב הופעה'));
  }

  // ---------------------------------------------------------------- sheets
  // what a song that is only a PDF can and cannot do, and how to get the rest
  pdfOnlySheet() {
    const s = this.score;
    const sh = sheet(t('PDF בלבד'), h('div', {},
      h('p', {}, t('השיר הזה הוא PDF בלבד: הוא מוצג בדיוק כמו שהוא. עיפרון, דפדוף, סימניות, סטליסטים ומצב הופעה עובדים כרגיל.')),
      h('p', {}, t('בלי MusicXML אין שינוי טון, אין מצב חי ואין עריכת תווים. בלהקה הנגנים עוברים לאותו מקום בשיר בקירוב (לפי העמוד), לא לאותה תיבה.')),
      h('p', { class: 'hint' }, t('כדי לקבל הכול: לייצא מ-MuseScore גם MusicXML (או את קובץ ה-MuseScore עצמו) ולייבא שוב באותו שם.')),
      s.version.score && !s.version.parts.length ? h('div', { class: 'row' }, h('button', { class: 'btn labeled', onclick: async () => { sh.close(); (await import('./split.js')).openSplit(this.scoreId, () => this.loadSong({})); } }, icon('parts'), t('חלוקה לפרטים'))) : null));
  }
  keySheet() {
    const s = this.score;
    const base = s.keysig;
    const sl = h('div', { class: 'keys' });
    for (let i = -6; i <= 6; i++) {
      const exact = i === 0 || store.pdfKeys(s).includes(i) || canEngrave(s);
      const b = h('button', { class: 'keyb' + (i === this.semis ? ' on' : '') + (exact && s.hasPdf ? ' exact' : '') },
        h('b', {}, base != null ? keyAfter(base, i) : semisLabel(i)), h('small', {}, semisLabel(i) + (i && exact && s.hasPdf ? ' · PDF' : '')));
      b.onclick = () => { sh.close(); this.applySemis(i); };
      sl.append(b);
    }
    const note = canEngrave(s) ? t('כל טון נכתב כאן באייפד על ידי MuseScore, בעיצוב המקורי, ונשמר לפעם הבאה.')
      : (s.hasPdf ? t('טונים עם PDF מוצגים בעיצוב המקורי של MuseScore.') + ' ' : '') + (s.hasXml
      ? t('טון אחר מוצג במצב חי, ש-MuseScore מצייר בטון החדש.')
      : t('לשיר הזה אין MusicXML, ולכן טון אחר אפשרי רק אחרי ייצוא מ-MuseScore.'));
    const sh = sheet(t('טון'), h('div', {}, sl,
      base != null ? h('p', { class: 'hint' }, t('טון מקורי: {key}', { key: keyName(base) })) : null,
      h('p', { class: 'hint' }, note),
      this.item ? h('p', { class: 'hint' }, t('הטון נשמר לשיר הזה בתוך הסטליסט.')) : null));
  }
  // MuseScore (on the iPad) engraves the song in another key from its .mscz
  async engrave(semis) {
    try { await engraveKey(this.scoreId, semis); return true; }
    catch (e) { console.error(e); toast(t('MuseScore לא הצליח לכתוב את הטון: {err}', { err: e.message }), 5000); return false; }
  }
  async applySemis(i) {
    const s = this.score;
    // a chord chart is in any key at once
    if (this.mode === 'chords') { this.semis = i; return this.setMode('chords'); }
    let exact = s.hasPdf && (i === 0 || store.pdfKeys(s).includes(i));
    if (!exact && canEngrave(s)) exact = await this.engrave(i);
    if (!exact && !s.hasXml) return toast(t('הטון הזה עוד לא יוצא מ-MuseScore, ואין MusicXML למצב חי'));
    const was = this.semis;
    this.semis = i;
    // a key MuseScore exported → its exact PDF; any other key → live
    let mode = this.mode;
    if (!exact && mode === 'page') { mode = 'live'; toast(t('הטון הזה מוצג במצב חי (עוד אין לו PDF מ-MuseScore)')); }
    else if (exact && was !== i && mode === 'live' && s.hasPdf) mode = 'page';
    await this.setMode(mode);
  }
  partSheet() {
    const s = this.score;
    const parts = this.mode !== 'page' ? (this.engine.partList ? this.engine.partList() : []) : s.version.parts.map(p => p.name);
    const cur = this.partName; const tre = this.treble && this.mode === 'live';
    // keyboards (two staves): also with the treble staff alone. Live mode knows the staves; on the PDF page, by name
    const two = this.mode === 'live' && this.engine.parts ? new Set(this.engine.parts.filter(p => p.staves > 1).map(p => p.name))
      : new Set(this.mode === 'page' && s.hasXml && !store.state.guest ? parts.filter(n => KEYS_RE.test(n)) : []);
    const list = h('div', { class: 'list' },
      h('button', { class: 'li' + (!cur ? ' on' : ''), onclick: () => pick('') }, withInst('', t('פרטיטורה מלאה'), { score: true })),
      ...parts.flatMap(n => [
        h('button', { class: 'li' + (n === cur && !tre ? ' on' : ''), dir: 'auto', onclick: () => pick(n) }, withInst(n)),
        two.has(n) ? h('button', { class: 'li sub' + (n === cur && tre ? ' on' : ''), dir: 'auto', onclick: () => pick(n, true) }, withInst(n, t('{name}: מפתח סול בלבד', { name: n }))) : null,
        two.has(n) ? h('button', { class: 'li sub danger', dir: 'auto', onclick: () => { sh.close(); this.dropBass(n); } }, h('span', {}, t('מחיקת שורת מפתח פה מהקובץ…'))) : null]));
    const extra = this.mode === 'live' && this.engine.comboPicker ? this.engine.comboPicker(() => sh.close()) : null;
    const sh = sheet(t('פרט'), h('div', {}, list, extra,
      h('p', { class: 'hint' }, t('פרט ברירת המחדל נבחר לפי הכלי שלך בהגדרות.'))));
    const pick = (n, treble = false) => { sh.close(); this.partName = n; if (treble) this.treble = true; this.setMode(treble ? 'live' : this.mode); };
  }
  // the lower staff of a keyboard part out of the song's file for good (a new version; the one before stays)
  async dropBass(name) {
    const s = this.score; const mode = this.mode;
    if (!await confirmBox(t('למחוק את שורת מפתח פה של "{name}" מקובץ השיר? כל התווים שבה יימחקו, בפרטיטורה ובתפקיד. הגרסה הקודמת נשארת בהיסטוריית הגרסאות.', { name }), t('מחיקה'), true)) return;
    toast(t('שומר…'), 60000);
    try {
      const { dropLowerStaves, xmlToEditable } = await import('./live.js');
      let bytes;
      if (s.version.mscz) bytes = new Uint8Array(await store.blobBuffer(s.version.mscz.key));
      else if (mode === 'live' && this.engine && this.engine.editableMscz) bytes = await this.engine.editableMscz();
      else bytes = await xmlToEditable(await store.loadXml(s), { title: s.title, composer: s.composer });
      const r = await dropLowerStaves(bytes, name);
      const { saveEdited } = await import('./importer.js');
      const res = await saveEdited(this.scoreId, r.bytes, []);
      this.partName = this.partName;   // (the part stays; "treble only" is no longer needed)
      toast(res.status === 'same' ? t('אין שינוי בקובץ') : r.chords ? t('נשמר: גרסה {v}. {n} אקורדים שהיו כתובים על השורה נמחקו איתה', { v: this.score.version.v, n: r.chords }) : t('נשמר: גרסה {v}', { v: this.score.version.v }), 5000);
      await this.loadSong({});
      if (this.mode !== mode && mode !== 'page') await this.setMode(mode);
    } catch (err) { console.error(err); toast(t('השמירה נכשלה: {msg}', { msg: err.message || err }), 7000); }
  }
  // ---------------------------------------------------------------- sharing a song
  // Which parts, in which format: PDF (one file for each part picked, in the key shown when MuseScore made
  // it), MusicXML (one file with the parts picked), the MuseScore file, or a .medalioz for this app (the last
  // two hold the whole song). Handed to the iPad's own share sheet; on a computer the files are downloaded.
  shareSheet() {
    const s = this.score; const ver = s.version;
    const names = this.mode !== 'page' && this.engine && this.engine.partList ? this.engine.partList() : ver.parts.map(p => p.name);
    const CHART = '\u0000chart';
    const has = { pdf: !!(ver.score || ver.parts.length || s.hasXml), xml: !!ver.xml, mscz: !!ver.mscz, medalioz: true };
    let fmt = has.pdf ? 'pdf' : has.xml ? 'xml' : 'medalioz';
    const picked = new Set([this.partName && !this.partName.includes(' + ') && names.includes(this.partName) ? this.partName : '']);
    const safe = x => String(x || 'song').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'song';
    const list = h('div', { class: 'list' }); const note = h('p', { class: 'hint' }); const go = h('button', { class: 'btn labeled primary big' }, icon('share'), t('שיתוף'));
    const draw = () => {
      const per = fmt === 'pdf' || fmt === 'xml';
      const row = (key, label) => {
        const cb = h('input', { type: 'checkbox', class: 'switch' }); cb.checked = picked.has(key); cb.disabled = !per;
        cb.onchange = () => { cb.checked ? picked.add(key) : picked.delete(key); go.disabled = per && !picked.size; };
        return h('label', { class: 'field toggle' + (per ? '' : ' off') }, key && key !== CHART ? withInst(key) : withInst('', label, { score: true }), cb);
      };
      // (a PDF only of what MuseScore exported; the MusicXML has no "full score" apart from all its parts)
      const rows = [];
      if (fmt !== 'pdf' ? true : !!ver.score) rows.push(row('', t('פרטיטורה מלאה')));
      for (const n of (fmt === 'pdf' ? ver.parts.map(p => p.name) : names)) rows.push(row(n));
      // the chord chart alone, as a PDF made here (the key, part and layout it is shown with)
      if (fmt === 'pdf' && s.hasXml) rows.push(row(CHART, t('צ׳ארט אקורדים בלבד')));
      list.replaceChildren(...rows);
      note.textContent = fmt === 'mscz' ? t('קובץ MuseScore אחד שמכיל את הפרטיטורה ואת כל הפרטים.') : fmt === 'medalioz' ? t('קובץ לאפליקציה הזאת: השיר כולו, עם כל הקבצים שלו.')
        : fmt === 'xml' ? t('קובץ MusicXML אחד עם הפרטים שנבחרו.') : this.semis ? t('PDF לכל פרט שנבחר, בטון המוצג אם MuseScore ייצא אותו.') : t('PDF לכל פרט שנבחר.');
      // (what is picked and has no row in this format is not shared)
      const shown = new Set([...list.querySelectorAll('input')].map((cb, i) => (cb.checked ? i : -1)).filter(i => i >= 0));
      go.disabled = per && !shown.size;
    };
    const seg = segmented([{ value: 'pdf', label: 'PDF' }, { value: 'xml', label: 'MusicXML' }, { value: 'mscz', label: 'MuseScore' }, { value: 'medalioz', label: 'Medalioz' }].filter(o => has[o.value]), fmt, v => { fmt = v; draw(); });
    const sh = sheet(t('שיתוף "{title}"', { title: s.title }), h('div', { class: 'cc-barmenu' }, h('div', { class: 'field' }, h('span', {}, t('פורמט')), seg), h('h4', {}, t('מה לשתף')), list, note, go));
    draw();
    go.onclick = async () => {
      go.disabled = true; toast(t('מכין את הקובץ…'), 20000);
      try {
        const files = []; const title = safe(s.title);
        if (fmt === 'pdf') {
          // shown in another key: the PDFs in that key (MuseScore engraves them here when there are none yet)
          let set = ver;
          if (this.semis) {
            if (ver.mscz) { toast(t('MuseScore כותב את ה-PDF בטון המוצג…'), 60000); const { engraveKey } = await import('./importer.js'); await engraveKey(this.scoreId, this.semis, { quiet: true }); }
            set = (store.scoreById(this.scoreId).version.transposed || {})[this.semis] || null;
            if (!set) throw new Error(t('אין PDF בטון המוצג (לשיר אין קובץ MuseScore). אפשר לשתף בטון המקורי, או את צ׳ארט האקורדים'));
          }
          for (const key of picked) {
            if (key === CHART) { const { chartPdf } = await import('./chartpdf.js'); files.push(new File([await chartPdf(this)], `${title} - ${safe(t('אקורדים'))}.pdf`, { type: 'application/pdf' })); continue; }
            const ref = key ? set.parts.find(p => p.name === key) : set.score;
            if (!ref || !ref.pdfKey) continue;
            files.push(new File([await store.blobBuffer(ref.pdfKey)], (key ? `${title} - ${safe(key)}` : title) + '.pdf', { type: 'application/pdf' }));
          }
        } else if (fmt === 'xml') {
          let xml = await store.loadXml(s); let tag = '';
          if (!picked.has('') && picked.size) {
            const { nameKey } = await import('./live.js');
            const want = new Set([...picked].map(nameKey));
            const d = new DOMParser().parseFromString(xml, 'application/xml');
            const keep = new Set([...d.querySelectorAll('part-list > score-part')].filter(sp => want.has(nameKey((sp.querySelector('part-name') || {}).textContent || ''))).map(sp => sp.getAttribute('id')));
            if (keep.size) {
              for (const el of [...d.querySelectorAll('part-list > score-part'), ...d.querySelectorAll('score-partwise > part')]) if (!keep.has(el.getAttribute('id'))) el.parentNode.removeChild(el);
              xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(d).replace(/^\s*<\?xml[^>]*\?>\s*/, '');
              tag = ' - ' + [...picked].map(safe).join(', ');
            }
          }
          files.push(new File([xml], title + tag + '.musicxml', { type: 'application/vnd.recordare.musicxml+xml' }));
        } else if (fmt === 'mscz') files.push(new File([await store.blobBuffer(ver.mscz.key)], title + '.mscz', { type: 'application/octet-stream' }));
        else {
          const { buildMedalioz } = await import('./medalioz.js');
          const r = await buildMedalioz({ name: s.title, items: [{ scoreId: s.id }] });
          files.push(new File([r.bytes], title + '.medalioz', { type: 'application/octet-stream' }));
        }
        if (!files.length) throw new Error(t('אין קובץ כזה לפרטים שנבחרו'));
        toast('');
        sh.close();
        if (navigator.canShare && navigator.canShare({ files })) await navigator.share({ files }).catch(e => { if (e.name !== 'AbortError') throw e; });
        else for (const f of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
        return files.map(f => f.name);
      } catch (err) { console.error(err); go.disabled = false; toast(t('השיתוף נכשל: {msg}', { msg: err.message || err }), 5000); }
    };
    return { go, pick: (k, on) => { on ? picked.add(k) : picked.delete(k); draw(); }, format: v => { fmt = v; draw(); }, state: () => ({ fmt, picked: [...picked], formats: Object.keys(has).filter(k => has[k]), rows: [...list.querySelectorAll('label')].map(l => l.textContent.trim()) }) };
  }

  // ---------------------------------------------------------------- edit mode (the pencil at the top)
  // One mode for all editing. In the chord chart: chords written by hand, and the bars (hold: pick them and
  // choose what to do; double tap: write the bar's notes). In Live: the same bar gestures, and the note
  // editor for what handwriting does not cover. Outside it nothing edits, and a tap turns the page at once.
  // quiet: coming back into it after a save (no opening hint over the "saved" message)
  async startEdit(quiet = false) {
    if (store.state.guest || this.perform) return;
    if (this.gest) this.gest.reset();
    if (this.mode === 'chords') { if (this.engine && this.engine.startWrite) await this.engine.startWrite(quiet); this.renderChrome(); return; }
    if (this.mode !== 'live' || this.noteEd) return;
    this.editing = true; this.el.classList.add('bar-editing');
    if (!this.editDock) {
      this.editDock = h('div', { class: 'cc-dock', dir: 'auto' },
        h('button', { class: 'btn labeled', onclick: () => this.stopEdit() }, t('סיום')),
        h('button', { class: 'btn ghost', title: t('עמוד קודם'), onclick: () => this.prev() }, '‹'),
        h('span', { class: 'cc-dock-hint' }, t('החזקה על תיבה: סימון ופעולות · הקשה כפולה: כתיבת תווים')),
        h('button', { class: 'btn ghost', title: t('עמוד הבא'), onclick: () => this.next() }, '›'),
        h('button', { class: 'btn labeled', onclick: () => { this.stopEdit(); this.startNoteEdit(); } }, t('עריכה מדויקת')));
      this.el.append(this.editDock);
    }
    this.renderChrome();
  }
  stopEdit() {
    this.editing = false; this.el.classList.remove('bar-editing');
    if (this.editDock) { this.editDock.remove(); this.editDock = null; }
    if (this.gest) { this.gest.clip = null; this.gest.select(null); }
    this.renderChrome();
  }
  toggleEdit() {
    if (this.mode === 'chords') { const w = this.engine && this.engine.writer; if (w) w.cancel(); else this.startEdit(); return; }
    if (this.editing) this.stopEdit(); else this.startEdit();
  }
  metroSheet() {
    const bpm = h('input', { type: 'number', class: 'input', value: this.metro.bpm, min: 20, max: 320, inputmode: 'numeric' });
    const beats = h('input', { type: 'number', class: 'input', value: this.metro.beats, min: 1, max: 12, inputmode: 'numeric' });
    const apply = () => { this.metro.bpm = Math.max(20, Math.min(320, +bpm.value || 100)); this.metro.beats = Math.max(1, +beats.value || 4); };
    bpm.oninput = apply; beats.oninput = apply;
    const go = h('button', { class: 'btn labeled primary big' }, this.metro.running ? t('עצירה') : t('הפעלה'));
    go.onclick = () => { apply(); const on = this.metro.toggle(); go.textContent = on ? t('עצירה') : t('הפעלה'); this.renderChrome(); };
    let taps = [];
    const tap = h('button', { class: 'btn labeled' }, t('טאפ'));
    tap.onclick = () => {
      const t = performance.now(); taps = taps.filter(x => t - x < 3000); taps.push(t);
      if (taps.length > 1) { bpm.value = Math.round(60000 / ((taps.at(-1) - taps[0]) / (taps.length - 1))); apply(); }
    };
    sheet(t('מטרונום'), h('div', {},
      h('div', { class: 'row' }, h('label', { class: 'field' }, h('span', {}, t('טמפו')), bpm), h('label', { class: 'field' }, h('span', {}, t('פעמות בתיבה')), beats)),
      h('div', { class: 'row' }, go, tap),
      h('div', { class: 'field' }, h('span', {}, t('חלוקה')), segmented([{ value: 1, label: '♩' }, { value: 2, label: '♪♪' }, { value: 3, label: t('טריולה') }, { value: 4, label: '16' }], this.metro.sub, v => { this.metro.sub = v; store.setSetting('metroSub', v); })),
      toggle(t('צליל (כבוי: רק הבהוב, בשקט)'), this.metro.sound, v => { this.metro.sound = v; store.setSetting('metroSound', v); }),
      toggle(t('הבהוב על המסך'), this.metroVisual || this.perform, v => { this.metroVisual = v; }),
      h('p', { class: 'hint' }, t('הטמפו מהקובץ: {tempo}', { tempo: this.score.tempo || '—' }))));
  }
  displaySheet() {
    const st = store.state.settings;
    const rerender = () => this.engine && this.engine.layout(true);
    const body = h('div', {},
      h('div', { class: 'field' }, h('span', {}, t('רקע')), segmented([{ value: 'normal', label: t('רגיל') }, { value: 'night', label: t('לילה') }, { value: 'sepia', label: t('ספיה') }], st.theme, v => {
        store.setSetting('theme', v); this.el.className = this.el.className.replace(/theme-\w+/, 'theme-' + v);
      })),
      this.mode === 'page' ? [
        toggle(t('שני עמודים ברוחב'), st.twoUp, v => { store.setSetting('twoUp', v); rerender(); }),
        toggle(t('חיתוך שוליים אוטומטי'), st.crop, v => { store.setSetting('crop', v); rerender(); }),
        toggle(t('חצי עמוד (העליון מתחלף קודם)'), st.halfPage, v => { store.setSetting('halfPage', v); rerender(); }),
      ] : this.engine.displayControls ? this.engine.displayControls() : null);
    sheet(t('תצוגה'), body);
  }
  moreSheet() {
    const s = this.score;
    const go = fn => () => { sh.close(); fn(); };
    const items = [
      h('button', { class: 'li', onclick: go(() => this.metroSheet()) }, icon('metronome'), t('מטרונום')),
      h('button', { class: 'li', onclick: go(() => audioSheet(this.score)) }, icon('audio'), t('הקלטת רפרנס')),
      h('button', { class: 'li', onclick: go(() => this.displaySheet()) }, icon('moon'), t('תצוגה')),
      h('button', { class: 'li', onclick: go(() => this.setLocked(true)) }, icon('lock'), t('נעילת מסך')),
      s.versions.length > 1 ? h('button', { class: 'li', onclick: () => { sh.close(); this.versionsSheet(); } }, icon('history'), t('היסטוריית גרסאות')) : null,
      h('button', { class: 'li', onclick: () => { sh.close(); this.perform = !this.perform; store.state.performing = this.perform; if (this.perform) { this.acquireWake(); this.setLocked(true); this.prepareShow(); } this.renderChrome(); } }, icon('perform'), this.perform ? t('יציאה ממצב הופעה') : t('מצב הופעה')),
      h('button', { class: 'li', onclick: () => { sh.close(); this.addBookmark(); } }, icon('bookmark'), t('סימניה בעמוד הזה')),
      s.hasXml || canEngrave(s) ? h('button', { class: 'li', onclick: () => { sh.close(); this.startNoteEdit(); } }, icon('edit'), t('עריכת תווים')) : null,
      s.version.score && !s.version.parts.length ? h('button', { class: 'li', onclick: async () => { sh.close(); (await import('./split.js')).openSplit(this.scoreId, () => this.loadSong({})); } }, icon('parts'), t('חלוקה לפרטים')) : null,
      h('button', { class: 'li', onclick: async () => { sh.close(); audioCtx(); (await import('./tuner.js')).openTuner(); } }, icon('tuner'), t('טיונר')),
      (this.meta.bookmarks || []).length ? h('button', { class: 'li', onclick: () => { sh.close(); this.bookmarksSheet(); } }, icon('edit'), t('עריכת סימניות')) : null,
    ];
    const sh = sheet(t('עוד'), h('div', { class: 'list' }, ...items));
  }
  versionsSheet() {
    const s = this.score;
    const pinned = this.meta.pinnedV;
    const latest = s.versions.at(-1).v;
    const rows = [...s.versions].reverse().map(v => h('button', {
      class: 'li' + ((pinned || latest) === v.v ? ' on' : ''),
      onclick: async () => { sh.close(); store.updateMeta(this.scoreId, { pinnedV: v.v === latest ? null : v.v }); await this.loadSong({}); toast(v.v === latest ? t('חזרה לגרסה האחרונה') : t('מוצגת גרסה {v}', { v: v.v })); },
    }, h('b', {}, t('גרסה {v}', { v: v.v })), h('span', { class: 'muted' }, ' · ' + fmtDateTime(v.date) + ' · ' + t('{n} עמ׳', { n: v.pages || '?' })), v.v === latest ? h('small', { class: 'badge' }, t('אחרונה')) : null));
    const sh = sheet(t('היסטוריית גרסאות'), h('div', {}, h('div', { class: 'list' }, ...rows),
      h('p', { class: 'hint' }, t('כל ייבוא מחדש של שיר נשמר כגרסה. ההערות עוברות לפי מספר תיבה.'))));
  }
  async addBookmark() {
    if (this.mode !== 'page') return toast(t('סימניות זמינות במצב דף'));
    const { promptBox } = await import('./ui.js');
    const label = await promptBox(t('שם לסימניה (למשל: D.S., Coda, פזמון)'), '');
    if (!label) return;
    const bm = [...(this.meta.bookmarks || []), { page: this.engine.currentPage(), label, doc: this.docName() }];
    store.updateMeta(this.scoreId, { bookmarks: bm });
    this.renderBottom();
  }
  bookmarksSheet() {
    const render = () => h('div', { class: 'list' }, ...(this.meta.bookmarks || []).map((b, i) => h('div', { class: 'li' },
      h('span', {}, `${b.label} · ${t('עמ׳ {n}', { n: b.page + 1 })}`),
      btn('trash', t('מחיקה'), () => { const bm = [...this.meta.bookmarks]; bm.splice(i, 1); store.updateMeta(this.scoreId, { bookmarks: bm }); body.replaceChildren(render()); this.renderBottom(); }, 'ghost'))));
    const body = h('div', {}, render());
    sheet(t('סימניות'), body);
  }
  reviewSheet() {
    const n = this.annot.reviewCount();
    const sh = sheet(t('הערות לבדיקה'), h('div', {},
      h('p', {}, t('{n} הערות לא מצאו את התיבה שלהן בגרסה החדשה. הן מסומנות במסגרת אדומה מקווקוות.', { n })),
      h('div', { class: 'row' },
        h('button', { class: 'btn labeled primary', onclick: () => { this.annot.acceptReview(); sh.close(); this.renderBottom(); } }, t('להשאיר במקום')),
        h('button', { class: 'btn labeled danger', onclick: async () => { if (await confirmBox(t('למחוק את ההערות האלה?'), t('מחיקה'), true)) { this.annot.clearReview(); sh.close(); this.renderBottom(); } } }, t('למחוק')))));
  }

  // ---------------------------------------------------------------- pencil
  startPencil() {
    if (this.mode !== 'page') return toast(t('העיפרון זמין במצב דף'));
    this.annot.setEditing(true);
    this.toggleChrome(false);
    this.el.classList.add('pencil');
    this.pencilBar = this.annot.toolbar(() => this.stopPencil());
    this.el.append(this.pencilBar);
  }
  // ---------------------------------------------------------------- note editing
  // on MuseScore's drawing in live mode: the whole score or one part (a combination of parts is a view only)
  async startNoteEdit() {
    if (this.noteEd) return;
    if (this.annot.editing) this.stopPencil();
    let reset = false;
    if (this.partName && this.partName.includes(' + ')) { this.partName = ''; reset = true; toast(t('עורכים את הפרטיטורה או תפקיד אחד; מוצגת הפרטיטורה')); }
    if (this.mode !== 'live' || reset) await this.setMode('live');
    if (this.mode !== 'live' || !this.engine) return;
    this.pinPart = this.partName;
    this.el.classList.add('noteedit');
    this.toggleChrome(false);
    try {
      this.noteEd = await new ScoreEditor(this).open();
    } catch (e) {
      console.error(e);
      if (this.engine) { this.engine.edit = null; this.engine.onRender = null; }
      this.noteEd = null; this.pinPart = null; this.el.classList.remove('noteedit');
      if (this.engine) this.engine.layout(true);
      return toast(t('לא ניתן לפתוח לעריכה: {msg}', { msg: e.message || e }), 5000);
    }
    toast(t('נוגעים בתו כדי לבחור אותו. N: הזנת תווים'), 3500);
  }
  async stopNoteEdit() {
    if (!this.noteEd || !await this.noteEd.close()) return;
    const saved = this.noteEd.saved;
    this.noteEd = null; this.pinPart = null;
    this.el.classList.remove('noteedit');
    // the song as saved (its newest version), or as it was
    if (saved) await this.loadSong({});
    else if (this.engine) this.engine.layout(true);
  }
  stopPencil() {
    this.annot.setEditing(false);
    this.el.classList.remove('pencil');
    if (this.pencilBar) this.pencilBar.remove();
    this.renderBottom();
  }
}

// ==================================================================== page mode
class PageEngine {
  constructor(v) {
    this.v = v; this.doc = null; this.mpos = null; this.pos = 0; this.cache = new Map(); this.gen = 0;
  }
  source() {
    const s = this.v.score;
    const semis = this.v.semis;
    const ref = store.pdfRef(s, this.v.partName, semis);
    if (!ref) throw new Error(t('לשיר הזה אין PDF'));
    this.transposedMissing = !!semis && !store.pdfKeys(s).includes(semis);
    return { key: ref.pdfKey, loader: () => store.blobBuffer(ref.pdfKey), mpos: ref.layout || null };
  }
  async open() {
    const src = this.source();
    this.src = src;
    this.mpos = src.mpos;
    this.doc = await openPdf(src.key, src.loader);
    this.pos = 0;
  }
  destroy() { this.gen++; this.cache.clear(); }

  spread() {
    const st = store.state.settings; const r = this.v.stage.getBoundingClientRect();
    return st.twoUp && !st.halfPage && r.width > r.height * 1.1 && this.doc.count > 1;
  }
  half() { return store.state.settings.halfPage && !this.spread(); }
  maxPos() {
    const n = this.doc.count;
    if (this.spread()) return Math.ceil(n / 2) - 1;
    if (this.half()) return 2 * (n - 1);
    return n - 1;
  }
  pagesAt(pos) {
    if (this.spread()) return [pos * 2, pos * 2 + 1].filter(i => i < this.doc.count);
    if (this.half()) return pos % 2 === 0 ? [pos / 2] : [(pos + 1) / 2, (pos - 1) / 2]; // [top, bottom]
    return [pos];
  }
  currentPage() { const p = this.pagesAt(this.pos); return this.half() && this.pos % 2 ? p[1] : p[0]; }
  posForPage(i) { return this.spread() ? Math.floor(i / 2) : this.half() ? i * 2 : i; }
  next() { if (this.pos >= this.maxPos()) return false; this.pos++; this.layout(); return true; }
  prev() { if (this.pos <= 0) return false; this.pos--; this.layout(); return true; }
  goEnd() { this.pos = this.maxPos(); this.layout(); }
  go(j) { this.pos = this.posForPage(j.page); this.layout(); }
  // where this screen is in the song: the first measure on the page (and how far through the pages)
  position() {
    if (!this.doc) return null;
    const page = this.currentPage();
    let measure = null;
    if (this.mpos) for (const m of this.mpos.measures) if (m.page === page && (measure == null || m.m < measure)) measure = m.m;
    return { measure, frac: this.doc.count > 1 ? page / (this.doc.count - 1) : 0 };
  }
  // the page that shows a measure (else the same share of the song)
  goMeasure(measure, frac) {
    if (!this.doc) return false;
    let page = null;
    if (measure != null && this.mpos) {
      let best = null;
      for (const m of this.mpos.measures) if (m.m <= measure && (!best || m.m > best.m || (m.m === best.m && m.page < best.page))) best = m;
      if (best) page = best.page;
    }
    if (page == null && frac != null) page = Math.round(frac * (this.doc.count - 1));
    if (page == null) return false;
    const pos = Math.min(this.posForPage(page), this.maxPos());
    // already showing that page (two pages side by side, or half page): stay
    if (this.pagesAt(this.pos).includes(page) || pos === this.pos) return false;
    this.pos = pos; this.layout();
    return true;
  }
  label() {
    if (!this.doc) return '';
    const p = this.pagesAt(this.pos).slice().sort((a, b) => a - b).map(i => i + 1);
    return `${p.join('–')} / ${this.doc.count}`;
  }
  jumps() {
    const out = [];
    const s = this.v.score;
    if (this.mpos) {
      for (const r of s.version.rehearsal || []) {
        // parts with multi-measure rests may not list every measure: take the closest earlier one
        let m = null;
        for (const x of this.mpos.measures) if (x.m <= r.measure && (!m || x.m > m.m)) m = x;
        if (m) out.push({ label: r.label, page: m.page });
      }
    }
    for (const b of this.v.meta.bookmarks || []) if (!b.doc || b.doc === this.v.docName()) out.push({ label: b.label, page: b.page });
    return out;
  }

  async layout(force = false) {
    if (!this.doc) return;
    if (force) this.cache.clear();
    this.pos = Math.min(this.pos, this.maxPos());
    const gen = ++this.gen;
    const stage = this.v.stage;
    const W = stage.clientWidth; const H = stage.clientHeight;
    const pages = this.pagesAt(this.pos);
    const half = this.half() && this.pos % 2 === 1;
    const els = [];
    if (this.spread()) {
      // same note size on both pages: use the smaller of the two fits
      const fits = await Promise.all(pages.map(i => this.fit(i, W / 2, H)));
      const sc = Math.min(...fits);
      for (const i of pages) els.push(await this.pageEl(i, W / 2, H, sc));
    } else {
      for (const i of pages) els.push(await this.pageEl(i, W, H));
    }
    if (gen !== this.gen) return;
    for (const el of els) el.classList.remove('top-half', 'bottom-half');
    const wrap = h('div', { class: 'spread' + (this.spread() ? ' two' : '') + (half ? ' half' : '') });
    if (half) {
      els[0].classList.add('top-half'); els[1].classList.add('bottom-half');
      wrap.append(els[1], els[0], h('div', { class: 'half-line' }));
    } else {
      wrap.append(...els);
    }
    // keep RTL UI from reversing a two-page spread: page order is always left → right
    wrap.dir = 'ltr';
    stage.replaceChildren(wrap);
    for (const el of els) if (el._decorate) el._decorate();
    this.v.updateIndicator(); this.v.renderStrip();
    this.prefetch(W, H);
  }
  async box(i) {
    const full = await this.doc.size(i);
    return cropOn() ? this.doc.crop(i) : { x: 0, y: 0, w: full.w, h: full.h };
  }
  async fit(i, W, H) {
    const b = await this.box(i);
    return Math.min((W - 16) / b.w, (H - 16) / b.h);
  }
  async pageEl(i, W, H, forceScale) {
    const st = store.state.settings;
    const key = `${i}:${Math.round(W)}x${Math.round(H)}:${cropOn()}:${forceScale ? forceScale.toFixed(4) : ''}`;
    if (this.cache.has(key)) return this.cache.get(key);
    const box = await this.box(i);
    const scale = forceScale || await this.fit(i, W, H);
    const canvas = h('canvas', { class: 'pg-canvas' });
    const el = h('div', { class: 'pg', style: { width: box.w * scale + 'px', height: box.h * scale + 'px' } }, canvas);
    await this.doc.render(i, canvas, box, scale);
    el._decorate = () => { el.querySelectorAll('svg.annot').forEach(x => x.remove()); this.v.annot.decorate(el, i, box); };
    this.cache.set(key, el);
    if (this.cache.size > 6) this.cache.delete(this.cache.keys().next().value);
    return el;
  }
  async prefetch(W, H) {
    // render the next turn ahead of time so the pedal feels instant
    const gen = this.gen;
    if (this.pos < this.maxPos()) {
      await new Promise(r => setTimeout(r, 60));
      if (gen !== this.gen) return;
      const nx = this.pagesAt(this.pos + 1);
      if (this.spread()) {
        const sc = Math.min(...await Promise.all(nx.map(i => this.fit(i, W / 2, H))));
        for (const i of nx) { if (gen !== this.gen) return; await this.pageEl(i, W / 2, H, sc); }
      } else for (const i of nx) { if (gen !== this.gen) return; await this.pageEl(i, W, H); }
    }
  }
}
