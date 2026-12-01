// Band mode: one leader iPad, any number of musicians on the same Wi-Fi (no internet, no server).
// The leader's iPad sends its state (song, key, setlist, where in the song) and every musician's iPad
// follows it in its own part: by measure, so each part turns at the right place. Songs and setlists the
// musicians are missing come from the leader automatically. The leader can send short cues to everyone.
import { h, toast, sheet, toggle, icon, confirmBox } from './ui.js';
import { t, locale, lang } from './i18n.js';
import * as store from './store.js';
import { Peer } from './net.js';
import { instIcon, instrumentOf, PICKS } from './instruments.js';
import { matchPart } from './music.js';
import { newRelay, fromToken, token, listen, post, randomId, deviceId, publicLink, isJoinLink } from './relay.js';

export const band = {
  role: null,          // null | 'leader' | 'member'
  peers: [],           // leader: the musicians [{ peer, info, state }]
  leader: null,        // member: the connection to the leader
  leaderInfo: null,
  follow: true,        // member: follow the leader's page turns and songs
  last: null,          // member: the leader's last state
  seq: 0,
  cues: [],
  controlBy: null,     // leader: the musician who turns the pages for everyone right now (null: the leader)
  control: false,      // member: this iPad turns the pages for everyone
  controller: null,    // everyone: the name of who turns the pages, when it is not the leader
};
// the leader's choice for everyone: musicians open the song the leader is on (lead), and turn the pages with
// the leader (turns, only with lead). Off: each musician moves through the setlist alone.
export const leadOpts = () => ({ lead: store.state.settings.bandLead !== false, turns: store.state.settings.bandTurns !== false });
export async function setLeadOpt(k, v) {
  store.setSetting(k === 'lead' ? 'bandLead' : 'bandTurns', v);
  changed();
  const { currentViewer } = await viewerMod();
  if (band.role === 'leader') { if (currentViewer()) report(currentViewer()); else if (band.lastState) { Object.assign(band.lastState, leadOpts(), { seq: ++band.seq, at: Date.now() }); broadcast(band.lastState); } }
}
const listeners = new Set();
export const onBand = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const changed = () => listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } });

// a guest (opened the public link) is known by the instrument picked there, not by this device's settings
const me = () => {
  const g = store.state.guest;
  if (g) return { name: g.name || t(g.instrument) || t('נגן'), instrument: g.instrument || '', guest: true };
  return { name: store.state.settings.profileName || t('נגן'), instrument: store.state.settings.instrument || '' };
};
const viewerMod = () => import('./viewer.js');

// ---------------------------------------------------------------- leader
export function startLeading() {
  if (band.role === 'member') leaveBand();
  band.role = 'leader';
  clearInterval(band.beat);
  // the state again every 2 s: a musician who missed a message (or just joined) catches up
  band.beat = setInterval(() => { if (band.lastState) broadcast(band.lastState); }, 2000);
  changed();
}

// a fresh invitation: one connection per musician. With the meeting place on the relay in it, the same code
// lets any number of musicians join with one scan each (when there is internet); without internet the
// musician shows a code back for the leader to scan
export async function newInvite() {
  const peer = new Peer();
  let code = await peer.invite();
  const r = await openRelay().catch(() => null);
  if (r) code += ';' + token(r);
  return { peer, code };
}

// ---------------------------------------------------------------- joining through the relay (leader)
// a setlist keeps its meeting place: the same link and QR every time it is shared (print it, send it ahead)
async function openRelay() {
  const l = band.showList ? store.state.setlists.find(x => x.id === band.showList) : null;
  const list = l ? l.id : null;
  if (band.relay && band.relay.list === list) return band.relay;
  if (band.relay) closeRelay();
  let r = l && l.share ? await fromToken(l.share) : null;
  if (!r) { r = await newRelay(); if (l) { l.share = token(r); store.save('setlists'); } }
  r.list = list;
  r.pending = new Map();
  r.sub = listen(r.topic, r.key, msg => onRelay(r, msg).catch(e => console.warn('relay', e)));
  band.relay = r;
  return r;
}
function closeRelay() {
  const r = band.relay; if (!r) return;
  r.sub.close();
  for (const p of r.pending.values()) p.peer.close();
  band.relay = null;
}
async function onRelay(r, msg) {
  if (band.role !== 'leader' || band.relay !== r || !msg || typeof msg.id !== 'string') return;
  if (msg.t === 'join') {
    if (r.pending.has(msg.id)) return;
    // a connection made for this musician only
    const peer = new Peer();
    r.pending.set(msg.id, { peer, dev: String(msg.dev || ''), at: Date.now() });
    for (const [id, p] of r.pending) if (Date.now() - p.at > 120000) { p.peer.close(); r.pending.delete(id); }
    const code = await peer.invite();
    await post(`${r.topic}-${msg.id}`, r.key, { t: 'offer', code });
  } else if (msg.t === 'answer') {
    const p = r.pending.get(msg.id); if (!p || typeof msg.code !== 'string') return;
    r.pending.delete(msg.id);
    // the same iPad again (it lost the connection and came back by itself): it takes its old place
    const old = p.dev && band.peers.find(m => m.dev === p.dev);
    if (old) {
      band.peers = band.peers.filter(x => x !== old);
      if (band.controlBy === old) { band.controlBy = null; band.controller = null; broadcast({ t: 'controller', name: null }); }
      old.peer.close();
    }
    const m = await addMusician(p.peer, msg.code);
    m.dev = p.dev;
    toast(old ? t('{name} התחבר שוב', { name: old.info.name }) : t('נגן התחבר'), 2500);
  }
}
export async function addMusician(peer, answer) {
  await peer.complete(answer);
  await peer.waitOpen();
  const m = { peer, info: { name: t('נגן'), instrument: '' }, state: {} };
  band.peers.push(m);
  wire(peer, m);
  peer.send({ t: 'hello', ...me(), role: 'leader' });
  if (band.lastState) peer.send(band.lastState);
  changed();
  return m;
}

