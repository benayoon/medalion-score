// A guest's songs: the leader sends the PDFs of the guest's own part, in the keys of the show, ready to show
// as they are. Nothing is engraved or drawn on the guest's phone, and nothing else of the library goes out.
//
//   leader: sendGuestSong(peer, member, hash, semis)  → files { kind: 'gsong', hash, i, n, name, spec? }
//   guest:  receiveGuestFile(meta, buf)               → the song in the guest's library (marked as the guest's);
//           its title once the last file of the song came (else false)
import * as store from './store.js';
import * as db from './db.js';
import { t } from './i18n.js';
import { instrumentOf, PICKS } from './instruments.js';
import { matchPart } from './music.js';

// the parts of a version that belong to an instrument (by its name, e.g. "חצוצרה"); [] when none does
export function partsFor(parts, instrument) {
  if (!instrument || !parts.length) return [];
  const pick = PICKS.find(p => p[1] === instrument || t(p[1]) === instrument || p[0] === instrument);
  const kind = pick ? pick[0] : instrumentOf(instrument);
  const byKind = kind !== 'other' ? parts.filter(p => instrumentOf(p.name) === kind) : [];
  if (byKind.length) return byKind;
  const i = matchPart(parts, pick ? pick[2] : instrument);
  return i >= 0 ? [parts[i]] : [];
}

const sending = new Map();
export function sendGuestSong(peer, m, hash, semis) {
  const key = m.info.instrument + '|' + hash;
  const jobs = sending.get(peer) || new Map(); sending.set(peer, jobs);
  if (jobs.has(key)) return jobs.get(key);
  const p = doSend(peer, m, hash, Array.isArray(semis) ? semis : [0]).catch(e => console.warn('guest song', e)).finally(() => jobs.delete(key));
  jobs.set(key, p);
  return p;
}

async function doSend(peer, m, hash, semisList) {
  const f = store.findByHash(hash);
  if (!f) return;
  const s = store.scoreById(f.song.id);
  let v = f.version;
  const keys = [...new Set([0, ...semisList.map(x => +x || 0).filter(x => x && Math.abs(x) <= 6)])];
  // a key of the show this iPad has no PDF of yet: MuseScore makes it (all parts) before it goes out
  const { canEngrave, engraveKey } = await import('./importer.js');
  for (const k of keys) {
    // (never while the leader's iPad is in a show: the guest is shown the song in its original key, marked)
    if (!k || (v.transposed || {})[k] || !s || s.version !== v || !canEngrave(s) || store.state.performing) continue;
    try { await engraveKey(s.id, k, { quiet: true }); } catch (e) { console.warn('guest key', k, e); }
    v = (store.findByHash(hash) || f).version;
  }
  const names = partsFor(v.parts, m.info.instrument).map(p => p.name);
  const files = []; const list = [];
  for (const k of keys) {
    const set = k ? (v.transposed || {})[k] : v;
    if (!set) continue;
    const refs = names.map(n => set.parts.find(p => p.name === n)).filter(Boolean);
    // no part of this instrument: the full score (or every part, when there is no score)
    const use = refs.length ? refs : set.score ? [null] : set.parts;
    for (const p of use) {
      const ref = p || set.score;
      if (!ref) continue;
      list.push({ semis: k, part: p ? p.name : null, pages: ref.pages || 0, layout: ref.layout || null });
      files.push(ref.pdfKey);
    }
  }
  if (!files.length) return;
  const spec = {
    title: s ? s.title : f.song.title, fileName: f.song.fileName || f.song.title, composer: s ? s.composer : '',
    keysig: s ? s.keysig : f.song.keysig, tempo: s ? s.tempo : f.song.tempo, timesig: s ? s.timesig : f.song.timesig,
    sig: v.sig, rehearsal: v.rehearsal || [], duration: v.duration || null, files: list,
  };
  for (let i = 0; i < files.length; i++) {
    const buf = await store.blobBuffer(files[i]);
    await peer.sendFile({ kind: 'gsong', hash, i, n: files.length, name: `${i}.pdf`, ...(i === 0 ? { spec } : {}) }, buf);
  }
}

// ---------------------------------------------------------------- guest
const inbox = new Map();
export async function receiveGuestFile(meta, buf) {
  const g = store.state.guest;
  if (!g || !meta.hash) return false;
  const box = inbox.get(meta.hash) || { files: [], spec: null };
  box.files[meta.i || 0] = buf;
  if (meta.spec) box.spec = meta.spec;
  inbox.set(meta.hash, box);
  if (!box.spec || box.files.filter(Boolean).length < (meta.n || 1)) return false;
  inbox.delete(meta.hash);
  if (store.findByHash(meta.hash)) return true;
  const sp = box.spec;
  const id = store.uid();
  const version = { v: 1, date: Date.now(), sig: sp.sig || meta.hash, pages: 0, score: null, parts: [], xml: null, rehearsal: sp.rehearsal || [], transposed: {}, duration: sp.duration || null };
  for (let i = 0; i < sp.files.length; i++) {
    const x = sp.files[i]; const data = box.files[i];
    if (!data) continue;
    const pdfKey = `${id}:g${x.semis}:${i}.pdf`;
    await db.setBlob(pdfKey, data.buffer.byteLength === data.length ? data.buffer : data.slice().buffer);
    const ref = { pdfKey, pages: x.pages, layout: x.layout };
    let set = version;
    if (x.semis) set = version.transposed[x.semis] = version.transposed[x.semis] || { sig: `${sp.sig}@${x.semis}`, date: Date.now(), pages: 0, score: null, parts: [] };
    if (x.part) set.parts.push({ name: x.part, ...ref }); else set.score = ref;
    if (!set.pages) set.pages = x.pages;
  }
  const song = {
    id, kind: 'song', title: sp.title || '?', fileName: sp.fileName || sp.title || '?', composer: sp.composer || '',
    keysig: sp.keysig, tempo: sp.tempo, timesig: sp.timesig, instruments: [], thumb: null,
    created: Date.now(), updated: Date.now(), guest: g.topic, versions: [version],
  };
  store.state.local.push(song);
  await store.saveNow('local');
  return song.title;
}

// everything a guest session left on this device (songs, the leader's setlist), except the one still open
export async function purgeGuest(keepTopic = null) {
  const old = store.state.local.filter(s => s.guest && s.guest !== keepTopic);
  for (const s of old) await store.deleteSong(s.id);
  const before = store.state.setlists.length;
  store.state.setlists = store.state.setlists.filter(l => !l.guest || l.guest === keepTopic);
  if (old.length) await store.saveNow('local');
  if (store.state.setlists.length !== before) await store.saveNow('setlists');
  return old.length;
}
