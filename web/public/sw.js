// Shows push notifications (agent/agent_service/push.py sends them) and opens
// the right screen when one is tapped. It caches nothing.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data.json();
  } catch {
    // Still show something: iPhones turn notifications off for apps that don't.
  }
  event.waitUntil(
    self.registration.showNotification(message.title || "Waggle", {
      body: message.body || "Something new is waiting for you.",
      icon: "/icon-192.png",
      tag: message.tag,
      renotify: !!message.tag,
      data: { url: message.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const [open] = await self.clients.matchAll({ type: "window" });
      if (!open) return self.clients.openWindow(url);
      await open.focus();
      open.postMessage({ open: url });
    })(),
  );
});
