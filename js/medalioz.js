// .medalioz: a ready setlist in one file, with every song in it (MEDALIOZ.md has the format).
//   exportSetlist(setlist)    → the file, shared or saved
//   importMedalioz(file)      → the songs into the library and the setlist made, in order
import { toast } from './ui.js';
import * as store from './store.js';
import * as db from './db.js';
import { t } from './i18n.js';
import { readZip, writeZip } from './zip.js';

export const EXT = 'medalioz';
const VERSION = 1;
const ITEM_SKIP = new Set(['uid', 'scoreId', 'hash', 'title', 'file']);
const safeName = s => String(s || 'setlist').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'setlist';

export async function buildMedalioz(l) {
  const { filesOfSong } = await import('./band.js');
  const entries = []; const songs = []; const index = new Map(); const items = [];
  let missing = 0; let mscz = false;
  for (const it of l.items) {
    const s = store.scoreById(it.scoreId);
    if (!s) { missing++; continue; }
    if (!index.has(s.id)) {
      const files = await filesOfSong(store.state.local.find(x => x.id === s.id), s.version);
      if (!files || !files.length) { missing++; continue; }
      const dir = 'songs/' + String(songs.length + 1).padStart(2, '0');
      for (const f of files) {
        if (/\.mscz$/i.test(f.name)) mscz = true;
        const d = f.data;
        entries.push({ name: `${dir}/${f.name}`, data: typeof d === 'string' ? d : new Uint8Array(d instanceof ArrayBuffer ? d : await new Blob([d]).arrayBuffer()) });
      }
      const m = store.metaFor(s.id);
      songs.push(Object.fromEntries(Object.entries({
        dir, title: s.title, composer: s.composer || undefined, tags: m.tags && m.tags.length ? m.tags : undefined,
        tempo: s.tempo || undefined, timesig: s.timesig || undefined, keysig: s.keysig != null && s.keysig !== '' ? +s.keysig : undefined,
        hash: store.songHash(s) || undefined,
      }).filter(([, v]) => v !== undefined)));
      index.set(s.id, songs.length - 1);
    }
    const item = { song: index.get(s.id) };
    for (const [k, v] of Object.entries(it)) if (!ITEM_SKIP.has(k) && v != null && v !== '') item[k] = v;
    items.push(item);
  }
  // the text fonts MuseScore files are engraved with (Hebrew titles, chord fonts)
  if (mscz) {
    for (const f of (await db.get('fonts')) || []) {
      const b = await db.getBlob(f.key);
      if (b) entries.push({ name: 'fonts/' + f.name, data: new Uint8Array(b instanceof Blob ? await b.arrayBuffer() : b) });
    }
  }
  const manifest = {
    format: 'medalioz', version: VERSION, created: new Date().toISOString(), app: 'Medalion Score',
    setlist: Object.fromEntries(Object.entries({ name: l.name, date: l.date || undefined, place: l.place || undefined }).filter(([, v]) => v !== undefined)),
    songs, items,
  };
  return { bytes: writeZip([{ name: 'medalioz.json', data: JSON.stringify(manifest, null, 1) }, ...entries]), songs: songs.length, missing };
}

export async function exportSetlist(l) {
  toast(t('מכין את הקובץ…'), 20000);
  let r;
  try { r = await buildMedalioz(l); } catch (e) { console.error(e); return toast(t('הייצוא נכשל: {msg}', { msg: e.message }), 5000); }
  const file = new File([r.bytes], safeName(l.name) + '.' + EXT, { type: 'application/octet-stream' });
  const size = r.bytes.length > 1e6 ? `${(r.bytes.length / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(r.bytes.length / 1e3))} KB`;
  toast(t('הקובץ מוכן: {n} שירים, {size}', { n: r.songs, size }) + (r.missing ? ' · ' + t('{n} חסרים באייפד ולא נכנסו', { n: r.missing }) : ''), 4000);
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    await navigator.share({ files: [file] }).catch(e => { if (e.name !== 'AbortError') toast(t('השיתוף נכשל: {msg}', { msg: e.message })); });
  } else {
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
}

// → the new setlist (or null)
export async function importMedalioz(file) {
  const { importFiles } = await import('./importer.js');
  const es = readZip(await file.arrayBuffer());
  const me = es.find(e => e.name === 'medalioz.json');
  if (!me) throw new Error(t('זה לא קובץ medalioz תקין'));
  const man = JSON.parse(await (await me.blob()).text());
  if (man.format !== 'medalioz' || !Array.isArray(man.songs) || !Array.isArray(man.items)) throw new Error(t('זה לא קובץ medalioz תקין'));
  if (man.version > VERSION) toast(t('הקובץ נוצר בגרסה חדשה יותר של האפליקציה; מייבא מה שאפשר'), 4000);
  const asFile = async (e, name) => new File([await e.blob()], name);
  // fonts first: the MuseScore files are engraved with them
  const fonts = es.filter(e => e.name.startsWith('fonts/'));
  if (fonts.length) await importFiles(await Promise.all(fonts.map(e => asFile(e, e.name.slice(6)))), { quiet: true });
  const ids = [];
  let added = 0;
  for (let i = 0; i < man.songs.length; i++) {
    const s = man.songs[i] || {};
    const dir = String(s.dir || '').replace(/\/+$/, '');
    const mine = dir ? es.filter(e => e.name.startsWith(dir + '/') && !e.name.endsWith('/')) : [];
    toast(t('מייבא את הסטליסט: שיר {i} מתוך {n}', { i: i + 1, n: man.songs.length }) + (s.title ? ` (${s.title})` : ''), 20000);
    if (!mine.length) { ids.push(null); continue; }
    const files = await Promise.all(mine.map(e => asFile(e, e.name.slice(dir.length + 1))));
    const hasMscz = files.some(f => /\.mscz$/i.test(f.name));
    const rep = await importFiles(files, { quiet: true, sig: !hasMscz && s.hash ? s.hash : null });
    const id = rep.ids[0] || null;
    ids.push(id);
    if (id && rep.added) {
      added++;
      const patch = {};
      for (const k of ['title', 'composer', 'tags', 'tempo', 'timesig', 'keysig']) if (s[k] != null && s[k] !== '') patch[k] = s[k];
      store.updateMeta(id, patch);
    }
  }
  const st = man.setlist || {};
  let name = String(st.name || file.name.replace(/\.medalioz$/i, '')).trim();
  if (store.state.setlists.some(x => x.name === name)) name += ' ' + t('(מקובץ)');
  const items = [];
  for (const it of man.items) {
    const id = ids[it && it.song];
    if (!id) continue;
    const { song, ...rest } = it;
    items.push({ ...rest, uid: store.uid(), scoreId: id });
  }
  const l = { id: store.uid(), name, date: st.date || '', place: st.place || '', template: '', created: Date.now(), items };
  store.state.setlists.push(l);
  await store.saveNow('setlists');
  const lost = man.items.length - items.length;
  toast(t('הסטליסט "{name}" נוסף: {n} שירים ({added} חדשים בספרייה)', { name, n: items.length, added }) + (lost ? ' · ' + t('{n} לא נקראו', { n: lost }) : ''), 5000);
  return l;
}
