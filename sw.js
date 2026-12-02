const scope = new URL(self.registration.scope);
const cachePrefix = 'primatek-operator-' + scope.pathname + ':';
const cacheName = cachePrefix + '3';
const app = new URL('index.html', scope).href;
const dustScript = new URL('docs/dust.js', scope).href;
const periodScript = new URL('docs/shift-period.js', scope).href;
const dependencies = [
  'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2',
  'https://cdn.tailwindcss.com/'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([app, dustScript, periodScript]);
    await Promise.all(dependencies.map(async url => {
      const response = await fetch(url, { mode: 'no-cors' });
      if (response.type !== 'opaque' && !response.ok) throw new Error('Dependency unavailable: ' + url);
      await cache.put(url, response);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(cachePrefix) && key !== cacheName)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const isOperatorPage = request.mode === 'navigate' && url.origin === scope.origin &&
    [scope.pathname, new URL(app).pathname].includes(url.pathname);
  const isDependency = url.href === periodScript || dependencies.includes(url.href);
  const isLocalAsset = url.href === dustScript || url.origin === scope.origin && ['image', 'manifest'].includes(request.destination);
  const isMascot = request.destination === 'image' && url.origin === 'https://raw.githubusercontent.com' &&
    url.pathname.startsWith('/gurusveta/primatek/main/assets/');
  if (!isOperatorPage && !isDependency && !isLocalAsset && !isMascot) return;

  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    const key = isOperatorPage ? app : request;
    if (isDependency) {
      const cached = await cache.match(url.href);
      if (cached) return cached;
    }
    const fallback = isOperatorPage ? await cache.match(key) : undefined;
    const controller = fallback ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 1200) : null;
    try {
      const response = await fetch(request, controller ? { signal: controller.signal } : undefined);
      if (fallback && (response.status >= 500 || response.status === 429)) return fallback;
      if ((response.ok || response.type === 'opaque') && !response.redirected) {
        await cache.put(key, response.clone()).catch(error => console.error(error));
      }
      return controller?.signal.aborted ? fallback : response;
    } catch {
      const cached = fallback || await cache.match(key);
      if (cached) return cached;
      if (request.destination === 'image') {
        // An uncached decorative image must also have a valid offline response.
        return fetch('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
      }
      return Response.error();
    } finally {
      if (timeout !== null) clearTimeout(timeout);
    }
  })());
});