function broadcast(msg) { for (const m of band.peers) if (m.peer.state === 'open') m.peer.send(msg); }

// called by the viewer whenever the leader's screen changes
export async function report(v) {
  const controlling = band.role === 'member' && band.control && band.leader;
  if (band.role !== 'leader' && !controlling) return;
  if (band.role === 'leader' && band.controlBy) return;   // someone else turns the pages now
  const st = { t: 'state', seq: ++band.seq, at: Date.now(), song: null, ...(controlling ? {} : leadOpts()) };
  if (v && v.score) {
    const s = v.score;
    st.song = { hash: store.songHash(s), title: s.title, file: s.fileName || s.title };
    st.semis = v.semis; st.perform = !!v.perform;
    const pos = v.engine && v.engine.position ? v.engine.position() : null;
    if (pos) { st.measure = pos.measure; st.frac = pos.frac; }
    if (v.setlist) { st.setlist = setlistState(v.setlist); st.index = v.index; band.showList = v.setlist.id; }
  }
  // between songs (the leader in the library): the show's setlist stays, so musicians keep loading it
  if (!st.setlist && band.role === 'leader' && band.showList) {
    const l = store.state.setlists.find(x => x.id === band.showList);
    if (l) { st.setlist = setlistState(l); st.index = null; }
  }
  if (controlling) { band.leader.send(st); return; }
  band.lastState = st;
  broadcast(st);
}

const setlistState = l => ({ id: l.id, name: l.name, items: l.items.map(it => {
  const x = store.scoreById(it.scoreId);
  return { hash: store.songHash(x), title: x ? x.title : '?', file: x ? x.fileName || x.title : '', semis: it.semis ?? store.metaFor(it.scoreId).semis ?? 0, note: it.note || '' };
}) });

// the leader shares a show: the band starts (if it hasn't), the setlist goes to everyone now (their phones
// load it before the first song), and the QR is on screen
export async function shareShow(setlistId) {
  if (band.role !== 'leader') startLeading();
  if (setlistId) {
    band.showList = setlistId;
    const { currentViewer } = await viewerMod();
    if (!currentViewer()) report(null);
  }
  return openBand();
}

// ---------------------------------------------------------------- handing over the page turns
// The leader's iPad stays the hub (everyone is connected to it); a musician who gets the page turns sends
// its state to the leader, who follows it and passes it on to everyone else.
export function giveControl(m) {
  if (band.role !== 'leader') return;
  if (band.controlBy && band.controlBy !== m) band.controlBy.peer.send({ t: 'control', on: false });
  band.controlBy = m;
  m.peer.send({ t: 'control', on: true });
  broadcast({ t: 'controller', name: m.info.name });
  band.controller = m.info.name;
  toast(t('הדפדוף עבר ל{name}', { name: m.info.name }), 3000);
  changed();
}
export async function takeControl() {
  if (band.role !== 'leader') return;
  const m = band.controlBy; band.controlBy = null; band.controller = null;
  if (m) m.peer.send({ t: 'control', on: false });
  broadcast({ t: 'controller', name: null });
  toast(t('הדפדוף חזר אליך'), 2500);
  changed();
  const { currentViewer } = await viewerMod();
  report(currentViewer());
}
export function giveBack() {
  if (band.role === 'member' && band.leader) band.leader.send({ t: 'giveback' });
}

export function sendCue(text) {
  if (band.role !== 'leader' || !text) return;
  broadcast({ t: 'cue', text, at: Date.now() });
  showCue(text, true);
}

// ---------------------------------------------------------------- member
function becomeMember(peer) {
  const again = band.role === 'member';
  wanted.clear();          // asked of a connection that is gone: asked again when the leader's state comes
  band.role = 'member'; band.leader = peer; band.control = false; band.lostLeader = null;
  if (!again) band.follow = true;
  wire(peer, null);
  peer.send({ t: 'hello', ...me(), role: 'member' });
  sendStatus();
  toast(again ? t('מחובר שוב ללידר') : t('מחובר ללידר'), 3000);
  changed();
  if (again && band.follow && band.last) applyState(band.last);
}

// the leader's invitation → an answer code to show the leader; connects in the background
// (without internet: the leader scans the answer)
export async function join(invite, onOpen) {
  if (band.role) leaveBand();
  const peer = new Peer();
  const answer = await peer.accept(invite);
  peer.waitOpen(120000).then(() => { becomeMember(peer); if (onOpen) onOpen(); }).catch(e => toast(e.message, 5000));
  return answer;
}

