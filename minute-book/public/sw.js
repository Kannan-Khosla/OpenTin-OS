// Only an offline explanation is provided; financial data and credentials are never cached.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
self.addEventListener("fetch", (event) => {
  if (
    event.request.mode !== "navigate" ||
    new URL(event.request.url).origin !== self.location.origin
  )
    return;
  event.respondWith(
    fetch(event.request).catch(
      () =>
        new Response(
          '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#0f263b"><title>OpenTin OS · Offline</title><style>body{margin:0;background:#f5f7fa;color:#172b40;font:16px/1.6 system-ui,sans-serif}main{max-width:460px;margin:15vh auto;padding:28px}h1{font-size:28px;letter-spacing:-.03em}p{color:#68778a}a{color:#2457d6}a:focus-visible{outline:3px solid #2457d6;outline-offset:4px}</style><main><strong>OpenTin OS</strong><h1>You’re offline.</h1><p>Reconnect to open your private workspace. Payments and entries require a connection.</p><p><a href="/">Try again</a></p></main></html>',
          {
            status: 503,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          },
        ),
    ),
  );
});
