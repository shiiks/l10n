/** Entry point. */
import { initApp, app } from './app.js';
import { createShell } from './ui/shell.js';
import { router } from './core/router.js';
import { store } from './core/store.js';
import { inbox } from './core/inbox.js';
import { t } from './core/i18n.js';
import { toast } from './ui/toast.js';

const root = document.getElementById('app');

async function boot() {
  await initApp();
  app.inbox = inbox;
  await inbox.load(app.query);
  createShell(root, app);
  // Content handed over by another app opens on the screen that can use it.
  if (inbox.route) history.replaceState(null, '', `${location.pathname}#/${inbox.route}`);
  router.start();
  inbox.on('item', () => { if (inbox.route) router.go(inbox.route); });
  document.documentElement.dataset.ready = '1';

  if (!store.get('ui.onboarded') && !app.query.has('skipOnboarding') && router.route.name !== 'join' && !inbox.item) {
    import('./ui/onboarding.js').then((mod) => mod.startOnboarding(app)).catch((err) => console.warn('[boot] onboarding unavailable', err));
  }

  watchInstall();
  registerServiceWorker();
}

/** Remember the browser's install offer so Settings can show an "Install" button (store path rt.install, never persisted). */
function watchInstall() {
  const standalone = matchMedia('(display-mode: standalone)').matches || /** @type {any} */ (navigator).standalone === true;
  store.set('rt.install', standalone ? 'installed' : 'unavailable');
  addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    app.installPrompt = /** @type {any} */ (event);
    store.set('rt.install', 'available');
  });
  addEventListener('appinstalled', () => {
    app.installPrompt = null;
    store.set('rt.install', 'installed');
  });
}

/**
 * Offline shell. Skipped on plain localhost unless asked for (?sw), so development never serves stale files.
 * A new version is announced and applied only when the user agrees — never under a running conversation.
 */
async function registerServiceWorker() {
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  if (!('serviceWorker' in navigator) || !(location.protocol === 'https:' || (local && app.query.has('sw')))) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) {
      // First install: the shell is now saved on this device.
      if (!store.get('ui.offlineAnnounced')) { store.set('ui.offlineAnnounced', true); toast.ok(t('pwa.offline.ready')); }
      return;
    }
    if (reloading) return;
    reloading = true;
    location.reload();
  });
  try {
    const registration = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    const offer = (worker) => toast(t('pwa.update.ready'), { duration: 0, action: { label: t('pwa.update.reload'), run: () => worker.postMessage('SKIP_WAITING') } });
    if (registration.waiting && hadController) offer(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      worker?.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offer(worker);
      });
    });
    // Long-lived tabs (a kiosk, a tablet on a counter) still find updates.
    setInterval(() => registration.update().catch(() => {}), 60 * 60 * 1000);
  } catch (err) {
    console.warn('[boot] service worker failed', err);
  }
}

boot().catch((err) => {
  console.error('[boot] failed', err);
  root.replaceChildren();
  const box = document.createElement('div');
  box.className = 'empty';
  box.style.gridColumn = '1 / -1';
  const title = document.createElement('div');
  title.className = 'empty-title';
  title.textContent = 'l10n could not start';
  const detail = document.createElement('p');
  detail.textContent = String(err?.message || err);
  const retry = document.createElement('button');
  retry.className = 'btn btn-primary';
  retry.textContent = 'Reload';
  retry.onclick = () => location.reload();
  box.append(title, detail, retry);
  root.append(box);
});