// one scan: through the relay in the leader's code. → true when connected; false when the relay can't be
// reached (no internet here or at the leader), and then the code is used the old way
export async function joinByRelay(code) {
  const r = await fromToken(code);
  if (!r || navigator.onLine === false) return false;
  if (band.role === 'leader') leaveBand();
  let peer = null;
  try { peer = await connectVia(r); }
  catch (e) { console.warn('relay join', e); return false; }
  if (band.role === 'member' && band.leader) band.leader.close();
  band.joinRelay = { topic: r.topic, key: r.key };
  becomeMember(peer);
  return true;
}
async function connectVia(r) {
  const id = randomId(9);
  let gotOffer; const offer = new Promise(res => { gotOffer = res; });
  const sub = listen(`${r.topic}-${id}`, r.key, msg => { if (msg.t === 'offer' && typeof msg.code === 'string') gotOffer(msg.code); });
  const peer = new Peer();
  try {
    await sub.ready;
    await post(r.topic, r.key, { t: 'join', id, dev: deviceId(), ...me() });
    const code = await Promise.race([offer, new Promise((_, rej) => setTimeout(() => rej(new Error(t('הלידר לא ענה'))), 9000))]);
    const answer = await peer.accept(code);
    await post(r.topic, r.key, { t: 'answer', id, code: answer });
    await peer.waitOpen(20000);
    return peer;
  } catch (e) { peer.close(); throw e; }
  finally { sub.close(); }
}
// the connection to the leader dropped: try again by itself for a few minutes (the leader's iPad knows
// this iPad and gives it its place back), so nobody has to scan in the middle of a song
function reconnect() {
  const r = band.joinRelay; if (!r || band.retrying) return;
  band.retrying = true;
  const until = Date.now() + 5 * 60000;
  const tryOnce = async () => {
    if (band.role !== 'member' || band.leader || band.joinRelay !== r) { band.retrying = false; return; }
    if (Date.now() > until) { band.retrying = false; changed(); return; }
    try { const peer = await connectVia(r); if (band.role === 'member' && !band.leader && band.joinRelay === r) { band.retrying = false; becomeMember(peer); return; } peer.close(); band.retrying = false; return; }
    catch { setTimeout(tryOnce, 4000); }
  };
  setTimeout(tryOnce, 1500);
}

function sendStatus() {
  if (band.role !== 'member' || !band.leader) return;
  const v = currentViewerSync();
  band.leader.send({ t: 'status', ...me(), follow: band.follow, song: v && v.score ? store.songHash(v.score) : null, missing: [...wanted], ready: band.ready });
}
// how ready this iPad is for the show (prepare.js), for the leader to see
export function setReady(rep) {
  band.ready = rep ? { ok: rep.ready, n: rep.total, live: rep.live.length, none: rep.none.length + rep.failed.length } : null;
  sendStatus();
}
let currentViewerSync = () => null;
viewerMod().then(m => { currentViewerSync = m.currentViewer; });

export function setFollow(v) {
  band.follow = v; sendStatus(); changed();
  if (v && band.last) applyState(band.last);
}

export function leaveBand() {
  const peers = band.peers; const leader = band.leader;
  // the end of the show, said before the connections close (guests delete their PDFs on it)
  if (band.role === 'leader') for (const m of peers) { try { if (m.peer.dc.readyState === 'open') m.peer.dc.send(JSON.stringify({ t: 'bye' })); } catch { /* closing */ } }
  closeRelay();
  clearInterval(band.beat);
  wanted.clear();
  Object.assign(band, { role: null, peers: [], leader: null, leaderInfo: null, last: null, lastState: null, controlBy: null, control: false, controller: null, lostLeader: null, joinRelay: null, retrying: false, showList: null });
  // a moment for the last message to leave
  setTimeout(() => { for (const m of peers) m.peer.close(); }, peers.length ? 400 : 0);
  if (leader) leader.close();
  changed();
}

// ---------------------------------------------------------------- messages
function wire(peer, m) {
  let wasLost = false;
  peer.onState = s => {
    const who = m ? m.info.name : t('הלידר');
    if (s === 'lost') { wasLost = true; toast(t('{who}: החיבור נחלש… מנסה להמשיך', { who }), 3000); }
    else if (s === 'open' && wasLost) { wasLost = false; toast(t('{who}: החיבור חזר', { who }), 2500); if (band.role === 'leader' && band.lastState) peer.send(band.lastState); }
    else if (s === 'failed' || s === 'closed') {
      if (band.role === 'member' && peer === band.leader) {
        // stay in the band: the setlist and songs stay, and it connects again by itself (or one scan)
        band.leader = null; band.control = false; band.lostLeader = band.leaderInfo;
        if (band.joinRelay) { toast(t('הלידר: החיבור נותק. מתחבר שוב…'), 4000); reconnect(); }
        else toast(t('הלידר: החיבור נותק. אפשר להתחבר שוב מסמל הלהקה'), 6000);
      } else if (m && band.peers.includes(m)) {
        if (band.controlBy === m) { band.controlBy = null; band.controller = null; broadcast({ t: 'controller', name: null }); }
        toast(m.dev ? t('{who}: החיבור נותק. הוא יתחבר שוב לבד', { who }) : t('{who}: החיבור נותק. "חיבור מחדש" במסך הלהקה', { who }), 5000);
      }
    }
    changed();
  };
  peer.onMessage = msg => handle(peer, m, msg).catch(e => console.error(e));
  peer.onFile = (meta, buf) => receiveFile(peer, meta, buf, m).catch(e => { console.error(e); toast(t('קבלת הקובץ נכשלה: {msg}', { msg: e.message })); });
}

const readyLabel = r => ' · ' + (r.none ? t('חסרים {n} שירים', { n: r.none }) : r.live ? t('מוכן: {ok}/{n} כ-PDF', { ok: r.ok, n: r.n }) : t('מוכן ({n} PDF)', { n: r.n }));

