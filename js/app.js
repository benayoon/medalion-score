// Entry point. Everything runs on the iPad: no server, no account.
import * as store from './store.js';
import { t } from './i18n.js';
import { renderLibrary } from './library.js';
import { currentViewer } from './viewer.js';

async function main() {
  await store.load();
  // the leader's public link (#j=…): a guest who only reads the show, with no library around it
  const { linkToken } = await import('./guest.js');
  const link = linkToken();
  // a link opened in a tab already on the site
  window.addEventListener('hashchange', () => { const l = linkToken(); if (l && (!store.state.guest || l.topic !== store.state.guest.topic)) location.reload(); });
  if (link) {
    if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
    const { startGuest } = await import('./guest.js');
    await startGuest(link);
    return;
  }
  // what a guest session left here (the PDFs of a show that ended or was left open)
  if (store.state.local.some(s => s.guest) || store.state.setlists.some(l => l.guest)) await (await import('./guestpack.js')).purgeGuest(null);
  renderLibrary();

  if ('serviceWorker' in navigator && window.isSecureContext) {
    // A new version arrives while the app is open: the service worker swaps the cached files, and without a
    // reload the screens already loaded would go on with the old code while what loads later (the bar pad,
    // the gestures…) is new. That mix breaks things, so the app reloads once when a new version takes over
    // (after a show, never in the middle of one).
    let had = !!navigator.serviceWorker.controller; let reloading = false;
    const reload = () => { if (reloading) return; if (store.state.performing) { setTimeout(reload, 30000); return; } reloading = true; location.reload(); };
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!had) { had = true; return; } reload(); });
    navigator.serviceWorker.register('sw.js').then(reg => {
      // back in the app after a while: look for a new version now, not only when the app is opened afresh
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && navigator.onLine) reg.update().catch(() => {}); });
    }).catch(e => console.warn('SW', e));
  }
  // ask Safari not to evict the library (granted to apps added to the home screen)
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  // make sure the engines for live mode and PDF export are cached (the service worker keeps what it fetches)
  setTimeout(() => {
    if (!navigator.onLine) return;
    for (const f of ['vendor/pdf.min.mjs', 'vendor/pdf.worker.min.mjs', 'vendor/pdf-lib.min.js', 'vendor/verovio-toolkit-wasm.js']) fetch(f).catch(() => {});
    import('./engrave.js').then(m => m.warm());
  }, 8000);
  // keys chosen in setlists that MuseScore has not engraved yet (songs imported as .mscz)
  setTimeout(() => import('./importer.js').then(m => m.prepareKeys()).catch(e => console.warn(e)), 15000);

  store.onChange(what => {
    if (currentViewer()) return;
    if (what === 'local' && document.querySelector('.lib')) renderLibrary();
  });
  // the band button in the library shows who is connected
  import('./band.js').then(({ onBand }) => onBand(() => { if (!currentViewer() && document.querySelector('.lib') && !document.querySelector('.sheet')) renderLibrary(); }));
}

main().catch(e => {
  console.error(e);
  document.getElementById('app').textContent = t('שגיאה בטעינת האפליקציה: {msg}', { msg: e.message });
});
