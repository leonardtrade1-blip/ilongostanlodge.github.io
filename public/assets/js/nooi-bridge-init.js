(function initNooiWebsiteBridge() {
  try {
    if (typeof window === 'undefined' || !window.NooiBeacon) return;
    if (window.NooiWebsiteBeacon) return;
    var beacon = window.NooiBeacon.initNooiBeacon({
      projectId: 'hotel-website',
      endpoint: '/api/nooi/beacon',
      releaseVersion: '2.0.0',
      interceptFetch: true,
      maxPerMinute: 15,
      flushIntervalMs: 3000,
    });
    window.NooiWebsiteBeacon = beacon;
  } catch (_err) {
    // Non-blocking telemetry initialization; never disrupt guest booking UI.
  }
})();