async function handle(peer, m, msg) {
  if (msg.t === 'hello') {
    if (m) { m.info = { name: msg.name, instrument: msg.instrument }; m.guest = !!msg.guest; }
    else band.leaderInfo = { name: msg.name, instrument: msg.instrument };
    changed();
  } else if (msg.t === 'status' && m) {
    Object.assign(m.info, { name: msg.name, instrument: msg.instrument });
    m.state = { follow: msg.follow, song: msg.song, missing: msg.missing || [], ready: msg.ready || null };
    changed();
  } else if (msg.t === 'state' && band.role === 'member') {
    if (band.control) return;                  // this iPad leads the page turns now
    if (band.last && msg.seq < band.last.seq && msg.at <= band.last.at) return;
    await applyState(msg);
  } else if (msg.t === 'state' && band.role === 'leader' && m && band.controlBy === m) {
    // the musician who has the page turns: follow them here and pass it on to everyone else
    const st = { ...msg, ...leadOpts(), seq: ++band.seq, at: Date.now() };
    if (st.setlist) st.setlist = { ...st.setlist, id: String(st.setlist.id).replace(/^band:/, '') };
    band.lastState = st;
    for (const x of band.peers) if (x !== m && x.peer.state === 'open') x.peer.send(st);
    await applyState(st);
  } else if (msg.t === 'control' && band.role === 'member') {
    band.control = !!msg.on;
    toast(band.control ? t('הדפדוף אצלך: כולם עוקבים אחריך') : t('הדפדוף חזר ללידר'), 3500);
    changed();
    if (band.control) { const { currentViewer } = await viewerMod(); report(currentViewer()); }
  } else if (msg.t === 'controller') {
    band.controller = msg.name; changed();
  } else if (msg.t === 'giveback' && m && band.controlBy === m) {
    await takeControl();
  } else if (msg.t === 'need') {
    if (m && m.guest) { const { sendGuestSong } = await import('./guestpack.js'); await sendGuestSong(peer, m, msg.hash, msg.semis); }
    else await sendSong(peer, msg.hash);
  } else if (msg.t === 'bye' && band.role === 'member' && peer === band.leader) {
    band.joinRelay = null;
    if (store.state.guest) { const g = await import('./guest.js'); g.ended(); }
    else { toast(t('הלידר סיים את הלהקה'), 4000); leaveBand(); }
  } else if (msg.t === 'cue') {
    showCue(msg.text);
  } else if (msg.t === 'setlist' && band.role === 'member') {
    mirrorSetlist(msg.setlist, true);
  }
}

// ---------------------------------------------------------------- following
const wanted = new Set();
// songs still on their way from the leader
export const waiting = () => wanted.size;
// semis: the keys it is played in (a guest gets the PDFs of those keys only)
function need(hash, semis = [0]) {
  const from = band.role === 'member' ? band.leader : band.controlBy && band.controlBy.peer;
  if (!hash || wanted.has(hash) || store.findByHash(hash) || !from) return;
  wanted.add(hash);
  from.send({ t: 'need', hash, semis: [...new Set(semis.map(x => +x || 0))] });
  sendStatus();
}

function mirrorSetlist(sl, announce = false) {
  const id = 'band:' + sl.id;
  let local = store.state.setlists.find(x => x.id === id);
  const items = sl.items.map(it => {
    const f = store.findByHash(it.hash);
    if (!f) need(it.hash, sl.items.filter(x => x.hash === it.hash).map(x => x.semis || 0));
    const old = local && local.items.find(x => x.hash === it.hash);
    return { uid: 'b' + it.hash, scoreId: f ? f.song.id : 'missing:' + it.hash, hash: it.hash, semis: it.semis, note: it.note, ...(old && old.part != null ? { part: old.part } : {}) };
  });
  const same = local && JSON.stringify(local.items.map(x => [x.scoreId, x.semis, x.note])) === JSON.stringify(items.map(x => [x.scoreId, x.semis, x.note])) && local.name === sl.name + t(' · לידר');
  if (!local) { local = { id, name: sl.name + t(' · לידר'), created: Date.now(), items: [], band: true, ...(store.state.guest ? { guest: store.state.guest.topic } : {}) }; store.state.setlists.push(local); }
  if (!same) {
    local.items = items; local.name = sl.name + t(' · לידר'); store.save('setlists');
    if (announce) toast(t('הסטליסט "{name}" התקבל מהלידר', { name: sl.name }));
    // its keys engraved now, before the show (not while it plays)
    if (!store.state.guest) import('./importer.js').then(m => m.prepareKeys()).catch(e => console.warn(e));
  }
  return local;
}

let applying = Promise.resolve();
export function applyState(st) {
  band.last = st;
  applying = applying.then(() => doApply(st)).catch(e => console.error(e));
  return applying;
}
async function doApply(st) {
  if (st !== band.last) return;               // a newer state arrived meanwhile
  const own = band.role === 'leader' && st.setlist && store.state.setlists.find(x => x.id === st.setlist.id);
  const sl = st.setlist ? own || mirrorSetlist(st.setlist) : null;
  changed();
  // the leader let everyone move alone: the setlist (and its songs) only
  if (st.lead === false && band.role === 'member') { sendStatus(); return; }
  if (!band.follow || !st.song) return;
  const f = store.findByHash(st.song.hash);
  if (!f) { need(st.song.hash, [st.semis || 0]); return; }
  const { openViewer, currentViewer } = await viewerMod();
  let v = currentViewer();
  const onClose = closeTo();
  if (v && ((v.annot && v.annot.editing) || v.noteEd)) return;  // never turn the page under the pencil or the note editor
  if (sl) {
    if (!v || !v.setlist || v.setlist.id !== sl.id || v.index !== st.index) {
      await openViewer({ setlistId: sl.id, index: st.index, perform: !!st.perform || !!store.state.guest || !!(v && v.perform), onClose });
      v = currentViewer();
    }
  } else if (!v || v.scoreId !== f.song.id || v.setlist) {
    await openViewer({ scoreId: f.song.id, perform: !!st.perform || !!store.state.guest || !!(v && v.perform), onClose });
    v = currentViewer();
    if (v && (st.semis || 0) !== v.semis) await v.applySemis(st.semis || 0);
  } else if ((st.semis || 0) !== v.semis) {
    await v.applySemis(st.semis || 0);
  }
  if (v && v.followTo && st === band.last && st.turns !== false) v.followTo(st.measure, st.frac);
  sendStatus();
}
// where a song opened by the band goes back to: the guest's screen, else the library
export const closeTo = () => store.state.guest ? () => import('./guest.js').then(g => g.closed())
  : () => import('./library.js').then(l => l.renderLibrary());

