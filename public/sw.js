// Shows the hourly reminder. The server sends an empty push at the start of each hour.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('push', function (e) {
  e.waitUntil(self.registration.showNotification('Hourly Work Log', {
    body: 'Time to report what you worked on this past hour.',
    tag: 'hourly-report', renotify: true, icon: '/icon-192.png', badge: '/icon-192.png', vibrate: [300, 150, 300]
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) if ('focus' in list[i]) return list[i].focus();
    return self.clients.openWindow('/');
  }));
});
