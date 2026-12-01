// A guest: a musician who scanned the leader's public QR with the phone's camera and came to the site.
// One question (which instrument), then the phone joins the band and gets the PDFs of that instrument's part
// in the keys of the show (guestpack.js). Nothing is engraved on the phone. The PDFs are deleted when the
// guest leaves, when the leader ends the show, or the next time the site opens without the link.
import { h, toast, icon, fullscreenButton, confirmBox } from './ui.js';
import * as store from './store.js';
import { t } from './i18n.js';
import { PICKS, drawingOf, instIcon } from './instruments.js';
import { band, onBand, joinByRelay, leaveBand, setFollow, waiting, closeTo } from './band.js';
import { currentViewer, openViewer } from './viewer.js';
import { purgeGuest } from './guestpack.js';

// the meeting place in the link (#j=<topic>.<key>), or null
export function linkToken(hash = location.hash) {
  const m = String(hash || '').match(/[#&]j=(ms[A-Za-z0-9_-]{10,40})\.([A-Za-z0-9_-]{20,24})/);
  return m ? { token: `j=${m[1]}.${m[2]}`, topic: m[1] } : null;
}

const remember = (topic, v) => { try { sessionStorage.setItem('guest:' + topic, JSON.stringify(v)); } catch { /* private mode */ } };
const recall = topic => { try { return JSON.parse(sessionStorage.getItem('guest:' + topic) || 'null'); } catch { return null; } };
const lastName = () => { try { return localStorage.getItem('guestName') || ''; } catch { return ''; } };

let root = null; let off = null;
const g = () => store.state.guest;

export async function startGuest(link) {
  document.body.classList.add('guest-mode');
  store.state.guest = { topic: link.topic, token: link.token, instrument: null, words: '', name: lastName(), status: 'pick' };
  await purgeGuest(link.topic);
  const was = recall(link.topic);
  if (was && was.instrument != null) { Object.assign(g(), was); connect(); }
  if (!off) off = onBand(() => { if (!currentViewer()) home(); });
  home();
}

function choose(he, words) {
  const name = (document.querySelector('.guest-name') || {}).value;
  Object.assign(g(), { instrument: he, words, name: (name || '').trim() });
  try { localStorage.setItem('guestName', g().name); } catch { /* private mode */ }
  remember(g().topic, { instrument: he, words, name: g().name, partIdx: null });
  connect();
}

// the leader may not be sharing yet (a link sent ahead) or may be gone for a while: the phone keeps trying by
// itself, and what it already has stays open to play from
async function connect() {
  const x = g(); if (!x || x.busy) return;
  x.busy = true;
  if (x.status !== 'on') x.status = 'connecting';
  home();
  let ok = false;
  try { ok = await joinByRelay(x.token); } catch (e) { console.warn(e); }
  x.busy = false;
  if (g() !== x || x.status === 'ended' || x.instrument == null) return;
  x.status = ok ? 'on' : 'waiting';
  home();
}
setInterval(() => {
  const x = g();
  if (!x || x.busy || x.status === 'ended' || x.status === 'pick' || x.instrument == null) return;
  if (band.leader || band.retrying || document.visibilityState === 'hidden') return;
  connect();
}, 8000);

// back from the music: the guest moves alone until "follow" again
export function closed() {
  if (band.role === 'member' && band.follow) setFollow(false);
  home();
}

export async function ended() {
  const x = g(); if (!x) return;
  x.status = 'ended';
  const v = currentViewer(); if (v) v.destroy();
  leaveBand();
  await purgeGuest(null);
  try { sessionStorage.removeItem('guest:' + x.topic); } catch { /* private mode */ }
  history.replaceState(null, '', location.pathname + location.search);
  home();
}

async function leave() {
  if (!await confirmBox(t('לצאת מההופעה? התווים יימחקו מהמכשיר.'), t('יציאה'), true)) return;
  ended();
}

async function changeInstrument() {
  const x = g();
  leaveBand();
  await purgeGuest(null);
  try { sessionStorage.removeItem('guest:' + x.topic); } catch { /* private mode */ }
  Object.assign(x, { instrument: null, status: 'pick', partIdx: null });
  home();
}

async function openAt(i, follow) {
  const sl = setlistNow();
  if (follow) {
    setFollow(true);                         // the leader's state opens the song (band.js)
    if (band.leader && band.last && band.last.song) return;
  } else if (band.follow) setFollow(false);
  if (sl) await openViewer({ setlistId: sl.id, index: i, perform: true, onClose: closeTo() });
}

// the leader's setlist as it is on this phone
function setlistNow() {
  const st = band.last && band.last.setlist;
  const x = g();
  return (st && store.state.setlists.find(l => l.id === 'band:' + st.id)) || (x && store.state.setlists.find(l => l.guest === x.topic)) || null;
}

// ---------------------------------------------------------------- the screen
export function home() {
  const x = g(); if (!x) return;
  if (currentViewer()) return;
  const app = document.getElementById('app');
  if (!root || !root.isConnected) { root = h('div', { class: 'guest' }); app.replaceChildren(root); }
  const head = h('header', { class: 'guest-head' },
    h('div', { class: 'guest-brand' }, h('img', { src: 'icons/icon.svg', alt: '' }), h('span', {}, 'Medalion Score')),
    fullscreenButton('btn ghost'));
  let body;
  if (x.status === 'ended') body = endedView();
  else if (x.status === 'pick' || x.instrument == null) body = pickView();
  else if (band.leader || setlistNow()) body = showView();
  else body = waitView(x.status === 'connecting' && !x.tried);
  if (x.status === 'waiting') x.tried = true;
  // the leader's state comes every 2 s: the screen is redrawn only when what it shows changed, so a finger
  // on a button is never lost under a new copy of it
  const sig = head.outerHTML + body.outerHTML;
  if (root._sig === sig && root.childNodes.length) return;
  root._sig = sig;
  root.replaceChildren(head, body);
}

function pickView() {
  const name = h('input', { class: 'input guest-name', dir: 'auto', value: g().name || '', placeholder: t('השם שלך (לא חובה)'), autocomplete: 'given-name' });
  const pick = (k, he, words) => h('button', { class: 'guest-pick', onclick: () => choose(he, words) },
    h('span', { class: 'ic', html: drawingOf(k) }), h('span', {}, t(he)));
  return h('div', { class: 'guest-card' },
    h('h1', {}, t('על איזה כלי אתה מנגן?')),
    h('p', { class: 'muted' }, t('התווים של הכלי שלך ייטענו לטלפון, מוכנים להופעה.')),
    name,
    h('div', { class: 'guest-picks' }, ...PICKS.map(([k, he, words]) => pick(k, he, words)),
      h('button', { class: 'guest-pick', onclick: () => choose('', '') }, h('span', { class: 'ic', html: drawingOf('score') }), h('span', {}, t('פרטיטורה מלאה')))));
}

// nothing here yet: connecting, or waiting for the leader to share (it connects by itself)
function waitView(first) {
  return h('div', { class: 'guest-card center' }, h('div', { class: 'spinner' }),
    first ? h('p', {}, t('מתחבר למנהל ההופעה…')) : [
      h('h2', {}, t('מחכה למנהל ההופעה')),
      h('p', {}, t('התווים ייטענו לבד ברגע שהמנהל יפתח את השיתוף. אפשר להשאיר את הדף פתוח.')),
      h('p', { class: 'hint' }, t('הכי בטוח שהטלפון יהיה על אותה רשת Wi-Fi כמו האייפד של המנהל.')),
      h('button', { class: 'btn labeled', onclick: () => changeInstrument() }, t('החלפת כלי'))]);
}

function endedView() {
  return h('div', { class: 'guest-card center' },
    h('h2', {}, t('ההופעה הסתיימה')),
    h('p', {}, t('התווים נמחקו מהמכשיר. תודה!')));
}

function showView() {
  const x = g();
  const st = band.last;
  const sl = setlistNow();
  const leader = band.leaderInfo ? band.leaderInfo.name : '';
  const connected = !!band.leader;
  const coming = waiting();
  const lead = connected && (!st || st.lead !== false);
  const status = h('div', { class: 'guest-status' },
    h('span', { class: 'dot ' + (connected ? 'ok' : 'bad') }),
    connected ? h('span', {}, t('מחובר ל:'), ' ', h('b', { dir: 'auto' }, leader || t('מנהל ההופעה'))) : h('span', {}, t('לא מחובר למנהל · מנסה שוב לבד')),
    h('button', { class: 'chip guest-inst', onclick: () => changeInstrument(), title: t('החלפת כלי') }, instIcon(x.instrument, { score: true }), h('span', {}, x.instrument ? t(x.instrument) : t('פרטיטורה מלאה'))));
  if (!sl && !(st && st.song)) {
    return h('div', { class: 'guest-card' }, status, h('div', { class: 'center' }, h('div', { class: 'spinner' }), h('p', {}, t('מחכה שהמנהל יפתח את ההופעה…'))),
      h('button', { class: 'btn labeled guest-leave', onclick: () => leave() }, t('יציאה')));
  }
  const items = sl ? sl.items : [];
  // one instrument, several parts (trumpet 1 and 2, alto and tenor sax): which one is this player's
  const multi = items.map(it => store.scoreById(it.scoreId)).find(s => s && s.version.parts.length > 1);
  const partPick = multi ? h('div', { class: 'guest-parts' },
    h('p', {}, h('b', {}, t('איזה פרט שלך?'))),
    h('div', { class: 'row' }, ...multi.version.parts.map((p, i) => h('button', {
      class: 'chip' + ((x.partIdx ?? null) === i ? ' on' : ''),
      onclick: () => { x.partIdx = i; remember(x.topic, { instrument: x.instrument, words: x.words, name: x.name, partIdx: i }); home(); const v = currentViewer(); if (v) v.loadSong({}); },
    }, instIcon(p.name), h('span', { dir: 'auto' }, p.name))))) : null;
  const ready = items.filter(it => store.scoreById(it.scoreId)).length;
  const total = items.length;
  const pct = total ? Math.round(100 * ready / total) : 0;
  const rows = items.map((it, i) => {
    const s = store.scoreById(it.scoreId);
    const here = st && st.index === i;
    return h('button', { class: 'guest-song' + (s ? '' : ' wait') + (here ? ' here' : ''), disabled: !s, onclick: () => openAt(i, false) },
      h('span', { class: 'n' }, String(i + 1)),
      h('span', { class: 'tt', dir: 'auto' }, s ? s.title : ((st && st.setlist && st.setlist.items[i]) || {}).title || '…'),
      h('span', { class: 'st' }, s ? (here ? t('עכשיו') : '✓') : t('נטען…')));
  });
  return h('div', { class: 'guest-card' }, status,
    sl ? h('h2', { dir: 'auto' }, st && st.setlist ? st.setlist.name : sl.name.replace(t(' · לידר'), '')) : null,
    total ? h('div', { class: 'guest-progress' + (ready === total ? ' done' : '') },
      h('div', { class: 'bar' }, h('i', { style: { width: pct + '%' } })),
      h('span', {}, ready === total ? t('כל התווים מוכנים ({n} שירים)', { n: total }) : t('טוען תווים: {ok} מתוך {n}', { ok: ready, n: total }))) : null,
    partPick,
    h('button', { class: 'btn labeled primary big guest-go', disabled: !!(total && !ready), onclick: () => (lead ? openAt(0, true) : openAt(st && st.index != null ? st.index : 0, false)) },
      icon('perform'), lead ? t('פתיחת התווים – עוקב אחרי המנהל') : t('פתיחת התווים')),
    !connected ? h('p', { class: 'hint' }, t('התווים שכבר הגיעו פתוחים לנגינה גם בלי חיבור. כשהחיבור יחזור, המעקב יחזור איתו.')) : !lead ? h('p', { class: 'hint' }, t('המנהל הגדיר שכל נגן מדפדף לבד.')) : coming ? h('p', { class: 'hint' }, t('אפשר להתחיל: שירים שעוד לא הגיעו ייטענו ברקע.')) : null,
    h('div', { class: 'guest-list' }, ...rows),
    h('p', { class: 'hint center' }, t('הכי נוח להחזיק את הטלפון לאורך. באייפד: כל עמוד במלואו.')),
    h('button', { class: 'btn labeled guest-leave', onclick: () => leave() }, t('יציאה מההופעה')));
}