// ---------------------------------------------------------------- songs between iPads
const SONG_EXT = /\.(mscz|pdf|musicxml|mxl)$/i;
export async function songFiles(hash) {
  const f = store.findByHash(hash);
  return f ? filesOfSong(f.song, f.version) : null;
}
// a song's files, named as the importer reads them (also for .medalioz files)
export async function filesOfSong(song, v) {
  const root = song.fileName || song.title;
  if (v.mscz) return [{ name: root + '.mscz', data: await store.blobBuffer(v.mscz.key) }];
  const out = [];
  if (v.score) out.push({ name: root + '.pdf', data: await store.blobBuffer(v.score.pdfKey) });
  for (const p of v.parts) out.push({ name: `${root}-${p.name}.pdf`, data: await store.blobBuffer(p.pdfKey) });
  if (v.xml) out.push({ name: root + (v.xml.zip ? '.mxl' : '.musicxml'), data: await store.blobBuffer(v.xml.key) });
  // the keys this iPad has as PDFs go too (named as the Mac export names them): the musician's iPad has
  // them ready for the show instead of drawing them live
  for (const [semis, k] of Object.entries(v.transposed || {})) {
    const tag = '@' + (+semis > 0 ? '+' : '') + (+semis);
    if (k.score) out.push({ name: root + tag + '.pdf', data: await store.blobBuffer(k.score.pdfKey) });
    for (const p of k.parts || []) out.push({ name: `${root}${tag}-${p.name}.pdf`, data: await store.blobBuffer(p.pdfKey) });
  }
  return out;
}
async function sendSong(peer, hash) {
  const files = await songFiles(hash);
  if (!files) return;
  for (let i = 0; i < files.length; i++) {
    const d = files[i].data;
    await peer.sendFile({ kind: 'song', hash, name: files[i].name, i, n: files.length }, typeof d === 'string' ? new TextEncoder().encode(d) : d);
  }
}
// share one song (leader → all musicians, musician → leader)
export async function shareSong(scoreId) {
  const s = store.scoreById(scoreId); if (!s) return;
  const hash = store.songHash(s);
  const targets = band.role === 'leader' ? band.peers.filter(m => m.peer.state === 'open').map(m => m.peer) : band.leader ? [band.leader] : [];
  if (!targets.length) return toast(t('אין אף אחד מחובר'));
  toast(t('שולח את "{title}"…', { title: s.title }));
  for (const p of targets) await sendSong(p, hash);
  toast(t('"{title}" נשלח ל-{devices}', { title: s.title, devices: targets.length === 1 ? t('מכשיר אחד') : t('{n} מכשירים', { n: targets.length }) }));
}
export async function shareSetlist(setlistId) {
  const l = store.state.setlists.find(x => x.id === setlistId); if (!l || band.role !== 'leader') return;
  const msg = { t: 'setlist', setlist: { id: l.id, name: l.name, items: l.items.map(it => { const x = store.scoreById(it.scoreId); return { hash: store.songHash(x), title: x ? x.title : '?', semis: it.semis ?? 0, note: it.note || '' }; }) } };
  broadcast(msg);
  toast(t('הסטליסט נשלח ל-{n} נגנים. שירים שחסרים אצלם יישלחו לבד', { n: band.peers.length }));
}
export async function shareFonts() {
  const fonts = (await (await import('./db.js')).get('fonts')) || [];
  if (!fonts.length) return toast(t('אין גופנים לשלוח'));
  const db = await import('./db.js');
  for (const m of band.peers) for (let i = 0; i < fonts.length; i++) {
    const b = await db.getBlob(fonts[i].key);
    await m.peer.sendFile({ kind: 'font', name: fonts[i].name, i, n: fonts.length }, new Uint8Array(b instanceof Blob ? await b.arrayBuffer() : b));
  }
  toast(t('הגופנים נשלחו'));
}

const inbox = new Map();
async function receiveFile(peer, meta, buf, m = null) {
  // a guest (the public link) only reads: nothing it sends goes into this library
  if (m && m.guest) return;
  let title;
  if (meta.kind === 'gsong') {
    if (band.role !== 'member' || peer !== band.leader) return;
    const { receiveGuestFile } = await import('./guestpack.js');
    title = await receiveGuestFile(meta, buf);
    if (!title) return;
  } else {
    if (store.state.guest) return;          // a guest takes only its own PDFs
    const key = meta.kind + ':' + (meta.hash || 'fonts');
    const box = inbox.get(key) || []; box[meta.i || 0] = new File([buf], meta.name); inbox.set(key, box);
    if (box.filter(Boolean).length < (meta.n || 1)) return;
    inbox.delete(key);
    const { importFiles } = await import('./importer.js');
    if (meta.kind === 'font') { await importFiles(box); return; }
    if (!SONG_EXT.test(meta.name)) return;
    const pdfSong = !box.some(f => /\.mscz$/i.test(f.name));
    await importFiles(box, { sig: pdfSong ? meta.hash : null, quiet: true });
    title = meta.name.replace(SONG_EXT, '');
  }
  wanted.delete(meta.hash);
  changed();
  if (!store.state.guest) toast(t('התקבל: {name}', { name: title }), 2500);
  sendStatus();
  if (band.role === 'leader') for (const x of band.peers) if (x.peer !== peer && x.state.missing && x.state.missing.includes(meta.hash)) {
    if (x.guest) import('./guestpack.js').then(g => g.sendGuestSong(x.peer, x, meta.hash, [0])).catch(() => {});
    else sendSong(x.peer, meta.hash).catch(() => {});
  }
  const after = band.last && (band.role === 'member' || band.controlBy) ? applyState(band.last) : null;
  // the last missing song of a show came: the show is made ready again with it
  if (!wanted.size && store.state.performing) Promise.resolve(after).then(() => { const v = currentViewerSync(); if (v && v.perform) v.prepareShow(); }).catch(() => {});
}

