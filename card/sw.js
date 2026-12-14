/*
 * MaxFit service worker (2026-12-16): push notifications only. No caching, no fetch handler,
 * so it can never serve an old copy of the app.
 *
 * The server sends an EMPTY push (Apps Script can't do the encryption a message body needs).
 * So on every push this asks the Fuel backend "pushPeek" what to show, using this phone's own
 * push address as the proof (nobody else knows it), and shows that. If that can't be reached,
 * a plain "MaxFit" notice is shown anyway: iPhone drops the subscription of an app that gets a
 * push and shows nothing.
 */
const API = "https://script.google.com/macros/s/AKfycbw5B8tpkFA1wEC8b3F9IKeiuWDjtVoW5IdXRE71D4FHvtc96RVYzLYlQPoQzfrjplNe/exec";
const HOME = "https://maxfit.now/card/#fuel";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

async function whatToShow() {
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" }, // no CORS preflight
      body: JSON.stringify({ action: "pushPeek", endpoint: sub.endpoint }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await res.json();
    return data && data.ok && data.notice ? data.notice : null;
  } catch (err) {
    return null;
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      const notice = (await whatToShow()) || { title: "MaxFit", body: "Tap to open Fuel.", url: HOME, tag: "maxfit" };
      const icon = new URL("icons/icon-192.png", self.registration.scope).href;
      await self.registration.showNotification(String(notice.title || "MaxFit").slice(0, 80), {
        body: String(notice.body || "").slice(0, 200),
        icon: icon,
        badge: icon,
        tag: String(notice.tag || "maxfit"),
        data: { url: String(notice.url || HOME) },
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const raw = (event.notification.data && event.notification.data.url) || HOME;
  // Only ever open our own pages.
  const url = raw.indexOf(self.location.origin) === 0 ? raw : HOME;
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of open) {
        if (c.url.indexOf(self.location.origin) !== 0) continue;
        try {
          await c.focus();
          if (c.navigate) await c.navigate(url);
          return;
        } catch (err) {
          // Not ours to steer: open a fresh one below.
        }
      }
      await self.clients.openWindow(url);
    })()
  );
});
