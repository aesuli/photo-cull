'use strict';
// Service worker of the installed app. It caches nothing: photos and ratings always come from the
// server. Its only job is to explain what to do when the app is opened and the server is not running.
const NOT_RUNNING = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Photo Cull</title>
<style>
  html,body{height:100%;margin:0}
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;
       padding:0 24px;box-sizing:border-box;text-align:center;background:#111;color:#ddd;font:16px system-ui,sans-serif}
  h1{font-size:1.3rem;margin:0}
  p{margin:0;color:#aaa;max-width:30em}
</style></head>
<body>
  <h1 id="not-running">Photo Cull is not running</h1>
  <p>Start Photo Cull on the computer that has your photos. This page opens it as soon as it answers.</p>
<script>
(function poll() {
  fetch('/?_=' + Date.now(), { cache: 'no-store' })
    .then(function (r) { if (r.ok) location.reload(); else setTimeout(poll, 2000); })
    .catch(function () { setTimeout(poll, 2000); });
})();
</script>
</body></html>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate' || new URL(event.request.url).pathname !== '/') return;
  event.respondWith(fetch(event.request).catch(
    () => new Response(NOT_RUNNING, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