// ---------------------------------------------------------------- cues on screen
export function showCue(text, mine = false) {
  band.cues.unshift({ text, at: Date.now() }); band.cues.length = Math.min(band.cues.length, 20);
  document.querySelectorAll('.cue-banner').forEach(x => x.remove());
  const el = h('div', { class: 'cue-banner' + (mine ? ' mine' : ''), role: 'alert', dir: 'auto' }, t(text + '|cue'));
  el.onclick = () => el.remove();
  document.body.append(el);
  setTimeout(() => el.remove(), 6000);
}

// ---------------------------------------------------------------- the band screen
export const CUES = ['חוזרים על הפזמון', 'עוד פעם', 'לקודה', 'סיום', 'עצירה', 'שקט / רק תופים', 'ביחד!', 'האטה', 'סולו', 'לשיר הבא'];

export async function openBand() {
  const body = h('div', { class: 'band' });
  const sh = sheet(t('להקה'), body, { wide: true, onClose: () => { off(); if (scan) scan.stop(); if (boxPeer && boxPeer.state !== 'open') boxPeer.close(); } });
  let scan = null;
  const off = onBand(() => render());
  const render = () => {
    if (scan) return;
    body.replaceChildren(...(band.role === 'leader' ? leaderView() : band.role === 'member' ? memberView() : startView()).filter(Boolean));
  };
  const startView = () => [
    h('p', {}, t('כל האייפדים על אותה רשת Wi-Fi (גם בלי אינטרנט). הלידר מדפדף, וכל נגן רואה את הפרט שלו באותו מקום.')),
    h('div', { class: 'row' },
      h('button', { class: 'btn labeled primary big', onclick: () => { startLeading(); render(); } }, icon('perform'), t('אני הלידר')),
      h('button', { class: 'btn labeled big', onclick: () => joinFlow() }, icon('import'), t('הצטרפות ללידר'))),
    h('p', { class: 'hint' }, t('השם שלך: {name} (משנים בהגדרות)', { name: me().name + (me().instrument ? ' · ' + t(me().instrument) : '') })),
  ];
  const leaderView = () => [
    joinBox(),
    h('p', {}, h('b', {}, t('אתה הלידר. ')), band.peers.length ? t('{n} נגנים מחוברים.', { n: band.peers.filter(m => m.peer.state === 'open').length }) : t('עוד אין נגנים מחוברים.')),
    band.controlBy ? h('div', { class: 'row' }, h('span', {}, t('הדפדוף אצל '), h('b', { dir: 'auto' }, band.controlBy.info.name), t(' – כולם, גם אתה, עוקבים אחריו.')),
      h('button', { class: 'btn labeled primary', onclick: () => takeControl() }, t('החזרת הדפדוף אליי'))) : null,
    h('div', { class: 'band-opts' },
      toggle(t('הנגנים עוקבים אחריי (השיר שאני בו נפתח אצלם)'), leadOpts().lead, v => setLeadOpt('lead', v).then(render)),
      leadOpts().lead ? toggle(t('כולם מדפדפים איתי ביחד'), leadOpts().turns, v => setLeadOpt('turns', v)) : h('p', { class: 'hint' }, t('כל נגן עובר בסטליסט לבד.'))),
    h('div', { class: 'list' }, ...band.peers.map(m => h('div', { class: 'li' },
      h('span', { class: 'dot ' + (m.peer.state === 'open' ? 'ok' : 'bad') }),
      m.info.instrument ? instIcon(m.info.instrument) : null, h('b', { dir: 'auto' }, m.info.name), h('span', { class: 'muted', dir: 'auto' }, m.info.instrument ? ' · ' + t(m.info.instrument) : ''), m.guest ? h('span', { class: 'tag-guest' }, t('טלפון')) : null,
      h('span', { class: 'muted' }, ' · ' + (m.peer.state === 'lost' ? t('החיבור נחלש…') : m.peer.state !== 'open' ? t('מנותק') : band.controlBy === m ? t('מדפדף לכולם') : m.state.missing && m.state.missing.length ? t('מקבל {n} שירים…', { n: m.state.missing.length }) : m.state.follow === false ? t('לא עוקב') : t('עוקב')),
        m.state.ready ? readyLabel(m.state.ready) : ''),
      m.peer.state === 'open' && band.controlBy !== m ? h('button', { class: 'btn labeled small', onclick: () => giveControl(m) }, t('העברת הדפדוף')) : null,
      (m.peer.state === 'failed' || m.peer.state === 'closed') && !m.dev ? h('button', { class: 'btn labeled small primary', onclick: () => invite(m) }, t('חיבור מחדש')) : null,
      h('button', { class: 'btn ghost small', onclick: () => { if (band.controlBy === m) takeControl(); m.peer.close(); band.peers = band.peers.filter(x => x !== m); changed(); }, 'aria-label': t('ניתוק') }, icon('close'))))),
    h('div', { class: 'row' },
      h('button', { class: 'btn labeled', onclick: () => shareFonts() }, t('שליחת הגופנים שלי')),
      h('button', { class: 'btn labeled danger', onclick: async () => { if (await confirmBox(t('לסיים את הלהקה ולנתק את כולם?'), t('סיום|band'), true)) leaveBand(); } }, t('סיום|band'))),
    h('h3', {}, t('הודעה לכולם')),
    h('div', { class: 'cues' }, ...CUES.map(c => h('button', { class: 'chip', onclick: () => sendCue(c) }, t(c + '|cue')))),
    cueInput(),
    h('p', { class: 'hint' }, t('הדפדוף, השיר, הטון והסטליסט שלך עוברים לכולם לבד. כל נגן רואה את הפרט שלו, ועובר עמוד באותה תיבה שבה אתה.')),
  ];
  const cueInput = () => {
    const i = h('input', { class: 'input', dir: 'auto', placeholder: t('הודעה חופשית…') });
    const go = () => { sendCue(i.value.trim()); i.value = ''; };
    i.onkeydown = e => { if (e.key === 'Enter') go(); };
    return h('div', { class: 'row' }, i, h('button', { class: 'btn labeled', onclick: go }, t('שליחה')));
  };
  const memberView = () => !band.leader ? [
    h('p', {}, h('span', { class: 'dot bad' }), t(' החיבור ללידר '), h('b', { dir: 'auto' }, band.lostLeader ? band.lostLeader.name : ''), t(' נותק. הסטליסט והשירים נשארו אצלך.')),
    band.retrying ? h('p', { class: 'hint' }, t('מתחבר שוב לבד…')) : null,
    h('div', { class: 'row' },
      h('button', { class: 'btn labeled primary big', onclick: () => joinFlow() }, icon('sync'), t('חיבור מחדש ללידר')),
      h('button', { class: 'btn labeled', onclick: () => leaveBand() }, t('יציאה מהלהקה'))),
    h('p', { class: 'hint' }, t('או סורקים שוב את הקוד שעל המסך של הלידר.')),
  ] : [
    h('p', {}, h('span', { class: 'dot ' + (band.leader.state === 'open' ? 'ok' : 'bad') }), band.leader.state === 'lost' ? t(' החיבור נחלש… ') : t(' מחובר ללידר '), h('b', { dir: 'auto' }, band.leaderInfo ? band.leaderInfo.name : '')),
    band.control ? h('div', { class: 'row' }, h('b', {}, t('הדפדוף אצלך – כולם עוקבים אחריך.')), h('button', { class: 'btn labeled', onclick: () => giveBack() }, t('החזרה ללידר')))
      : band.controller ? h('p', { class: 'hint' }, t('הדפדוף עכשיו אצל {name}', { name: band.controller })) : null,
    toggle(t('לעקוב אחרי הלידר (שיר, טון ודפדוף)'), band.follow, v => setFollow(v)),
    wanted.size ? h('p', { class: 'hint' }, t('מקבל {n} שירים מהלידר…', { n: wanted.size })) : null,
    band.cues.length ? h('div', { class: 'list' }, ...band.cues.slice(0, 5).map(c => h('div', { class: 'li' }, h('span', { dir: 'auto' }, t(c.text + '|cue')), h('small', { class: 'muted' }, new Date(c.at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }))))) : null,
    h('div', { class: 'row' }, h('button', { class: 'btn labeled danger', onclick: () => leaveBand() }, t('התנתקות'))),
    h('p', { class: 'hint' }, t('אפשר תמיד לדפדף לבד. הדפדוף הבא של הלידר מחזיר אותך למקום שלו.')),
  ];
  // leader: one QR for the whole band, a link to the public site: a phone's camera opens it and the
  // musician picks an instrument (guest.js); an iPad with the app scans it in "join" and is a full member.
  // With no internet here: the direct code, and the musician's code is scanned back from here
  let box = null; let boxPeer = null;
  const joinBox = () => {
    if (!box) {
      box = h('div', { class: 'band-join' }, h('p', { class: 'hint' }, t('מכין קוד…')));
      (async () => {
        try {
          const { qrCanvas, codeView } = await import('./qr.js');
          const r = navigator.onLine === false ? null : await openRelay().catch(() => null);
          if (r) {
            const url = publicLink(r, lang());
            const qr = await qrCanvas(url, 640);
            qr.classList.add('qr-public');
            qr.onclick = () => bigQr(url);
            const copy = h('button', { class: 'btn labeled', onclick: async () => { try { await navigator.clipboard.writeText(url); toast(t('הקישור הועתק')); } catch { toast(url, 6000); } } }, icon('copy'), t('העתקת הקישור'));
            const share = navigator.share ? h('button', { class: 'btn labeled', onclick: () => navigator.share({ url, title: t('התווים להופעה') }).catch(() => {}) }, icon('share'), t('שליחה')) : null;
            box.replaceChildren(
              h('p', { class: 'code-cap' }, t('הנגנים סורקים במצלמה של הטלפון, בוחרים כלי, והתווים שלהם נטענים')),
              qr,
              h('div', { class: 'row center' }, h('button', { class: 'btn labeled primary', onclick: () => bigQr(url) }, icon('fullscreen'), t('QR גדול')), copy, share),
              r.list ? h('p', { class: 'hint' }, t('הקישור קבוע לסטליסט הזה: אפשר להדפיס אותו או לשלוח מראש. מי שפותח אותו מחכה, ומתחבר לבד כשהשיתוף פתוח כאן.')) : null,
              h('p', { class: 'hint' }, t('עובד הכי טוב כשכולם על אותה רשת Wi-Fi. מי שהחיבור שלו נופל מתחבר שוב לבד.')),
              h('div', { class: 'row center' },
                h('button', { class: 'btn labeled small', onclick: () => offlineBox() }, t('אין אינטרנט? קוד ישיר')),
                r.list ? h('button', { class: 'btn labeled small', onclick: () => newLink(r.list) }, t('קישור חדש')) : null));
            return;
          }
          offlineBox(codeView);
        } catch (e) { box.replaceChildren(h('p', { class: 'hint' }, e.message)); }
      })();
    }
    return box;
  };
  const offlineBox = async codeView => {
    if (!codeView) ({ codeView } = await import('./qr.js'));
    box.replaceChildren(h('p', { class: 'hint' }, t('מכין קוד…')));
    if (boxPeer) boxPeer.close();
    const peer = new Peer();
    const code = await peer.invite();
    boxPeer = peer;
    box.replaceChildren(await codeView(code, t('אייפד עם האפליקציה סורק את הקוד הזה ב"הצטרפות ללידר"')),
      h('p', { class: 'hint' }, t('בלי אינטרנט: אחרי שהנגן סורק, הוא מראה קוד משלו, ואותו סורקים כאן.')),
      h('button', { class: 'btn labeled primary', onclick: () => scanAnswer(peer) }, t('סריקת הקוד של הנגן')));
  };
  // the QR over the whole screen, to hold up or put on a stand
  const bigQr = async url => {
    const { qrCanvas } = await import('./qr.js');
    const c = await qrCanvas(url, 1200);
    const ov = h('div', { class: 'qr-overlay', onclick: () => ov.remove() },
      h('p', {}, t('סורקים במצלמה ומקבלים את התווים')), c, h('small', {}, t('נגיעה לסגירה')));
    document.body.append(ov);
  };
  const freshBox = () => { box = null; };
  // the old link stops working (it was sent to the wrong people, or the band changed)
  const newLink = async id => {
    if (!await confirmBox(t('ליצור קישור חדש? הקישור וה-QR הישנים יפסיקו לעבוד.'), t('קישור חדש'), true)) return;
    const l = store.state.setlists.find(x => x.id === id);
    if (l) { delete l.share; store.save('setlists'); }
    closeRelay(); freshBox(); render();
  };
  const scanAnswer = async peer => {
    const { scanner } = await import('./qr.js');
    scan = scanner(async text => {
      try { await addMusician(peer, text); toast(t('נגן התחבר')); boxPeer = null; freshBox(); scan = null; render(); return true; }
      catch (e) { toast(e.message, 4000); return false; }
    });
    body.replaceChildren(h('p', {}, t('סורקים את הקוד שמופיע עכשיו אצל הנגן')), scan.el,
      h('button', { class: 'btn labeled', onclick: () => { scan.stop(); scan = null; render(); } }, t('ביטול')));
  };
  // leader: a code for one musician, scanned back (a musician from an older version of the app)
  const invite = async (replace = null) => {
    body.replaceChildren(h('p', { class: 'hint' }, t('מכין קוד…')));
    try {
      const { codeView, scanner } = await import('./qr.js');
      const { peer, code } = await newInvite();
      const view = await codeView(code.replace(/;R=.*$/, ''), replace ? t('1. {name} סורק את הקוד הזה ("חיבור מחדש ללידר")', { name: replace.info.name }) : t('1. הנגן סורק את הקוד הזה ("הצטרפות ללידר")'));
      const next = h('button', { class: 'btn labeled primary big', onclick: () => {
        scan = scanner(async text => {
          try {
            if (replace) { band.peers = band.peers.filter(x => x !== replace); replace.peer.close(); }
            await addMusician(peer, text); toast(t('נגן התחבר')); scan = null; render(); return true;
          }
          catch (e) { toast(e.message, 4000); return false; }
        });
        body.replaceChildren(h('p', {}, t('2. סורקים את הקוד שמופיע עכשיו אצל הנגן')), scan.el,
          h('button', { class: 'btn labeled', onclick: () => { scan.stop(); scan = null; render(); } }, t('ביטול')));
      } }, t('2. סריקת הקוד של הנגן'));
      body.replaceChildren(view, next, h('button', { class: 'btn labeled', onclick: () => { peer.close(); render(); } }, t('ביטול')));
    } catch (e) { toast(e.message, 5000); render(); }
  };
  // musician: scan the leader's invitation, then show the answer
  const joinFlow = async () => {
    const { codeView, scanner } = await import('./qr.js');
    scan = scanner(async text => {
      try {
        // one scan: through the relay, when both iPads have internet
        if (/;R=/.test(text) || isJoinLink(text)) {
          scan.stop();
          scan = { stop() {} };
          body.replaceChildren(h('p', { class: 'hint' }, t('מתחבר ללידר…')));
          if (await joinByRelay(text)) { scan = null; render(); return true; }
          if (isJoinLink(text)) { toast(t('המנהל לא ענה. בדוק שמסך השיתוף פתוח אצלו'), 5000); scan = null; render(); return true; }
        }
        const answer = await join(text, () => { scan = null; render(); });
        scan = { stop() {} };   // keep the answer on screen until connected
        body.replaceChildren(await codeView(answer, t('אין חיבור לאינטרנט: הלידר סורק את הקוד הזה ("סריקת הקוד של הנגן")')), h('p', { class: 'hint' }, t('מחכה לחיבור…')));
        return true;
      } catch (e) { toast(e.message, 4000); return false; }
    });
    body.replaceChildren(h('p', {}, t('סורקים את הקוד שעל המסך של הלידר')), scan.el,
      h('button', { class: 'btn labeled', onclick: () => { scan.stop(); scan = null; render(); } }, t('ביטול')));
  };
  render();
  return sh;
}

// a small status for the library and viewer
export function bandLabel() {
  if (band.role === 'leader') return t('לידר · {n}', { n: band.peers.filter(m => m.peer.state === 'open').length });
  if (band.role === 'member') return !band.leader ? t('מנותק') : band.control ? t('מדפדף לכולם') : band.follow ? t('עוקב') : t('מחובר');
  return '';
}
