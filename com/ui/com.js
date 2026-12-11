(() => {
  const STORAGE_KEY = 'ilo_com_session_v2';
  const LEGACY_STORAGE_KEY = 'ilo_com_session_v1';
  const UI_PREFS_KEY = 'ilo_com_ui_prefs_v1';
  const SEEN_STORAGE_KEY = 'ilo_com_seen_v1';
  const DEFAULT_SERVER = 'https://ilongostan.com';
  const ROUTE_PROBE_PATHS = ['/', '/dodoma', '/mbeya', '/dar', '/portal', '/api/health'];
  const TAB_ORDER = ['overview', 'future', 'telemetry', 'ops', 'bookings', 'archive', 'permissions'];

  function loadUiPrefs() {
    try {
      const raw = localStorage.getItem(UI_PREFS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return {
        showOverviewAudit: Boolean(parsed?.showOverviewAudit),
        showPermissionsAudit: Boolean(parsed?.showPermissionsAudit),
      };
    } catch {
      return { showOverviewAudit: false, showPermissionsAudit: false };
    }
  }

  function saveUiPrefs() {
    try {
      localStorage.setItem(UI_PREFS_KEY, JSON.stringify(state.uiPrefs));
    } catch {}
  }

  function defaultSeenState() {
    return {
      bookingKeys: [],
      futureSig: '',
      telemetrySig: '',
      opsSig: '',
      archiveSigs: [],
      archiveWarnSig: '',
      auditId: 0,
      overviewAlertSig: '',
    };
  }

  function loadSeenWatermarks() {
    try {
      const raw = localStorage.getItem(SEEN_STORAGE_KEY);
      if (!raw) return defaultSeenState();
      const p = JSON.parse(raw);
      return {
        bookingKeys: Array.isArray(p?.bookingKeys) ? p.bookingKeys.slice(0, 400) : [],
        futureSig: String(p?.futureSig || ''),
        telemetrySig: String(p?.telemetrySig || ''),
        opsSig: String(p?.opsSig || ''),
        archiveSigs: Array.isArray(p?.archiveSigs) ? p.archiveSigs.slice(0, 400) : [],
        archiveWarnSig: String(p?.archiveWarnSig || ''),
        auditId: Math.max(0, Number(p?.auditId || 0) || 0),
        overviewAlertSig: String(p?.overviewAlertSig || ''),
      };
    } catch {
      return defaultSeenState();
    }
  }

  function saveSeenWatermarks() {
    try {
      localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(state.seen));
    } catch {}
  }

  function resetSeenWatermarks() {
    state.seen = defaultSeenState();
    saveSeenWatermarks();
    updateSidebarBadges();
  }

  const state = {
    serverUrl: DEFAULT_SERVER,
    token: '',
    user: null,
    activeTab: 'overview',
    overview: null,
    technical: null,
    bookings: [],
    bookingsMeta: { activeCount: 0, inHouseCount: 0, liveTotal: 0 },
    archive: {
      overview: null,
      staging: null,
      selectedDayDate: '',
      selectedDayLog: null,
      searchFilter: { from: '', to: '', branch: 'all', type: 'all', q: '' },
      searchResults: null,
      showStagingRecords: false,
      lastExportDigest: '',
      wipeConfirmOpen: false,
    },
    permissionsData: null,
    auditLogs: [],
    probeResults: [],
    bookingsFilter: { branch: 'all', status: 'active', q: '' },
    editingUser: null,
    uiPrefs: loadUiPrefs(),
    seen: loadSeenWatermarks(),
    resetModal: {
      open: false,
      mode: 'partial',
      loadingPreview: false,
      executing: false,
      preview: null,
      previewError: '',
      confirmText: '',
      result: null,
    },
    confirmModal: {
      open: false,
      kicker: '',
      title: '',
      message: '',
      detail: '',
      confirmLabel: 'Confirm',
      danger: false,
      executing: false,
      error: '',
      onConfirm: null,
    },
    isFullscreen: false,
    online: true,
    lastError: '',
    loading: false,
    backArmedUntil: 0,
  };

  const nativePending = new Map();
  let nativeSeq = 0;
  let modalOpSeq = 0;

  window.__COM_NATIVE_CB = (cbId, payload) => {
    const entry = nativePending.get(cbId);
    if (!entry) return;
    nativePending.delete(cbId);
    clearTimeout(entry.timer);
    if (typeof payload === 'string') {
      try {
        entry.resolve(JSON.parse(payload));
        return;
      } catch {
        entry.resolve(payload);
        return;
      }
    }
    entry.resolve(payload);
  };

  window.__COM_SET_SAFE_INSETS = (top = 0, bottom = 0, left = 0, right = 0) => {
    const root = document.documentElement;
    root.style.setProperty('--safe-top', `${Math.max(0, Number(top) || 0)}px`);
    root.style.setProperty('--safe-bottom', `${Math.max(0, Number(bottom) || 0)}px`);
    root.style.setProperty('--safe-left', `${Math.max(0, Number(left) || 0)}px`);
    root.style.setProperty('--safe-right', `${Math.max(0, Number(right) || 0)}px`);
  };

  function nativeCall(methodName, ...args) {
    return new Promise((resolve, reject) => {
      const bridge = window.AndroidBridge;
      if (!bridge || typeof bridge[methodName] !== 'function') {
        reject(new Error(`AndroidBridge.${methodName} unavailable`));
        return;
      }
      const cbId = `cb_${++nativeSeq}_${Date.now()}`;
      const timer = setTimeout(() => {
        nativePending.delete(cbId);
        reject(new Error('Native network request timed out.'));
      }, 28000);
      nativePending.set(cbId, { resolve, reject, timer });
      try {
        bridge[methodName](cbId, ...args);
      } catch (err) {
        nativePending.delete(cbId);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  const esc = s =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const fmtTzs = n => `TZS ${Number(n || 0).toLocaleString('en-US')}`;
  const fmtBytes = b => {
    const n = Number(b || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(2)} MB`;
    return `${(n / 1073741824).toFixed(3)} GB`;
  };
  const isDesktopApp = () => Boolean(window.comDesktop && typeof window.comDesktop.apiRequest === 'function');
  const isMobileApp = () => Boolean(window.AndroidBridge);

  async function saveTextDownload(filename, text) {
    if (isDesktopApp() && typeof window.comDesktop.saveFile === 'function') {
      const res = await window.comDesktop.saveFile({ defaultName: filename, content: text });
      if (res?.ok) {
        showToast(`Saved to PC: ${res.path}`);
        return res;
      }
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.saveFileAsync === 'function') {
      const res = await nativeCall('saveFileAsync', filename, text);
      if (res?.ok) {
        showToast(`Saved to device: ${res.path}`);
        return res;
      }
    }
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Downloaded ${filename}`);
    return { ok: true, filename };
  }

  function normalizeBase(url) {
    const raw = String(url || DEFAULT_SERVER).trim().replace(/\/+$/, '');
    if (!raw) return DEFAULT_SERVER;
    if (!/^https?:\/\//i.test(raw)) return `https://${raw}`;
    return raw;
  }

  function triggerHaptic(kind = 'light') {
    try {
      if (window.AndroidBridge && typeof window.AndroidBridge.haptic === 'function') {
        window.AndroidBridge.haptic(kind);
      }
    } catch {}
  }

  async function copyTextValue(text) {
    const val = String(text || '');
    if (!val) return;
    try {
      if (isDesktopApp() && typeof window.comDesktop.copyText === 'function') {
        await window.comDesktop.copyText(val);
      } else if (window.AndroidBridge && typeof window.AndroidBridge.copyText === 'function') {
        window.AndroidBridge.copyText(val);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(val);
      }
      triggerHaptic('light');
      showToast(`Copied ${val}`);
    } catch {
      showToast(`Reference: ${val}`);
    }
  }

  function showToast(msg) {
    const el = document.getElementById('comToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function saveSession() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ serverUrl: state.serverUrl, token: state.token, user: state.user })
      );
    } catch {}
  }

  function loadSession() {
    try {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed?.serverUrl) state.serverUrl = normalizeBase(parsed.serverUrl);
      if (parsed?.token) state.token = parsed.token;
      if (parsed?.user) state.user = parsed.user;
    } catch {}
  }

  function clearSession() {
    state.token = '';
    state.user = null;
    state.overview = null;
    state.technical = null;
    state.bookings = [];
    state.bookingsMeta = { activeCount: 0, inHouseCount: 0, liveTotal: 0 };
    state.archive = {
      overview: null,
      staging: null,
      selectedDayDate: '',
      selectedDayLog: null,
      searchFilter: { from: '', to: '', branch: 'all', type: 'all', q: '' },
      searchResults: null,
      showStagingRecords: false,
      lastExportDigest: '',
      wipeConfirmOpen: false,
    };
    state.permissionsData = null;
    state.auditLogs = [];
    state.lastError = '';
    forceCloseAllModals();
    try { localStorage.removeItem(STORAGE_KEY); } catch {}
  }

  function hasPerm(perm) {
    if (!state.user) return false;
    if (state.user.role === 'super_admin' || state.user.owner) return true;
    return Array.isArray(state.user.permissions) && state.user.permissions.includes(perm);
  }

  function clientHeaderTag() {
    if (isMobileApp()) return 'com-mobile-apk/2.0';
    if (isDesktopApp()) return 'com-pc-electron/2.0';
    return 'com-web/2.0';
  }

  async function apiCall(apiPath, { method = 'GET', body = null, skipAuth = false } = {}) {
    const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const base = normalizeBase(state.serverUrl);
    const fullUrl = new URL(cleanPath, `${base}/`).toString();

    const headers = { 'X-COM-Client': clientHeaderTag() };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (!skipAuth && state.token) headers['Authorization'] = `Bearer ${state.token}`;
    const payloadStr = body !== null ? JSON.stringify(body) : null;

    let resStatus = 0;
    let resText = '';
    let resOk = false;

    try {
      if (isDesktopApp()) {
        const res = await window.comDesktop.apiRequest({
          url: fullUrl,
          method,
          headers,
          body: payloadStr ?? undefined,
        });
        if (res?.networkError) {
          throw new Error(res.error || 'Network connection error');
        }
        resStatus = Number(res?.status || 0);
        resText = String(res?.text || '');
        resOk = Boolean(res?.ok);
      } else if (window.AndroidBridge && typeof window.AndroidBridge.httpRequestAsync === 'function') {
        const res = await nativeCall('httpRequestAsync', fullUrl, method, JSON.stringify(headers), payloadStr || '');
        if (res?.networkError) {
          throw new Error(res.error || 'Network connection error');
        }
        resStatus = Number(res?.status || 0);
        resText = String(res?.text || '');
        resOk = resStatus >= 200 && resStatus < 300;
      } else {
        const res = await fetch(fullUrl, {
          method,
          headers,
          body: payloadStr ?? undefined,
          cache: 'no-store',
        });
        resStatus = res.status;
        resText = await res.text();
        resOk = res.ok;
      }
      state.online = true;
      state.lastError = '';
    } catch (netErr) {
      state.online = false;
      state.lastError = netErr?.message || 'Unable to reach server.';
      updateHeaderIndicators();
      throw netErr;
    }

    let data = null;
    try { data = resText ? JSON.parse(resText) : null; } catch {}

    if (!resOk) {
      if (resStatus === 401 && !skipAuth) {
        clearSession();
        renderShell();
        const errBox = document.getElementById('comAuthError');
        if (errBox) {
          errBox.textContent = data?.error || 'Session expired. Please sign in again, Leonard.';
          errBox.classList.remove('hidden');
        }
      }
      throw new Error(data?.error || `HTTP ${resStatus || 'ERR'}`);
    }
    return data;
  }

  async function runPerformanceProbes() {
    const base = normalizeBase(state.serverUrl);
    if (isDesktopApp() && typeof window.comDesktop.probeRoutes === 'function') {
      const probes = await window.comDesktop.probeRoutes(base);
      if (Array.isArray(probes)) {
        state.probeResults = probes;
        return;
      }
    }
    if (window.AndroidBridge && typeof window.AndroidBridge.probeUrlsAsync === 'function') {
      const parsed = await nativeCall('probeUrlsAsync', base);
      if (Array.isArray(parsed)) {
        state.probeResults = parsed;
        return;
      }
    }
    state.probeResults = await Promise.all(
      ROUTE_PROBE_PATHS.map(async p => {
        const t0 = performance.now();
        try {
          const res = await fetch(`${base}${p}`, { cache: 'no-store' });
          return {
            path: p,
            status: res.status,
            ms: Math.round(performance.now() - t0),
            cacheControl: res.headers.get('cache-control') || '',
            speculationRules: res.headers.get('speculation-rules') || '',
          };
        } catch (err) {
          return {
            path: p,
            status: 0,
            ms: Math.round(performance.now() - t0),
            error: String(err?.message || 'Error'),
          };
        }
      })
    );
  }

  function getEatGreeting() {
    const hour = Number(state.overview?.businessDayInfo?.eatHour ?? new Date(Date.now() + 3 * 3600_000).getUTCHours());
    if (hour >= 5 && hour < 12) return 'Good morning, Leonard';
    if (hour >= 12 && hour < 17) return 'Good afternoon, Leonard';
    return 'Good evening, Leonard';
  }

  function getLiveEatTimeLabel() {
    const nowEat = new Date(Date.now() + 3 * 3600_000);
    const hh = String(nowEat.getUTCHours()).padStart(2, '0');
    const mm = String(nowEat.getUTCMinutes()).padStart(2, '0');
    const day = state.overview?.businessDayInfo?.businessDay || nowEat.toISOString().slice(0, 10);
    return `EAT ${hh}:${mm} · Day ${day}`;
  }

  function buildBookingSignalKey(b) {
    return `${String(b?.ref || '').trim().toUpperCase()}|${String(b?.status || '')}|${String(b?.updatedAt || '')}`;
  }

  function computeTabBadges(ov = state.overview) {
    const zero = {
      overview: { count: 0, alert: false },
      future: { count: 0, alert: false },
      telemetry: { count: 0, alert: false },
      ops: { count: 0, alert: false },
      bookings: { count: 0, alert: false },
      archive: { count: 0, alert: false },
      permissions: { count: 0, alert: false },
    };
    if (!ov || !ov.notifications) return zero;
    const n = ov.notifications;
    const seen = state.seen || defaultSeenState();

    // Bookings: count active/updated bookings not yet seen on Bookings tab
    const seenBkSet = new Set(Array.isArray(seen.bookingKeys) ? seen.bookingKeys : []);
    const liveSignals = Array.isArray(n.liveBookingSignals) ? n.liveBookingSignals : [];
    const unseenBookings = liveSignals.filter(b => b?.ref && !seenBkSet.has(buildBookingSignalKey(b))).length;
    zero.bookings = { count: unseenBookings, alert: false };

    // Future & Safety: unseen maintenance / future-mode switches active
    const futureAlertCount = Number(n.futureAlertCount || 0);
    const futureSig = String(n.futureStateSig || '');
    if (futureAlertCount > 0 && futureSig && futureSig !== seen.futureSig) {
      zero.future = { count: futureAlertCount, alert: true };
    }

    // Performance / Telemetry: unseen branch sync errors
    const teleAlerts = Array.isArray(n.telemetryAlerts) ? n.telemetryAlerts : [];
    const teleSig = JSON.stringify(teleAlerts);
    if (teleAlerts.length > 0 && teleSig !== seen.telemetrySig) {
      zero.telemetry = { count: teleAlerts.length, alert: true };
    }

    // Tech Ops: unseen pending/failed retries, failed emails, or active rate-limit blocks
    const oa = n.opsAlerts || {};
    const opsCount =
      Number(oa.pendingRetryCount || 0) +
      Number(oa.failedRetryCount || 0) +
      Number(oa.failedEmails24h || 0) +
      (Number(oa.activeRateLimitBuckets || 0) > 0 ? 1 : 0);
    const opsSig = `${oa.pendingRetryCount || 0}:${oa.failedRetryCount || 0}:${oa.failedEmails24h || 0}:${oa.activeRateLimitBuckets || 0}`;
    if (opsCount > 0 && opsSig !== seen.opsSig) {
      zero.ops = {
        count: opsCount,
        alert: Number(oa.failedRetryCount || 0) > 0 || Number(oa.failedEmails24h || 0) > 0,
      };
    }

    // Archive Vault: unseen staged/sealed archive entries or storage warnings
    const arch = n.archiveSignals || {};
    const stagedRefs = Array.isArray(arch.stagedRefs) ? arch.stagedRefs : [];
    const seenArchSet = new Set(Array.isArray(seen.archiveSigs) ? seen.archiveSigs : []);
    let unseenArchCount = stagedRefs.filter(s => s && !seenArchSet.has(s)).length;
    const archWarnSig = `${Number(arch.unsealedPastCount || 0)}:${String(arch.warningLevel || 'none')}`;
    if ((Number(arch.unsealedPastCount || 0) > 0 || arch.warningLevel === 'warning' || arch.warningLevel === 'critical') && archWarnSig !== seen.archiveWarnSig) {
      unseenArchCount += Number(arch.unsealedPastCount || 0) + (arch.warningLevel === 'warning' || arch.warningLevel === 'critical' ? 1 : 0);
    }
    if (unseenArchCount > 0) {
      zero.archive = {
        count: unseenArchCount,
        alert: arch.warningLevel === 'critical',
      };
    }

    // Account / Permissions: unseen new admin audit events (zero if trail cleared)
    const acct = n.accountSignals || {};
    const totalAudit = Number(acct.totalAuditCount || 0);
    const latestAuditId = Number(acct.latestAuditId || 0);
    const recentIds = Array.isArray(acct.recentAuditIds) ? acct.recentAuditIds : [];
    if (totalAudit > 0 && latestAuditId > Number(seen.auditId || 0)) {
      const unseenRecent = recentIds.filter(id => Number(id) > Number(seen.auditId || 0)).length;
      zero.permissions = { count: Math.max(1, unseenRecent), alert: false };
    }

    // Overview badge stays clean while on Overview; only flags new system emergencies while browsing other tabs
    const ovEmergency =
      (teleAlerts.length > 0 ? 1 : 0) +
      (ov.settings?.bookingControls?.maintenanceMode ? 1 : 0);
    const ovSig = `${teleSig}|M${ov.settings?.bookingControls?.maintenanceMode ? 1 : 0}`;
    if (state.activeTab !== 'overview' && ovEmergency > 0 && ovSig !== seen.overviewAlertSig) {
      zero.overview = { count: ovEmergency, alert: true };
    }

    return zero;
  }

  function updateSidebarBadges() {
    const badges = computeTabBadges(state.overview);
    document.querySelectorAll('[data-nav-badge]').forEach(el => {
      const tab = el.dataset.navBadge;
      const entry = badges[tab] || { count: 0, alert: false };
      const count = Math.max(0, Number(entry.count || 0));
      if (count <= 0) {
        el.textContent = '';
        el.classList.add('hidden');
        el.classList.remove('alert');
      } else {
        el.textContent = count > 99 ? '99+' : String(count);
        el.classList.remove('hidden');
        el.classList.toggle('alert', Boolean(entry.alert));
      }
    });
  }

  function markTabSeen(tab, ov = state.overview) {
    if (!ov?.notifications) {
      updateSidebarBadges();
      return;
    }
    const n = ov.notifications;
    const seen = state.seen || defaultSeenState();
    let changed = false;

    if (tab === 'overview') {
      const teleSig = JSON.stringify(Array.isArray(n.telemetryAlerts) ? n.telemetryAlerts : []);
      const ovSig = `${teleSig}|M${ov.settings?.bookingControls?.maintenanceMode ? 1 : 0}`;
      if (seen.overviewAlertSig !== ovSig) {
        seen.overviewAlertSig = ovSig;
        changed = true;
      }
    } else if (tab === 'bookings') {
      const keys = (Array.isArray(n.liveBookingSignals) ? n.liveBookingSignals : [])
        .map(b => buildBookingSignalKey(b))
        .filter(Boolean);
      const next = Array.from(new Set(keys)).slice(0, 400);
      if (JSON.stringify(seen.bookingKeys) !== JSON.stringify(next)) {
        seen.bookingKeys = next;
        changed = true;
      }
    } else if (tab === 'future') {
      const sig = String(n.futureStateSig || '');
      if (seen.futureSig !== sig) {
        seen.futureSig = sig;
        changed = true;
      }
    } else if (tab === 'telemetry') {
      const sig = JSON.stringify(Array.isArray(n.telemetryAlerts) ? n.telemetryAlerts : []);
      if (seen.telemetrySig !== sig) {
        seen.telemetrySig = sig;
        changed = true;
      }
    } else if (tab === 'ops') {
      const oa = n.opsAlerts || {};
      const sig = `${oa.pendingRetryCount || 0}:${oa.failedRetryCount || 0}:${oa.failedEmails24h || 0}:${oa.activeRateLimitBuckets || 0}`;
      if (seen.opsSig !== sig) {
        seen.opsSig = sig;
        changed = true;
      }
    } else if (tab === 'archive') {
      const arch = n.archiveSignals || {};
      const nextSigs = Array.from(new Set(Array.isArray(arch.stagedRefs) ? arch.stagedRefs : [])).slice(0, 400);
      const warnSig = `${Number(arch.unsealedPastCount || 0)}:${String(arch.warningLevel || 'none')}`;
      if (JSON.stringify(seen.archiveSigs) !== JSON.stringify(nextSigs) || seen.archiveWarnSig !== warnSig) {
        seen.archiveSigs = nextSigs;
        seen.archiveWarnSig = warnSig;
        changed = true;
      }
    } else if (tab === 'permissions') {
      const latestId = Number(n.accountSignals?.latestAuditId || 0);
      if (seen.auditId !== latestId) {
        seen.auditId = latestId;
        changed = true;
      }
    }

    state.seen = seen;
    if (changed) saveSeenWatermarks();
    updateSidebarBadges();
  }

  function updateHeaderIndicators() {
    const ov = state.overview;
    const ownerName = state.user?.displayName || 'Leonard';
    const topTarget = document.getElementById('comTopTarget');
    if (topTarget) topTarget.textContent = `${ownerName} (@${state.user?.username || 'leonard'}) · ${normalizeBase(state.serverUrl)}`;

    const connPill = document.getElementById('comConnPill');
    if (connPill) {
      connPill.textContent = state.online ? 'LIVE' : 'OFFLINE';
      connPill.className = `com-live-pill ${state.online ? 'ok' : 'danger'}`;
    }

    const clockEl = document.getElementById('comEatClock');
    if (clockEl) {
      clockEl.textContent = getLiveEatTimeLabel();
    }

    const fPill = document.getElementById('comFutureTopPill');
    if (fPill && ov?.settings?.futureMode) {
      const fm = ov.settings.futureMode;
      const anyBranch = fm.enabled || fm.branches?.dodoma || fm.branches?.mbeya || fm.branches?.dar;
      fPill.textContent = fm.enabled ? 'FUTURE: GLOBAL ON' : anyBranch ? 'FUTURE: PARTIAL' : 'FUTURE: OFF';
      fPill.className = `com-live-pill ${anyBranch ? 'future-on' : ''}`;
    }

    const mPill = document.getElementById('comModeTopPill');
    if (mPill && ov?.settings) {
      const bm = ov.settings.bookingMode || { mode: 'free_for_all', branches: {} };
      const modeVal = String(bm.mode || 'free_for_all').toLowerCase();
      const modeMap = {
        free_for_all: { lbl: 'MODE: FREE FOR ALL', cls: 'mode-pill-free' },
        members: { lbl: 'MODE: MEMBERS', cls: 'mode-pill-members' },
        paid: { lbl: 'MODE: PAID', cls: 'mode-pill-paid' },
      };
      const meta = modeMap[modeVal] || modeMap.free_for_all;
      const hasOverride = Boolean(bm.branches?.dodoma || bm.branches?.mbeya || bm.branches?.dar);
      mPill.textContent = hasOverride ? `${meta.lbl}*` : meta.lbl;
      mPill.className = `com-live-pill ${meta.cls}`;
    }

    const opBadge = document.getElementById('comOperatorBadge');
    if (opBadge && state.user) {
      opBadge.innerHTML = `
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="com-owner-avatar" style="width:34px;height:34px;font-size:0.88rem;border-radius:10px;">L</div>
          <div style="min-width:0;">
            <div style="font-weight:700;color:var(--gold-light);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(ownerName)}</div>
            <div style="font-size:0.71rem;color:var(--muted);">@${esc(state.user.username || 'leonard')} · Owner</div>
          </div>
        </div>
      `;
    }

    document.querySelectorAll('.com-nav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === state.activeTab);
    });
    updateSidebarBadges();
  }

  async function refreshAllData({ silent = false } = {}) {
    if (!state.token) return;
    if (!silent) state.loading = true;
    try {
      const tasks = [
        apiCall('/api/admin/overview').then(d => { state.overview = d; }),
      ];
      if (state.activeTab === 'telemetry' || state.activeTab === 'ops') {
        tasks.push(apiCall('/api/admin/technical').then(d => { state.technical = d; }));
      }
      if (state.activeTab === 'telemetry' && !state.probeResults.length) {
        tasks.push(runPerformanceProbes().catch(() => {}));
      }
      if (state.activeTab === 'bookings') {
        const q = state.bookingsFilter;
        const qs = `branch=${encodeURIComponent(q.branch)}&status=${encodeURIComponent(q.status)}&q=${encodeURIComponent(q.q)}`;
        tasks.push(apiCall(`/api/admin/bookings?${qs}`).then(d => {
          state.bookings = d?.bookings || [];
          state.bookingsMeta = {
            activeCount: Number(d?.activeCount ?? state.bookings.length),
            inHouseCount: Number(d?.inHouseCount ?? 0),
            liveTotal: Number(d?.liveTotal ?? state.bookings.length),
          };
        }));
      }
      if (state.activeTab === 'archive') {
        tasks.push(apiCall('/api/admin/archive/overview').then(d => { state.archive.overview = d; }));
        tasks.push(apiCall('/api/admin/archive/staging').then(d => { state.archive.staging = d; }));
        if (state.archive.selectedDayDate) {
          tasks.push(
            apiCall(`/api/admin/archive/logs/${encodeURIComponent(state.archive.selectedDayDate)}`)
              .then(d => { state.archive.selectedDayLog = d?.log || null; })
              .catch(() => { state.archive.selectedDayDate = ''; state.archive.selectedDayLog = null; })
          );
        }
      }
      if (state.activeTab === 'permissions') {
        tasks.push(apiCall('/api/admin/permissions').then(d => { state.permissionsData = d; }));
        tasks.push(apiCall('/api/admin/audit-logs').then(d => { state.auditLogs = d?.logs || []; }));
      }
      await Promise.all(tasks);
      state.lastError = '';
    } catch (err) {
      state.lastError = err?.message || 'Unable to sync with ILONGOSTAN server.';
      if (!silent) showToast(state.lastError);
    } finally {
      state.loading = false;
      if (state.overview) {
        markTabSeen(state.activeTab, state.overview);
      }
      updateHeaderIndicators();
      renderActiveTab();
    }
  }

  function renderAuditTrailSection({ context, logs = [], totalCount = logs.length, show = false, canPerm = false }) {
    const countLabel = Number(totalCount || logs.length || 0);
    if (!show) {
      return `
        <div class="com-audit-bar">
          <div class="com-audit-bar-meta">
            <strong>Admin Audit Trail</strong>
            <span class="com-live-pill">${countLabel} entries</span>
            <span style="color:var(--muted);">Closed to save UI space &mdash; click Show when needed.</span>
          </div>
          <div class="com-audit-actions">
            ${countLabel > 0 ? `<button type="button" class="com-btn com-btn-danger" data-audit-clear="${esc(context)}" ${canPerm ? '' : 'disabled'}>Clear &amp; Refresh (${countLabel} &rarr; 0)</button>` : ''}
            <button type="button" class="com-btn" data-audit-toggle="${esc(context)}">Show Audit Trail</button>
          </div>
        </div>
      `;
    }

    const isOverview = context === 'overview';
    return `
      <div class="com-card">
        <div class="com-card-head">
          <div>
            <h3>${isOverview ? 'Recent Admin Audit Activity' : 'Admin Audit Trail'} (${countLabel})</h3>
            <p style="font-size:0.78rem;color:var(--muted);margin-top:3px;">Security record of admin actions (logins, syncs, settings changes). Clear anytime to start fresh at 0.</p>
          </div>
          <div class="com-audit-actions">
            ${isOverview ? '<button type="button" class="com-chip-btn" data-jump-tab="permissions">Account Settings</button>' : ''}
            <button type="button" class="com-btn com-btn-danger" data-audit-clear="${esc(context)}" ${canPerm && countLabel > 0 ? '' : 'disabled'}>Clear &amp; Refresh (0)</button>
            <button type="button" class="com-btn" data-audit-toggle="${esc(context)}">Close &times;</button>
          </div>
        </div>
        <div class="com-table-wrap">
          <table class="com-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Target</th>
                ${isOverview ? '' : '<th>Detail</th>'}
              </tr>
            </thead>
            <tbody>
              ${(isOverview ? logs.slice(0, 8) : logs).map(l => `
                <tr>
                  <td style="white-space:nowrap;color:var(--muted);">${esc(String(l.created_at || '').replace('T', ' ').slice(0, 19))}</td>
                  <td><strong>${esc(l.actor)}</strong> ${isOverview ? `<span style="color:var(--muted);font-size:0.75rem;">(${esc(l.role)})</span>` : ''}</td>
                  <td>${esc(l.action)}</td>
                  <td style="color:var(--gold-light);">${esc(l.target || '-')}</td>
                  ${isOverview ? '' : `<td style="font-size:0.74rem;color:var(--muted);max-width:340px;word-break:break-word;">${esc(l.detail_json || '-')}</td>`}
                </tr>
              `).join('') || `<tr><td colspan="${isOverview ? '4' : '5'}" style="color:var(--muted);">Audit trail is clean &mdash; 0 entries.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderErrorBanner() {
    if (!state.lastError) return '';
    return `
      <div class="com-alert error" style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:0;">
        <span><strong>Connection Notice:</strong> ${esc(state.lastError)}</span>
        <button type="button" class="com-chip-btn" id="comRetrySyncBtn">Retry Sync</button>
      </div>
    `;
  }

  function renderOverviewTab() {
    const ov = state.overview;
    if (!ov) {
      return `
        ${renderErrorBanner()}
        <div class="com-card"><p style="color:var(--muted);">Loading live ILONGOSTAN system telemetry for Leonard...</p></div>
      `;
    }
    const fm = ov.settings.futureMode;
    const bm = ov.settings.bookingMode || { mode: 'free_for_all', branches: { dodoma: null, mbeya: null, dar: null }, membershipThresholdDays: 7 };
    const bc = ov.settings.bookingControls;
    const canFuture = hasPerm('manage_future_mode');
    const modeLabelOf = m => (m === 'members' ? 'MEMBERS' : m === 'paid' ? 'PAID' : 'FREE FOR ALL');
    const modePillClsOf = m => (m === 'members' ? 'mode-pill-members' : m === 'paid' ? 'mode-pill-paid' : 'mode-pill-free');
    const qualifiedMembers = Number(ov.membersSummary?.qualifiedMembersCount || 0);
    const totalRooms = ov.branches.reduce((s, b) => s + Number(b.totalRooms || 0), 0);
    const availToday = ov.branches.reduce((s, b) => s + Number(b.availableToday || 0), 0);
    const availTom = ov.branches.reduce((s, b) => s + Number(b.availableTomorrow || 0), 0);
    const pendingJobs = Number(ov.retryQueueSummary?.pending || 0) + Number(ov.retryQueueSummary?.failed || 0);

    return `
      ${renderErrorBanner()}

      <div class="com-card" style="padding:18px 22px;">
        <div class="com-card-head" style="margin-bottom:0;align-items:center;">
          <div>
            <div class="com-kicker">OWNER WORKSPACE · ALL MODES &amp; BRANCHES</div>
            <h2>${esc(getEatGreeting())}</h2>
            <p style="font-size:0.84rem;color:var(--muted);margin-top:4px;">Business Day <strong style="color:var(--gold-light);">${esc(ov.businessDayInfo.businessDay)}</strong> &middot; Active Portfolio Revenue: <strong style="color:var(--text);">${fmtTzs(ov.totals.revenueActiveTzs)}</strong></p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="com-btn" data-jump-tab="bookings">View Bookings (${ov.totals.activeBookings})</button>
            <button type="button" class="com-btn com-btn-gold" data-jump-tab="future">Safety &amp; Future Controls</button>
          </div>
        </div>
      </div>

      <div class="com-kpi-grid">
        <div class="com-kpi">
          <div class="com-kpi-lbl">Rooms Across 3 Branches</div>
          <div class="com-kpi-val">${availToday} / ${totalRooms}</div>
          <div class="com-kpi-sub">Open today &middot; ${availTom} open tomorrow</div>
        </div>
        <div class="com-kpi">
          <div class="com-kpi-lbl">Active (Pending Check-In)</div>
          <div class="com-kpi-val">${ov.totals.activeBookings}</div>
          <div class="com-kpi-sub">${ov.totals.sameDayCheckIns} today &middot; ${ov.totals.futureCheckIns} future &middot; ${ov.totals.inHouseBookings || 0} in-house</div>
        </div>
        <div class="com-kpi">
          <div class="com-kpi-lbl">Retry Queue &amp; Emails</div>
          <div class="com-kpi-val">${pendingJobs} Pending</div>
          <div class="com-kpi-sub">Emails 24h sent: ${ov.emailSummary24h?.sent || 0}</div>
        </div>
        <div class="com-kpi">
          <div class="com-kpi-lbl">Future Safety Status</div>
          <div class="com-kpi-val">${fm.enabled ? 'GLOBAL ON' : (ov.branches.some(b => b.futureModeActive) ? 'BRANCHES' : 'NORMAL')}</div>
          <div class="com-kpi-sub">${bc.maintenanceMode ? 'Maintenance 503 ON' : 'Public Site Online'}</div>
        </div>
      </div>

      <div class="com-card">
        <div class="com-card-head" style="margin-bottom:12px;align-items:center;">
          <div>
            <div class="com-kicker">BOOKING ACCEPTANCE MODE &middot; LIVE CONTROL</div>
            <h2>Active Mode: <span style="color:var(--gold-light);">${esc(modeLabelOf(bm.mode))}</span></h2>
            <p style="font-size:0.82rem;color:var(--muted);margin-top:4px;">
              Switch how bookings are accepted across ilongostan.com &middot; Qualified Members (7+ completed stays): <strong style="color:var(--text);">${qualifiedMembers}</strong> &middot; Zero Website Refunds Enforced
            </p>
          </div>
          <button type="button" class="com-btn" data-jump-tab="future">Branch Overrides &rarr;</button>
        </div>
        <div class="mode-quick-bar">
          ${[
            ['free_for_all', 'Mode 1: Free for All', 'Unpaid, 50% partial (>1d), or full paid'],
            ['members', 'Mode 2: Members', 'Members (7+ days) unpaid; non-members full only'],
            ['paid', 'Mode 3: Paid', 'Full paid only; 50% partial if >1 day'],
          ].map(([mKey, mTitle, mDesc]) => `
            <button type="button" class="mode-quick-btn ${bm.mode === mKey ? 'active' : ''}" data-quick-booking-mode="${mKey}" ${canFuture ? '' : 'disabled'}>
              <strong>${esc(mTitle)}</strong>
              <span>${esc(mDesc)}</span>
            </button>
          `).join('')}
        </div>
      </div>

      <div class="com-card com-future-hero">
        <div class="com-card-head" style="margin-bottom:0;align-items:center;">
          <div>
            <div class="com-kicker">SAFETY RULE · SAME-DAY LOCK</div>
            <h2>Future Booking Mode Quick Switch</h2>
            <p style="font-size:0.84rem;color:var(--muted);margin-top:4px;">When ON, visitors cannot see today's availability or book for today (${esc(ov.businessDayInfo.businessDay)}). All reservations start ${esc(ov.businessDayInfo.nextBusinessDay)}, preserving continued &amp; advance PMS stays.</p>
          </div>
          <div style="display:flex;gap:12px;align-items:center;">
            <label class="com-toggle" title="Toggle Global Future Mode">
              <input type="checkbox" id="ovQuickFutureToggle" ${fm.enabled ? 'checked' : ''} ${hasPerm('manage_future_mode') ? '' : 'disabled'} />
              <span class="com-toggle-slider"></span>
            </label>
            <button type="button" class="com-btn" data-jump-tab="future">Configure Branches &rarr;</button>
          </div>
        </div>
      </div>

      <div class="com-grid-3">
        ${ov.branches.map(b => `
          <div class="com-card" style="padding:18px;">
            <div class="com-card-head" style="margin-bottom:10px;">
              <div>
                <div class="com-kicker">${esc(b.city)}</div>
                <h3 style="font-size:1.1rem;">${esc(b.name)}</h3>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                <span class="com-live-pill ${modePillClsOf(b.bookingMode || bm.mode)}">${esc(modeLabelOf(b.bookingMode || bm.mode))}</span>
                <span class="com-live-pill ${b.futureModeActive ? 'future-on' : 'ok'}">${b.futureModeActive ? 'FUTURE ON' : 'NORMAL'}</span>
              </div>
            </div>
            <div style="font-size:0.83rem;color:var(--muted);display:grid;gap:6px;margin-bottom:12px;">
              <div>Today: <strong style="color:var(--text);">${b.availableToday}/${b.bookableRooms}</strong> free &middot; Tomorrow: <strong style="color:var(--gold-light);">${b.availableTomorrow}</strong> free</div>
              <div>Pending check-in: <strong>${b.activeBookings}</strong> &middot; In-house: <strong>${b.checkedInCount}</strong></div>
              <div>PMS Sync: <span style="color:var(--ok);">${esc(b.sync?.last_status || 'synced')}</span> &middot; Epoch ${b.sync?.pms_epoch ?? 0}</div>
            </div>
            <div class="com-switch-row" style="padding:9px 12px;">
              <span style="font-size:0.78rem;font-weight:600;">Branch Future Lock</span>
              <label class="com-toggle">
                <input type="checkbox" data-quick-branch-future="${esc(b.slug)}" ${fm.branches?.[b.slug] ? 'checked' : ''} ${hasPerm('manage_future_mode') ? '' : 'disabled'} />
                <span class="com-toggle-slider"></span>
              </label>
            </div>
          </div>
        `).join('')}
      </div>

      ${ov.archiveSummary ? `
        <div class="com-card" style="padding:18px 22px;">
          <div class="com-card-head" style="margin-bottom:10px;align-items:center;">
            <div>
              <div class="com-kicker">DEDICATED ARCHIVE VAULT &middot; ZERO LIVE D1 LOAD</div>
              <h3>Daily Cloud Archive (${ov.archiveSummary.totalSealedDays} Sealed Days &middot; ${ov.archiveSummary.totalArchivedRecords} Records)</h3>
              <p style="font-size:0.82rem;color:var(--muted);margin-top:4px;">
                Used: <strong style="color:var(--gold-light);">${fmtBytes(ov.archiveSummary.storageBytes)} / 1.00 GB</strong> (${Number(ov.archiveSummary.usagePercent || 0).toFixed(3)}%) &middot;
                Today&rsquo;s Collector (Auto-seals 23:59 EAT): <strong style="color:var(--text);">${ov.archiveSummary.pendingTodayCount}</strong> staged
              </p>
            </div>
            <button type="button" class="com-btn com-btn-gold" data-jump-tab="archive">Open Archive Vault &rarr;</button>
          </div>
          <div class="com-archive-meter">
            <div class="com-archive-fill ${ov.archiveSummary.warningLevel === 'critical' ? 'critical' : ov.archiveSummary.warningLevel === 'warning' ? 'warn' : ''}" style="width:${Math.min(100, Math.max(0.5, Number(ov.archiveSummary.usagePercent || 0)))}%"></div>
          </div>
        </div>
      ` : ''}

      ${renderAuditTrailSection({
        context: 'overview',
        logs: ov.recentAuditLogs || [],
        totalCount: Number(ov.notifications?.accountSignals?.totalAuditCount ?? (ov.recentAuditLogs || []).length),
        show: Boolean(state.uiPrefs?.showOverviewAudit),
        canPerm: hasPerm('manage_permissions'),
      })}
    `;
  }

  function renderFutureControlsTab() {
    const ov = state.overview;
    if (!ov) return renderErrorBanner();
    const fm = ov.settings.futureMode;
    const bm = ov.settings.bookingMode || { mode: 'free_for_all', branches: { dodoma: null, mbeya: null, dar: null }, membershipThresholdDays: 7, paymentGatewayEnabled: false };
    const bc = ov.settings.bookingControls;
    const today = ov.businessDayInfo.businessDay;
    const tom = ov.businessDayInfo.nextBusinessDay;
    const canFuture = hasPerm('manage_future_mode');
    const canMaint = hasPerm('manage_maintenance');

    const dayIsoPlus = n => {
      const t = Date.parse(`${today}T12:00:00Z`) + n * 86400_000;
      return new Date(t).toISOString().slice(0, 10);
    };

    const anyFuture = fm.enabled || fm.branches.dodoma || fm.branches.mbeya || fm.branches.dar;
    const totalTomorrowOpen = ov.branches.reduce((s, b) => s + Number(b.availableTomorrow || 0), 0);
    const qualifiedMembers = Number(ov.membersSummary?.qualifiedMembersCount || 0);
    const totalCompletedNights = Number(ov.membersSummary?.totalCompletedNights || 0);
    const modeLabelMap = { free_for_all: 'FREE FOR ALL', members: 'MEMBERS', paid: 'PAID' };
    const modePillMap = { free_for_all: 'mode-pill-free', members: 'mode-pill-members', paid: 'mode-pill-paid' };

    return `
      ${renderErrorBanner()}

      <div class="com-card">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">BOOKING ACCEPTANCE MODES &middot; CORE ENGINE</div>
            <h2>Booking Acceptance Mode Control</h2>
            <p style="font-size:0.85rem;color:var(--muted);max-width:780px;margin-top:6px;">
              Control who can make unpaid, 50% partial, or full paid reservations across the website or per branch.
              Modifications remain enabled across all modes: unpaid bookings may upgrade or downgrade; paid bookings are strictly <strong>upgrade-only</strong> with <strong>zero website refunds</strong> (emergency cases handled by front desk).
            </p>
          </div>
          <span class="com-live-pill ${modePillMap[bm.mode] || 'mode-pill-free'}">GLOBAL: ${esc(modeLabelMap[bm.mode] || 'FREE FOR ALL')}</span>
        </div>

        <input type="hidden" id="bmGlobalModeValue" value="${esc(bm.mode || 'free_for_all')}" />
        <div class="mode-grid" style="margin-bottom:16px;">
          ${[
            [
              'free_for_all',
              'Mode 1: Free for All',
              'Unpaid, 50% partial (2+ nights), or full paid bookings allowed for all guests. Current default behavior.',
            ],
            [
              'members',
              'Mode 2: Members',
              'Only verified Members (7+ completed stays; 1 day = 1 stay) can book unpaid. Non-members must pay in full (no unpaid or partial).',
            ],
            [
              'paid',
              'Mode 3: Paid',
              'Full payment required for everyone (no unpaid even for Members). 50% partial allowed only for stays >1 day (exact half of stay total).',
            ],
          ].map(([mKey, mTitle, mDesc]) => `
            <button type="button" class="mode-card ${bm.mode === mKey ? 'active' : ''}" data-select-booking-mode="${mKey}" ${canFuture ? '' : 'disabled'}>
              <div class="mode-card-top">
                <strong>${esc(mTitle)}</strong>
                <span class="com-live-pill ${modePillMap[mKey]}">${bm.mode === mKey ? 'ACTIVE' : 'SELECT'}</span>
              </div>
              <p>${esc(mDesc)}</p>
            </button>
          `).join('')}
        </div>

        <div class="com-grid-3" style="margin-bottom:14px;">
          ${[
            ['bmBranchDodoma', 'Dodoma Branch Mode', bm.branches?.dodoma || ''],
            ['bmBranchMbeya', 'Mbeya Branch Mode', bm.branches?.mbeya || ''],
            ['bmBranchDar', 'Dar es Salaam Mode', bm.branches?.dar || ''],
          ].map(([id, lbl, val]) => `
            <div class="com-field" style="margin:0;">
              <label for="${id}">${esc(lbl)}</label>
              <select id="${id}" ${canFuture ? '' : 'disabled'}>
                <option value="" ${!val ? 'selected' : ''}>Follow Global (${esc(modeLabelMap[bm.mode] || 'FREE FOR ALL')})</option>
                <option value="free_for_all" ${val === 'free_for_all' ? 'selected' : ''}>Mode 1: Free for All</option>
                <option value="members" ${val === 'members' ? 'selected' : ''}>Mode 2: Members</option>
                <option value="paid" ${val === 'paid' ? 'selected' : ''}>Mode 3: Paid</option>
              </select>
            </div>
          `).join('')}
        </div>

        <div class="com-info-banner" style="margin-bottom:14px;">
          <span>
            <strong>Core Rules Active:</strong>
            7 completed days = Member (${qualifiedMembers} qualified &middot; ${totalCompletedNights} completed stay-days logged) &middot;
            Strict Zero Online Refunds &middot;
            Paid = Upgrades Only &middot;
            Emergency Cases = Front Desk
          </span>
          <span class="com-live-pill">${bm.paymentGatewayEnabled ? 'GATEWAY: LIVE' : 'GATEWAY: AWAITING INTEGRATION'}</span>
        </div>

        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="com-btn com-btn-gold" id="comSaveBookingModeBtn" ${canFuture ? '' : 'disabled'}>Save Booking Mode Live</button>
        </div>
      </div>

      <div class="com-card com-future-hero">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">SAFETY FEATURE · OPTION NAME: FUTURE</div>
            <h2>Future Booking Safety Lock</h2>
            <p style="font-size:0.86rem;color:var(--muted);max-width:740px;margin-top:6px;">
              Protects same-day operational inventory: hides today's live availability and blocks same-day bookings website-wide or per branch. Bookings starting <strong>${esc(tom)}</strong> remain open and continue respecting PMS continued stays (${totalTomorrowOpen} rooms open tomorrow).
            </p>
          </div>
          <span class="com-live-pill ${anyFuture ? 'future-on' : ''}">${fm.enabled ? 'GLOBAL FUTURE ACTIVE' : anyFuture ? 'BRANCH-SCOPED ACTIVE' : 'ALL DATES OPEN'}</span>
        </div>

        <div class="com-grid-2" style="margin-bottom:14px;">
          <div class="com-switch-row">
            <div>
              <strong>Global Future Mode (All Branches)</strong>
              <div style="font-size:0.78rem;color:var(--muted);">Blocks same-day booking across Dodoma, Mbeya &amp; Dar immediately</div>
            </div>
            <label class="com-toggle">
              <input type="checkbox" id="futGlobalEnabled" ${fm.enabled ? 'checked' : ''} ${canFuture ? '' : 'disabled'} />
              <span class="com-toggle-slider"></span>
            </label>
          </div>
          <div class="com-switch-row">
            <div>
              <strong>Dodoma Branch Future Lock</strong>
              <div style="font-size:0.78rem;color:var(--muted);">Same-day bookings blocked on /dodoma &amp; Home widget</div>
            </div>
            <label class="com-toggle">
              <input type="checkbox" id="futDodomaEnabled" ${fm.branches.dodoma ? 'checked' : ''} ${canFuture ? '' : 'disabled'} />
              <span class="com-toggle-slider"></span>
            </label>
          </div>
          <div class="com-switch-row">
            <div>
              <strong>Mbeya Branch Future Lock</strong>
              <div style="font-size:0.78rem;color:var(--muted);">Same-day bookings blocked on /mbeya &amp; Home widget</div>
            </div>
            <label class="com-toggle">
              <input type="checkbox" id="futMbeyaEnabled" ${fm.branches.mbeya ? 'checked' : ''} ${canFuture ? '' : 'disabled'} />
              <span class="com-toggle-slider"></span>
            </label>
          </div>
          <div class="com-switch-row">
            <div>
              <strong>Dar es Salaam Future Lock</strong>
              <div style="font-size:0.78rem;color:var(--muted);">Same-day bookings blocked on /dar &amp; Home widget</div>
            </div>
            <label class="com-toggle">
              <input type="checkbox" id="futDarEnabled" ${fm.branches.dar ? 'checked' : ''} ${canFuture ? '' : 'disabled'} />
              <span class="com-toggle-slider"></span>
            </label>
          </div>
        </div>

        <div class="com-field">
          <label for="futNoticeInput">Guest-Facing Future Notice Banner</label>
          <input id="futNoticeInput" type="text" value="${esc(fm.notice)}" ${canFuture ? '' : 'disabled'} />
        </div>

        <div class="com-timeline-strip">
          <div class="com-day-box ${anyFuture ? 'blocked' : 'open'}">
            <div style="color:var(--muted);font-size:0.7rem;">TODAY (${esc(today)})</div>
            <strong style="color:${anyFuture ? '#fda4af' : '#6ee7b7'};">${anyFuture ? 'BLOCKED & HIDDEN' : 'Open Same-Day'}</strong>
          </div>
          <div class="com-day-box open">
            <div style="color:var(--muted);font-size:0.7rem;">TOMORROW (${esc(tom)})</div>
            <strong style="color:#6ee7b7;">Open &middot; PMS Stays Locked</strong>
          </div>
          <div class="com-day-box open">
            <div style="color:var(--muted);font-size:0.7rem;">DAY +2 (${esc(dayIsoPlus(2))})</div>
            <strong style="color:#6ee7b7;">Open &middot; Future Rules</strong>
          </div>
          <div class="com-day-box open">
            <div style="color:var(--muted);font-size:0.7rem;">DAY +3 (${esc(dayIsoPlus(3))})</div>
            <strong style="color:#6ee7b7;">Open &middot; 60-Night Span</strong>
          </div>
        </div>

        <div style="margin-top:16px;display:flex;justify-content:flex-end;">
          <button type="button" class="com-btn com-btn-gold" id="comSaveFutureBtn" ${canFuture ? '' : 'disabled'}>Save Future Policy Live</button>
        </div>
      </div>

      <div class="com-card">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">EMERGENCY &amp; WEBSITE SWITCHES</div>
            <h2>Maintenance &amp; Operational Controls</h2>
          </div>
          <span class="com-live-pill ${bc.maintenanceMode ? 'danger' : 'ok'}">${bc.maintenanceMode ? 'MAINTENANCE 503 ON' : 'SITE LIVE'}</span>
        </div>

        <div class="com-grid-2" style="margin-bottom:14px;">
          <div class="com-switch-row">
            <div>
              <strong>Website Maintenance Mode (HTTP 503)</strong>
              <div style="font-size:0.78rem;color:var(--muted);">Displays branded upgrade page with reception phone numbers (COM stays online)</div>
            </div>
            <label class="com-toggle">
              <input type="checkbox" id="ctrlMaintenance" ${bc.maintenanceMode ? 'checked' : ''} ${canMaint ? '' : 'disabled'} />
              <span class="com-toggle-slider"></span>
            </label>
          </div>
          <div class="com-switch-row">
            <div>
              <strong>Global Online Bookings Switch</strong>
              <div style="font-size:0.78rem;color:var(--muted);">Pauses POST /api/bookings across the whole website when OFF</div>
            </div>
            <label class="com-toggle">
              <input type="checkbox" id="ctrlOnlineBooking" ${bc.onlineBookingEnabled ? 'checked' : ''} ${canMaint ? '' : 'disabled'} />
              <span class="com-toggle-slider"></span>
            </label>
          </div>
          <div class="com-switch-row">
            <div><strong>Dodoma Online Booking</strong></div>
            <label class="com-toggle"><input type="checkbox" id="ctrlBookDodoma" ${bc.branchBookingEnabled.dodoma ? 'checked' : ''} ${canMaint ? '' : 'disabled'} /><span class="com-toggle-slider"></span></label>
          </div>
          <div class="com-switch-row">
            <div><strong>Mbeya Online Booking</strong></div>
            <label class="com-toggle"><input type="checkbox" id="ctrlBookMbeya" ${bc.branchBookingEnabled.mbeya ? 'checked' : ''} ${canMaint ? '' : 'disabled'} /><span class="com-toggle-slider"></span></label>
          </div>
          <div class="com-switch-row">
            <div><strong>Dar es Salaam Online Booking</strong></div>
            <label class="com-toggle"><input type="checkbox" id="ctrlBookDar" ${bc.branchBookingEnabled.dar ? 'checked' : ''} ${canMaint ? '' : 'disabled'} /><span class="com-toggle-slider"></span></label>
          </div>
          <div class="com-switch-row">
            <div><strong>Guest Portal Google Sign-In</strong></div>
            <label class="com-toggle"><input type="checkbox" id="ctrlPortalEnabled" ${bc.guestPortalEnabled ? 'checked' : ''} ${canMaint ? '' : 'disabled'} /><span class="com-toggle-slider"></span></label>
          </div>
          <div class="com-switch-row">
            <div><strong>Express Pre-Check-In Arrival Updates</strong></div>
            <label class="com-toggle"><input type="checkbox" id="ctrlPreCheckinEnabled" ${bc.expressPreCheckinEnabled ? 'checked' : ''} ${canMaint ? '' : 'disabled'} /><span class="com-toggle-slider"></span></label>
          </div>
          <div class="com-switch-row">
            <div><strong>Automatic Guest Confirmation Emails</strong></div>
            <label class="com-toggle"><input type="checkbox" id="ctrlEmailEnabled" ${bc.emailDispatchEnabled ? 'checked' : ''} ${canMaint ? '' : 'disabled'} /><span class="com-toggle-slider"></span></label>
          </div>
        </div>

        <div class="com-field">
          <label for="ctrlMaintMsg">Maintenance Page Public Notice</label>
          <textarea id="ctrlMaintMsg" rows="2" ${canMaint ? '' : 'disabled'}>${esc(bc.maintenanceMessage)}</textarea>
        </div>

        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="com-btn com-btn-gold" id="comSaveControlsBtn" ${canMaint ? '' : 'disabled'}>Apply Website Controls</button>
        </div>
      </div>
    `;
  }

  function renderTelemetryTab() {
    const ov = state.overview;
    const tech = state.technical;
    const probes = state.probeResults || [];
    const maxMs = Math.max(200, ...probes.map(r => Number(r.ms || 0)));
    const avgMs = probes.length ? Math.round(probes.reduce((s, r) => s + Number(r.ms || 0), 0) / probes.length) : 0;

    return `
      ${renderErrorBanner()}
      <div class="com-card">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">REAL-TIME EDGE LATENCY MONITOR</div>
            <h2>Live Route Performance Prober</h2>
            ${probes.length ? `<div style="font-size:0.78rem;color:var(--muted);margin-top:4px;">Measured ${probes.length} routes in parallel &middot; Average latency <strong style="color:var(--gold-light);">${avgMs} ms</strong></div>` : ''}
          </div>
          <button type="button" class="com-btn com-btn-gold" id="comRunProbeBtn">Probe All Website Routes</button>
        </div>
        ${probes.length ? probes.map(p => {
          const pct = Math.min(100, Math.max(4, Math.round((Number(p.ms || 0) / maxMs) * 100)));
          const ok = p.status >= 200 && p.status < 400;
          return `
            <div class="com-probe-row">
              <div>
                <strong>${esc(p.path)}</strong> <span class="com-live-pill ${ok ? 'ok' : 'danger'}">${p.status || 'ERR'}</span>
                ${p.cacheControl ? `<div style="font-size:0.68rem;color:var(--muted);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(p.cacheControl)}</div>` : ''}
              </div>
              <div class="com-bar-track"><div class="com-bar-fill" style="width:${pct}%"></div></div>
              <div style="text-align:right;font-weight:700;color:var(--gold-light);">${esc(p.ms)} ms</div>
            </div>
          `;
        }).join('') : `<p style="color:var(--muted);font-size:0.86rem;">Click <strong>Probe All Website Routes</strong> to measure live TTFB, HTTP status, Speculation-Rules, and edge cache headers across every public page.</p>`}
      </div>

      ${ov ? `
        <div class="com-card">
          <div class="com-card-head"><h3>Cloudflare Worker Bindings &amp; Integrations</h3></div>
          <div class="com-grid-3">
            ${[
              ['PMS Gateway Bridge', ov.bindings.pmsBridgeConfigured],
              ['COM_ADMIN_KEY Secret', ov.bindings.comKeyConfigured],
              ['Firebase Guest Sign-In', ov.bindings.firebaseGuestAuthConfigured],
              ['Email Providers (' + (ov.bindings.guestEmailProviders?.join(', ') || 'None') + ')', (ov.bindings.guestEmailProviders || []).length > 0],
              ['Cloudflare R2 Media', ov.bindings.r2Bound],
              ['Dedicated Archive KV (1 GB)', ov.bindings.archiveKvBound],
              ['Cloudflare Queues', ov.bindings.queuesBound],
            ].map(([lbl, active]) => `
              <div class="com-switch-row">
                <span style="font-size:0.83rem;">${esc(lbl)}</span>
                <span class="com-live-pill ${active ? 'ok' : ''}">${active ? 'ACTIVE' : 'FALLBACK'}</span>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${tech ? `
        <div class="com-card">
          <div class="com-card-head"><h3>Cloudflare D1 Database Telemetry</h3></div>
          <div class="com-kpi-grid">
            <div class="com-kpi"><div class="com-kpi-lbl">Rooms Indexed</div><div class="com-kpi-val">${tech.tableCounts.rooms}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">Calendar Rows</div><div class="com-kpi-val">${tech.tableCounts.availabilityCalendar}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">Active D1 Bookings</div><div class="com-kpi-val">${tech.tableCounts.bookings}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">History Relay Rows</div><div class="com-kpi-val">${tech.tableCounts.guestHistoryRelay}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">Archive Day Buffer</div><div class="com-kpi-val">${tech.tableCounts.archiveDayBuffer ?? 0}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">Archive KV Used</div><div class="com-kpi-val">${fmtBytes(tech.archiveSummary?.storageBytes || 0)}</div></div>
          </div>
        </div>
      ` : ''}
    `;
  }

  function renderOpsTab() {
    const tech = state.technical;
    const canSync = hasPerm('force_sync');
    const canQueue = hasPerm('manage_queues');
    const canPerm = hasPerm('manage_permissions');

    return `
      ${renderErrorBanner()}
      <div class="com-card">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">EDGE &amp; PMS MAINTENANCE</div>
            <h2>Technical Recovery &amp; Operations</h2>
          </div>
        </div>
        <div class="com-grid-2">
          <div class="com-switch-row">
            <div><strong>Force 3-Branch PMS Sync</strong><div style="font-size:0.78rem;color:var(--muted);">Pulls fresh room &amp; occupancy snapshots for Dodoma, Mbeya &amp; Dar</div></div>
            <button type="button" class="com-btn com-btn-gold" id="comOpsSyncBtn" ${canSync ? '' : 'disabled'}>Run Sync</button>
          </div>
          <div class="com-switch-row">
            <div><strong>Drain Sync Retry Queue</strong><div style="font-size:0.78rem;color:var(--muted);">Processes pending PMS rollback &amp; email retry jobs</div></div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="com-btn" id="comOpsDrainBtn" ${canQueue ? '' : 'disabled'}>Drain</button>
              <button type="button" class="com-btn com-btn-danger" id="comOpsPurgeFailedBtn" ${canQueue ? '' : 'disabled'}>Purge Failed</button>
            </div>
          </div>
          <div class="com-switch-row">
            <div><strong>Prune Expired DB &amp; Relay Rows</strong><div style="font-size:0.78rem;color:var(--muted);">Cleans old calendar days, email locks &amp; &gt;60d relay rows</div></div>
            <button type="button" class="com-btn" id="comOpsPruneBtn" ${canQueue ? '' : 'disabled'}>Prune Now</button>
          </div>
          <div class="com-switch-row">
            <div><strong>Clear Active Rate-Limit Buckets</strong><div style="font-size:0.78rem;color:var(--muted);">Unblocks temporarily rate-limited IPs across bookings &amp; lookups</div></div>
            <button type="button" class="com-btn com-btn-danger" id="comOpsClearRlBtn" ${canPerm ? '' : 'disabled'}>Clear Limits</button>
          </div>
        </div>
      </div>

      <div class="com-card com-healer-card">
        <div class="com-card-head">
          <div>
            <div class="com-kicker" style="color:var(--ok);">100% NON-DAMAGING HEALER CONSOLE</div>
            <h2>Master Website Reset (Partial &amp; Full)</h2>
            <p style="font-size:0.82rem;color:var(--muted);margin-top:4px;">
              Cleanly heals the website back to fresh condition with zero harm to room catalogs, database schema, or Leonard&rsquo;s Owner session, then runs an automated integrity audit.
            </p>
          </div>
          <button type="button" class="com-btn com-btn-gold" id="comOpenMasterResetBtn" ${(state.user?.owner || state.user?.role === 'super_admin') ? '' : 'disabled'}>Master Reset Options...</button>
        </div>
        <div class="com-grid-2">
          <div style="padding:12px;border-radius:12px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.02);">
            <strong style="color:var(--gold-light);">Partial Reset (Live State Clean)</strong>
            <div style="font-size:0.78rem;color:var(--muted);margin-top:4px;">Wipes all live bookings, calendar locks, queues, rate limits, guest accounts, and audit logs while keeping your Archive Vault untouched.</div>
          </div>
          <div style="padding:12px;border-radius:12px;border:1px solid rgba(251,113,133,0.28);background:rgba(251,113,133,0.04);">
            <strong style="color:#fda4af;">Full Reset (Live State + Archive Vault)</strong>
            <div style="font-size:0.78rem;color:var(--muted);margin-top:4px;">Wipes both live state and the entire Archive Vault (staging + KV logs) so ilongostan.com returns to 0 records cleanly.</div>
          </div>
        </div>
      </div>

      <div class="com-card">
        <div class="com-card-head"><h3>Sync Retry Queue (${tech?.retryQueue?.length || 0})</h3></div>
        <div class="com-table-wrap">
          <table class="com-table">
            <thead><tr><th>ID</th><th>Job</th><th>Hotel</th><th>Status</th><th>Attempts</th><th>Last Error</th></tr></thead>
            <tbody>
              ${(tech?.retryQueue || []).map(j => `
                <tr>
                  <td>${esc(String(j.id).slice(0, 12))}</td>
                  <td>${esc(j.job_type)}</td>
                  <td>${esc(j.hotel_id || '-')}</td>
                  <td><span class="com-live-pill ${j.status === 'completed' ? 'ok' : j.status === 'failed' ? 'danger' : 'warn'}">${esc(j.status)}</span></td>
                  <td>${j.attempts}/${j.max_attempts}</td>
                  <td style="color:var(--muted);">${esc(j.last_error || '-')}</td>
                </tr>
              `).join('') || '<tr><td colspan="6" style="color:var(--muted);">Queue is clear &mdash; zero pending or failed jobs.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>

      <div class="com-card">
        <div class="com-card-head"><h3>Email Delivery Audit (${tech?.emailLogs?.length || 0})</h3></div>
        <div class="com-table-wrap">
          <table class="com-table">
            <thead><tr><th>Time</th><th>Recipient</th><th>Subject</th><th>Provider</th><th>Status</th></tr></thead>
            <tbody>
              ${(tech?.emailLogs || []).slice(0, 20).map(e => `
                <tr>
                  <td style="white-space:nowrap;color:var(--muted);">${esc(String(e.created_at || '').replace('T', ' ').slice(0, 19))}</td>
                  <td>${esc(e.recipient)}</td>
                  <td>${esc(e.subject)}</td>
                  <td>${esc(e.provider)}</td>
                  <td><span class="com-live-pill ${e.status === 'sent' ? 'ok' : 'warn'}">${esc(e.status)}</span></td>
                </tr>
              `).join('') || '<tr><td colspan="5" style="color:var(--muted);">No email dispatch events logged yet.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderBookingsTab() {
    const f = state.bookingsFilter;
    const meta = state.bookingsMeta || { activeCount: 0, inHouseCount: 0, liveTotal: 0 };
    return `
      ${renderErrorBanner()}
      <div class="com-card">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">LIVE REAL-TIME D1 RESERVATIONS</div>
            <h2>Active Website Bookings (${state.bookings.length})</h2>
          </div>
          <div style="display:flex;gap:8px;">
            ${(f.branch !== 'all' || f.status !== 'active' || f.q) ? `<button type="button" class="com-btn" id="comBkResetBtn">Reset</button>` : ''}
            <button type="button" class="com-btn com-btn-gold" id="comBkRefreshBtn">Filter / Refresh</button>
          </div>
        </div>

        <div class="com-pill-tabs">
          <button type="button" class="com-chip-btn ${f.status === 'active' ? 'active' : ''}" data-bk-status="active">Active &mdash; Pending Check-In (${meta.activeCount})</button>
          <button type="button" class="com-chip-btn ${f.status === 'in_house' ? 'active' : ''}" data-bk-status="in_house">In-House &mdash; Checked In (${meta.inHouseCount})</button>
          <button type="button" class="com-chip-btn ${f.status === 'live' ? 'active' : ''}" data-bk-status="live">All Live (${meta.liveTotal})</button>
        </div>

        <div class="com-info-banner">
          <span>Only non-checked-in (Active) and ongoing In-House bookings remain in real-time D1. Checked-out stays, cancelled bookings, and expired bookings are wiped from real-time and archived daily.</span>
          <button type="button" class="com-chip-btn" data-jump-tab="archive">Open Archive Vault &rarr;</button>
        </div>

        <div class="com-grid-2" style="margin-bottom:14px;">
          <div class="com-field" style="margin:0;">
            <label for="comBkBranch">Branch</label>
            <select id="comBkBranch">
              <option value="all" ${f.branch === 'all' ? 'selected' : ''}>All 3 Branches</option>
              <option value="dodoma" ${f.branch === 'dodoma' ? 'selected' : ''}>Dodoma</option>
              <option value="mbeya" ${f.branch === 'mbeya' ? 'selected' : ''}>Mbeya</option>
              <option value="dar" ${f.branch === 'dar' ? 'selected' : ''}>Dar es Salaam</option>
            </select>
          </div>
          <div class="com-field" style="margin:0;">
            <label for="comBkSearch">Search Guest / Ref / Room</label>
            <input id="comBkSearch" type="search" value="${esc(f.q)}" placeholder="ILO-DOD..., name, phone, DO-640" />
          </div>
        </div>

        <div class="com-table-wrap">
          <table class="com-table">
            <thead><tr><th>Ref (Tap to Copy)</th><th>Branch &amp; Room</th><th>Guest</th><th>Dates &amp; Expiry</th><th>Status</th><th>Folio</th></tr></thead>
            <tbody>
              ${state.bookings.map(b => {
                const rev = Math.max(1, Number(b.revision || 1) || 1);
                const dep = Math.max(0, Number(b.depositAmountTzs || 0) || 0);
                return `
                <tr>
                  <td>
                    <button type="button" class="com-copy-ref" data-copy-ref="${esc(b.bookingRef)}" title="Copy booking reference">${esc(b.bookingRef)}</button>
                    <div style="font-size:0.72rem;color:var(--muted);">${esc(b.pmsSyncStatus)}${rev > 1 ? ` &middot; <span style="color:var(--gold-light);font-weight:700;">Rev ${rev}</span>` : ''}</div>
                  </td>
                  <td>${esc(b.hotelCity)}<div style="font-size:0.75rem;color:var(--muted);">${esc(b.roomName)} &middot; ${esc(b.roomTypeName)}</div></td>
                  <td>${esc(b.guestName)}<div style="font-size:0.75rem;color:var(--muted);">${esc(b.guestPhone)}</div></td>
                  <td style="white-space:nowrap;">${esc(b.checkInDate)} &rarr; ${esc(b.checkOutDate)}<div style="font-size:0.72rem;color:var(--muted);">${b.nights} night(s) &middot; Expires ${esc(b.checkOutTime || '10:00')} EAT</div></td>
                  <td><span class="com-live-pill ok">${esc(b.lifecycle?.label || b.status)}</span></td>
                  <td style="font-weight:700;white-space:nowrap;">${fmtTzs(b.totalTzs)}${dep > 0 ? `<div style="font-size:0.71rem;color:#6ee7b7;font-weight:500;">Dep: ${fmtTzs(dep)}</div>` : ''}</td>
                </tr>
              `;
              }).join('') || '<tr><td colspan="6" style="color:var(--muted);">No live bookings match this view.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function formatCancelSourceLabel(src) {
    const s = String(src || '').trim().toLowerCase();
    if (s === 'hotel_cancel' || s === 'hotel_delete') return 'Cancelled by front desk / management';
    if (s === 'guest_via_reception') return 'Cancelled via front desk (guest request)';
    if (s === 'guest_online') return 'Cancelled online by guest';
    return s || 'Cancelled';
  }

  function renderArchiveGroupTable(title, pillClass, rows, logDate, canManage) {
    return `
      <div class="com-group-section">
        <div class="com-group-title">
          <span>${esc(title)} (${rows.length})</span>
          <span class="com-live-pill ${pillClass}">${rows.length} RECORDS</span>
        </div>
        <div class="com-table-wrap">
          <table class="com-table">
            <thead><tr><th>Ref</th><th>Branch &amp; Room</th><th>Guest</th><th>Stay Dates</th><th>Details &amp; Folio</th><th>Action</th></tr></thead>
            <tbody>
              ${rows.map(r => {
                const folioTxt = r.folioSummary
                  ? `${fmtTzs(r.folioSummary.totalPaid)} paid${r.folioSummary.kitchenChargesTotal ? ` (incl. Kitchen ${fmtTzs(r.folioSummary.kitchenChargesTotal)})` : ''}${r.folioSummary.invoiceNumber ? ` · ${esc(r.folioSummary.invoiceNumber)}` : ''}`
                  : fmtTzs(r.totalTzs);
                const detailLine = r.recordType === 'cancelled'
                  ? `${esc(formatCancelSourceLabel(r.cancelSource))}${r.cancelNote ? ` — ${esc(r.cancelNote)}` : ''}`
                  : r.recordType === 'expired'
                    ? `Expired at check-out (${esc(r.checkOutDate)})`
                    : folioTxt;
                const rev = Math.max(1, Number(r.revision || 1) || 1);
                const amendCount = Array.isArray(r.amendmentHistory) ? r.amendmentHistory.length : (rev > 1 ? rev - 1 : 0);
                return `
                  <tr>
                    <td>
                      <button type="button" class="com-copy-ref" data-copy-ref="${esc(r.bookingRef)}">${esc(r.bookingRef)}</button>
                      ${rev > 1 ? `<div style="font-size:0.71rem;color:var(--gold-light);font-weight:700;">Rev ${rev} (${amendCount} edit${amendCount === 1 ? '' : 's'})</div>` : ''}
                    </td>
                    <td>${esc(r.hotelSlug?.toUpperCase() || r.hotelCity)}<div style="font-size:0.74rem;color:var(--muted);">${esc(r.roomName)} &middot; ${esc(r.roomTypeName)}</div></td>
                    <td>${esc(r.guestName)}<div style="font-size:0.74rem;color:var(--muted);">${esc(r.guestPhone || r.guestEmail || '-')}</div></td>
                    <td style="white-space:nowrap;">${esc(r.checkInDate)} &rarr; ${esc(r.checkOutDate)}</td>
                    <td style="font-size:0.78rem;color:var(--muted);">${detailLine}</td>
                    <td>
                      <button type="button" class="com-chip-btn danger" data-arch-del-rec="${esc(logDate)}|${esc(r.bookingRef)}" ${canManage ? '' : 'disabled'}>Delete</button>
                    </td>
                  </tr>
                `;
              }).join('') || `<tr><td colspan="6" style="color:var(--muted);">No ${esc(title.toLowerCase())} recorded on this day.</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderArchiveTab() {
    const ov = state.archive.overview;
    const stg = state.archive.staging || ov?.staging;
    const sf = state.archive.searchFilter;
    const canManage = hasPerm('manage_archive');
    const canView = hasPerm('view_archive');
    if (!canView) {
      return `${renderErrorBanner()}<div class="com-card"><p style="color:var(--muted);">Permission <code>view_archive</code> is required.</p></div>`;
    }
    if (!ov) {
      return `${renderErrorBanner()}<div class="com-card"><p style="color:var(--muted);">Loading Dedicated Archive Vault (Cloudflare KV)...</p></div>`;
    }
    const usagePct = Number(ov.usagePercent || 0);
    const barClass = ov.warningLevel === 'critical' ? 'critical' : ov.warningLevel === 'warning' ? 'warn' : '';
    const days = ov.days || [];
    const selLog = state.archive.selectedDayLog;

    return `
      ${renderErrorBanner()}
      <div class="com-card com-future-hero">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">DEDICATED CLOUD ARCHIVE VAULT &middot; ISOLATED FROM LIVE D1 QUOTAS</div>
            <h2>Daily Cloud Archive (${ov.totalSealedDays} Days &middot; ${ov.totalArchivedRecords} Records)</h2>
            <p style="font-size:0.83rem;color:var(--muted);margin-top:4px;">
              Storage: <strong style="color:var(--gold-light);">${fmtBytes(ov.storageBytes)} / ${fmtBytes(ov.capacityBytes)}</strong> (${usagePct.toFixed(4)}%) &middot;
              Runway: <strong style="color:var(--ok);">${ov.estimatedYearsRemaining != null ? `~${ov.estimatedYearsRemaining} years` : '100+ years (fresh)'}</strong> &middot;
              Completed Revenue: <strong style="color:var(--text);">${fmtTzs(ov.totalRevenueTzs)}</strong>
            </p>
          </div>
          <span class="com-live-pill ${ov.kvBound ? 'ok' : 'danger'}">${ov.kvBound ? 'KV ISOLATED · 1 GB' : 'KV UNBOUND'}</span>
        </div>

        <div class="com-archive-meter">
          <div class="com-archive-fill ${barClass}" style="width:${Math.min(100, Math.max(0.5, usagePct))}%"></div>
        </div>
        ${ov.warningLevel !== 'none' && ov.warningLevel !== 'healthy' ? `
          <div class="com-alert error" style="margin-top:10px;">
            <strong>Storage Notice (${usagePct.toFixed(1)}%):</strong> Export a verified Local PC or Encrypted GitHub Vault bundle below and wipe older cloud logs to reset back to 0%.
          </div>
        ` : ''}

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;">
          <button type="button" class="com-btn com-btn-gold" id="archSealNowBtn" ${canManage ? '' : 'disabled'}>Seal Today Now (Manual)</button>
          <button type="button" class="com-btn" id="archExportPlainBtn">Export to Local Vault (.json)</button>
          <button type="button" class="com-btn" id="archExportEncBtn">Export Encrypted GitHub Vault (.ilovault)</button>
          <button type="button" class="com-btn com-btn-danger" id="archWipeToggleBtn" ${canManage ? '' : 'disabled'}>Wipe Cloud Archive &rarr; 0%</button>
          ${(state.user?.owner || state.user?.role === 'super_admin') ? '<button type="button" class="com-btn com-btn-danger" id="archOpenMasterResetBtn">Master Reset (Live + Vault)...</button>' : ''}
        </div>

        ${state.archive.wipeConfirmOpen ? `
          <div class="com-wipe-box">
            <div style="font-weight:700;color:#fecdd3;margin-bottom:6px;">Reset Cloud Archive to 0% (Safe Export-Verified Wipe)</div>
            <p style="font-size:0.8rem;color:var(--muted);margin-bottom:10px;">
              1. Click <strong>Export &amp; Lock Digest</strong> to save a full backup to your PC/device.<br>
              2. Type <code>WIPE ARCHIVE</code> below and confirm to erase cloud KV daily logs after SHA-256 verification.
            </p>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
              <button type="button" class="com-btn" id="archWipeExportFirstBtn">1. Export &amp; Lock Digest</button>
              <span style="font-size:0.75rem;color:var(--gold-light);">${state.archive.lastExportDigest ? `Digest Locked: ${esc(state.archive.lastExportDigest.slice(0, 16))}...` : 'No export digest locked yet'}</span>
            </div>
            <div class="com-grid-2" style="align-items:end;">
              <div class="com-field" style="margin:0;">
                <label for="archWipeConfirmInput">Type WIPE ARCHIVE</label>
                <input id="archWipeConfirmInput" type="text" placeholder="WIPE ARCHIVE" />
              </div>
              <div style="display:flex;gap:8px;">
                <button type="button" class="com-btn com-btn-danger" id="archWipeConfirmBtn">2. Confirm Wipe to 0%</button>
                <button type="button" class="com-btn" id="archWipeCancelBtn">Cancel</button>
              </div>
            </div>
          </div>
        ` : ''}
      </div>

      ${stg ? `
        <div class="com-card">
          <div class="com-card-head">
            <div>
              <div class="com-kicker">TODAY&rsquo;S LIVE COLLECTOR &middot; EAT ${esc(stg.todayEat)}</div>
              <h3>Pending Automatic Daily Seal (${stg.pendingTodayCount} Staged Today${stg.unsealedPastCount ? ` · ${stg.unsealedPastCount} Past Pending` : ''})</h3>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <span class="com-live-pill future-on">AUTO-SEALS 23:59 EAT ON SPOT</span>
              <button type="button" class="com-chip-btn" id="archToggleStgBtn">${state.archive.showStagingRecords ? 'Hide Rows' : 'View Collected Rows'}</button>
            </div>
          </div>
          <div class="com-kpi-grid">
            <div class="com-kpi"><div class="com-kpi-lbl">Full Stays Today</div><div class="com-kpi-val">${stg.counts?.completed || 0}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">Cancelled Today</div><div class="com-kpi-val">${stg.counts?.cancelled || 0}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">Expired Today</div><div class="com-kpi-val">${stg.counts?.expired || 0}</div></div>
            <div class="com-kpi"><div class="com-kpi-lbl">Branches (D/M/R)</div><div class="com-kpi-val" style="font-size:1.15rem;">${stg.byBranch?.dodoma || 0} / ${stg.byBranch?.mbeya || 0} / ${stg.byBranch?.dar || 0}</div></div>
          </div>
          ${state.archive.showStagingRecords && Array.isArray(stg.records) ? `
            <div class="com-table-wrap" style="margin-top:14px;">
              <table class="com-table">
                <thead><tr><th>Type</th><th>Ref</th><th>Branch &amp; Room</th><th>Guest</th><th>Dates</th><th>Wiped From Live</th></tr></thead>
                <tbody>
                  ${stg.records.map(r => `
                    <tr>
                      <td><span class="com-live-pill ${r.recordType === 'completed' ? 'ok' : r.recordType === 'cancelled' ? 'danger' : 'warn'}">${esc(r.recordType)}</span></td>
                      <td><button type="button" class="com-copy-ref" data-copy-ref="${esc(r.bookingRef)}">${esc(r.bookingRef)}</button></td>
                      <td>${esc(r.hotelSlug?.toUpperCase())} &middot; ${esc(r.roomName)}</td>
                      <td>${esc(r.guestName)}</td>
                      <td>${esc(r.checkInDate)} &rarr; ${esc(r.checkOutDate)}</td>
                      <td style="font-size:0.74rem;color:var(--muted);">${esc(String(r.archivedFromRealtimeAt || '').slice(11, 19))} UTC</td>
                    </tr>
                  `).join('') || '<tr><td colspan="6" style="color:var(--muted);">No terminal bookings collected yet today.</td></tr>'}
                </tbody>
              </table>
            </div>
          ` : ''}
        </div>
      ` : ''}

      <div class="com-card">
        <div class="com-card-head">
          <div>
            <div class="com-kicker">SEARCH ACROSS ARCHIVED DAYS</div>
            <h3>Query Archive Vault</h3>
          </div>
          <button type="button" class="com-btn com-btn-gold" id="archSearchBtn">Search Archive</button>
        </div>
        <div class="com-grid-3" style="margin-bottom:10px;">
          <div class="com-field" style="margin:0;"><label for="archSearchFrom">From Date</label><input id="archSearchFrom" type="date" value="${esc(sf.from)}" /></div>
          <div class="com-field" style="margin:0;"><label for="archSearchTo">To Date</label><input id="archSearchTo" type="date" value="${esc(sf.to)}" /></div>
          <div class="com-field" style="margin:0;">
            <label for="archSearchType">Record Type</label>
            <select id="archSearchType">
              <option value="all" ${sf.type === 'all' ? 'selected' : ''}>All Types</option>
              <option value="completed" ${sf.type === 'completed' ? 'selected' : ''}>Full Stays</option>
              <option value="cancelled" ${sf.type === 'cancelled' ? 'selected' : ''}>Cancelled</option>
              <option value="expired" ${sf.type === 'expired' ? 'selected' : ''}>Expired</option>
            </select>
          </div>
        </div>
        <div class="com-grid-2">
          <div class="com-field" style="margin:0;">
            <label for="archSearchBranch">Branch</label>
            <select id="archSearchBranch">
              <option value="all" ${sf.branch === 'all' ? 'selected' : ''}>All 3 Branches</option>
              <option value="dodoma" ${sf.branch === 'dodoma' ? 'selected' : ''}>Dodoma</option>
              <option value="mbeya" ${sf.branch === 'mbeya' ? 'selected' : ''}>Mbeya</option>
              <option value="dar" ${sf.branch === 'dar' ? 'selected' : ''}>Dar es Salaam</option>
            </select>
          </div>
          <div class="com-field" style="margin:0;"><label for="archSearchQ">Guest / Ref / Phone / Room</label><input id="archSearchQ" type="search" value="${esc(sf.q)}" placeholder="ILO-DOD..., Amina, 0744..." /></div>
        </div>
        ${state.archive.searchResults ? `
          <div class="com-table-wrap" style="margin-top:14px;">
            <table class="com-table">
              <thead><tr><th>Log Day</th><th>Type</th><th>Ref</th><th>Branch &amp; Room</th><th>Guest</th><th>Amount</th><th>Open</th></tr></thead>
              <tbody>
                ${(state.archive.searchResults.results || []).map(r => `
                  <tr>
                    <td>${esc(r.logDate)} <span style="font-size:0.68rem;color:var(--muted);">(${r.source === 'today_staging' ? 'Today' : 'Sealed'})</span></td>
                    <td><span class="com-live-pill ${r.recordType === 'completed' ? 'ok' : r.recordType === 'cancelled' ? 'danger' : 'warn'}">${esc(r.recordType)}</span></td>
                    <td><button type="button" class="com-copy-ref" data-copy-ref="${esc(r.bookingRef)}">${esc(r.bookingRef)}</button></td>
                    <td>${esc(r.hotelSlug?.toUpperCase())} &middot; ${esc(r.roomName)}</td>
                    <td>${esc(r.guestName)}</td>
                    <td>${fmtTzs(r.folioSummary?.totalPaid ?? r.totalTzs)}</td>
                    <td>${r.source === 'sealed_kv' ? `<button type="button" class="com-chip-btn" data-arch-open-day="${esc(r.logDate)}">Inspect Day</button>` : '-'}</td>
                  </tr>
                `).join('') || '<tr><td colspan="7" style="color:var(--muted);">No matching records across archive.</td></tr>'}
              </tbody>
            </table>
          </div>
        ` : ''}
      </div>

      ${selLog ? `
        <div class="com-card com-day-inspector">
          <div class="com-card-head">
            <div>
              <div class="com-kicker">PERMANENT DAILY ARCHIVE LOG</div>
              <h2>Day Log: ${esc(selLog.logDate)}</h2>
              <p style="font-size:0.78rem;color:var(--muted);margin-top:3px;">Sealed: ${esc(selLog.sealedAtEat || selLog.sealedAt)} &middot; Trigger: ${esc(selLog.sealTrigger)} &middot; SHA-256: <code>${esc(String(selLog.integrity?.sha256 || '').slice(0, 16))}...</code></p>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="com-btn" id="archExportDayBtn">Export Day JSON</button>
              <button type="button" class="com-btn com-btn-danger" data-arch-del-day="${esc(selLog.logDate)}" ${canManage ? '' : 'disabled'}>Delete Entire Day</button>
              <button type="button" class="com-btn" id="archCloseDayBtn">Close</button>
            </div>
          </div>
          ${renderArchiveGroupTable('Full Stays (Checked In & Out)', 'ok', selLog.groups?.completed || [], selLog.logDate, canManage)}
          ${renderArchiveGroupTable('Cancelled Bookings', 'danger', selLog.groups?.cancelled || [], selLog.logDate, canManage)}
          ${renderArchiveGroupTable('Expired Bookings', 'warn', selLog.groups?.expired || [], selLog.logDate, canManage)}
          <div class="com-group-section">
            <div class="com-group-title"><span>Daily System &amp; Operations Log</span><span class="com-live-pill">${selLog.summary?.systemEventsCount || 0} EVENTS</span></div>
            <p style="font-size:0.8rem;color:var(--muted);">
              Admin Audits: <strong>${selLog.systemEvents?.adminAudits?.length || 0}</strong> &middot;
              Emails Dispatched: <strong>${selLog.systemEvents?.emailSummary?.total || 0}</strong> &middot;
              Retry Jobs: <strong>${selLog.systemEvents?.retrySummary?.total || 0}</strong>
            </p>
          </div>
        </div>
      ` : ''}

      <div class="com-card">
        <div class="com-card-head"><h3>Sealed Daily Logs (${days.length})</h3></div>
        <div class="com-table-wrap">
          <table class="com-table">
            <thead><tr><th>Day (EAT)</th><th>Full Stays</th><th>Cancelled</th><th>Expired</th><th>System</th><th>Revenue</th><th>Size</th><th>Actions</th></tr></thead>
            <tbody>
              ${days.map(d => `
                <tr>
                  <td><strong>${esc(d.logDate)}</strong><div style="font-size:0.71rem;color:var(--muted);">${esc(d.sealedAtEat || '')}</div></td>
                  <td><span class="com-live-pill ok">${d.completedCount}</span></td>
                  <td><span class="com-live-pill danger">${d.cancelledCount}</span></td>
                  <td><span class="com-live-pill warn">${d.expiredCount}</span></td>
                  <td>${d.systemEventsCount}</td>
                  <td style="font-weight:700;white-space:nowrap;">${fmtTzs(d.completedRevenueTzs)}</td>
                  <td style="white-space:nowrap;">${fmtBytes(d.storedBytes)}</td>
                  <td style="white-space:nowrap;">
                    <button type="button" class="com-chip-btn" data-arch-open-day="${esc(d.logDate)}">Inspect</button>
                    <button type="button" class="com-chip-btn danger" data-arch-del-day="${esc(d.logDate)}" ${canManage ? '' : 'disabled'}>Delete Day</button>
                  </td>
                </tr>
              `).join('') || '<tr><td colspan="8" style="color:var(--muted);">No sealed daily logs yet. Today&rsquo;s ended bookings collect above and seal automatically at 23:59 EAT.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderPermissionsTab() {
    const pData = state.permissionsData;
    const sp = pData?.securityPolicy || { bookingRateLimitPerMin: 15, lookupRateLimitPerMin: 25, adminLoginRateLimitPerMin: 12 };
    const canPerm = hasPerm('manage_permissions');
    const allPerms = pData?.allPermissions || [
      'manage_future_mode', 'manage_maintenance', 'manage_permissions', 'force_sync', 'manage_queues', 'view_telemetry', 'view_bookings', 'view_archive', 'manage_archive',
    ];
    const ed = state.editingUser;

    return `
      ${renderErrorBanner()}
      <div class="com-card com-future-hero">
        <div class="com-card-head">
          <div style="display:flex;align-items:center;gap:14px;">
            <div class="com-owner-avatar" style="width:52px;height:52px;font-size:1.35rem;border-radius:14px;">L</div>
            <div>
              <div class="com-kicker">PRIMARY OWNER ACCOUNT · ALL MODES &amp; SECTIONS</div>
              <h2>Leonard (@leonard)</h2>
              <p style="font-size:0.83rem;color:var(--muted);margin-top:3px;">Role: <strong style="color:var(--gold-light);">Owner (super_admin)</strong> &middot; Token v${pData?.tokenVersion || 1} &middot; Full ${allPerms.length}/${allPerms.length} Permission Scopes Enabled</p>
            </div>
          </div>
          <button type="button" class="com-btn com-btn-danger" id="comRevokeAllBtn" ${canPerm ? '' : 'disabled'}>Revoke All Active Sessions</button>
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px;">
          ${allPerms.map(scope => `<span class="com-scope-tag">&#10003; ${esc(scope)}</span>`).join('')}
        </div>

        <details class="com-endpoint-drawer" style="margin-top:8px;">
          <summary>
            <span>Advanced: Optional Team Operator Passcodes (${(pData?.users || []).length} configured)</span>
            <span class="com-drawer-caret">&#9662;</span>
          </summary>
          <div class="com-endpoint-body" style="padding-top:12px;">
            <form id="comUserForm" style="margin-bottom:16px;padding:14px;border-radius:14px;background:rgba(255,255,255,0.03);border:1px solid var(--border-soft);">
              <h3 style="margin-bottom:12px;font-size:1rem;">${ed ? `Edit Operator: ${esc(ed.username)}` : 'Add / Update Optional Operator'}</h3>
              <div class="com-grid-3">
                <div class="com-field"><label for="permUsername">Username</label><input id="permUsername" type="text" value="${esc(ed?.username || '')}" ${ed ? 'readonly' : ''} placeholder="e.g. frontdesk" required /></div>
                <div class="com-field"><label for="permDisplay">Display Name</label><input id="permDisplay" type="text" value="${esc(ed?.displayName || '')}" placeholder="e.g. Dodoma Front Desk" required /></div>
                <div class="com-field">
                  <label for="permRole">Role Preset</label>
                  <select id="permRole">
                    ${['operations', 'technical', 'viewer', 'super_admin'].map(r => `<option value="${r}" ${(ed?.role || 'operations') === r ? 'selected' : ''}>${r}</option>`).join('')}
                  </select>
                </div>
              </div>
              <div class="com-perm-grid">
                ${allPerms.map(perm => {
                  const checked = ed ? ed.permissions?.includes(perm) : ['manage_future_mode', 'view_telemetry', 'view_bookings'].includes(perm);
                  return `<label class="com-perm-check"><input type="checkbox" name="permItem" value="${esc(perm)}" ${checked ? 'checked' : ''} /><span>${esc(perm)}</span></label>`;
                }).join('')}
              </div>
              <div class="com-grid-2">
                <div class="com-field"><label for="permPasscode">Passcode ${ed ? '(leave blank to keep)' : '(min 4 chars)'}</label><input id="permPasscode" type="password" placeholder="Operator passcode" /></div>
                <div class="com-field" style="display:flex;align-items:flex-end;gap:10px;">
                  <button type="submit" class="com-btn com-btn-gold" ${canPerm ? '' : 'disabled'}>Save Operator</button>
                  ${ed ? `<button type="button" class="com-btn" id="permCancelEdit">Cancel</button>` : ''}
                </div>
              </div>
            </form>

            <div class="com-table-wrap">
              <table class="com-table">
                <thead><tr><th>Username</th><th>Role</th><th>Permissions</th><th>Last Login</th><th>Actions</th></tr></thead>
                <tbody>
                  ${(pData?.users || []).map(u => `
                    <tr>
                      <td><strong>${esc(u.username)}</strong><div style="font-size:0.74rem;color:var(--muted);">${esc(u.displayName)}</div></td>
                      <td><span class="com-live-pill">${esc(u.role)}</span></td>
                      <td style="font-size:0.75rem;color:var(--muted);">${(u.permissions || []).map(esc).join(', ')}</td>
                      <td style="font-size:0.75rem;color:var(--muted);">${u.lastLoginAt ? esc(u.lastLoginAt.slice(0, 16).replace('T', ' ')) : 'Never'}</td>
                      <td style="white-space:nowrap;">
                        <button type="button" class="com-chip-btn" data-edit-user="${esc(u.username)}" ${canPerm ? '' : 'disabled'}>Edit</button>
                        <button type="button" class="com-chip-btn danger" data-del-user="${esc(u.username)}" ${canPerm ? '' : 'disabled'}>Remove</button>
                      </td>
                    </tr>
                  `).join('') || '<tr><td colspan="5" style="color:var(--muted);">Single-account mode active: only Leonard\'s Owner account is configured.</td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
        </details>
      </div>

      <div class="com-card">
        <div class="com-card-head"><h3>Dynamic Rate Limit &amp; Security Thresholds</h3></div>
        <div class="com-grid-3">
          <div class="com-field"><label for="secBookLimit">Booking Attempts / Min / IP</label><input id="secBookLimit" type="number" min="3" max="200" value="${sp.bookingRateLimitPerMin}" ${canPerm ? '' : 'disabled'} /></div>
          <div class="com-field"><label for="secLookupLimit">Lookup Requests / Min / IP</label><input id="secLookupLimit" type="number" min="5" max="300" value="${sp.lookupRateLimitPerMin}" ${canPerm ? '' : 'disabled'} /></div>
          <div class="com-field"><label for="secAdminLimit">COM Login Attempts / Min / IP</label><input id="secAdminLimit" type="number" min="3" max="100" value="${sp.adminLoginRateLimitPerMin}" ${canPerm ? '' : 'disabled'} /></div>
        </div>
        <div style="display:flex;justify-content:flex-end;">
          <button type="button" class="com-btn com-btn-gold" id="comSaveSecBtn" ${canPerm ? '' : 'disabled'}>Save Security Policy</button>
        </div>
      </div>

      ${renderAuditTrailSection({
        context: 'permissions',
        logs: state.auditLogs || [],
        totalCount: state.auditLogs.length,
        show: Boolean(state.uiPrefs?.showPermissionsAudit),
        canPerm,
      })}
    `;
  }

  function withPromiseTimeout(promise, ms, timeoutMessage) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage || 'Request timed out. Please try again.')), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  function forceCloseAllModals() {
    modalOpSeq++;
    state.resetModal = {
      open: false,
      mode: 'partial',
      loadingPreview: false,
      executing: false,
      preview: null,
      previewError: '',
      confirmText: '',
      result: null,
    };
    state.confirmModal = {
      open: false,
      kicker: '',
      title: '',
      message: '',
      detail: '',
      confirmLabel: 'Confirm',
      danger: false,
      executing: false,
      error: '',
      onConfirm: null,
    };
    renderComModal();
  }

  function closeConfirmModal(force = false) {
    if (state.confirmModal.executing && !force) return;
    modalOpSeq++;
    state.confirmModal = {
      open: false,
      kicker: '',
      title: '',
      message: '',
      detail: '',
      confirmLabel: 'Confirm',
      danger: false,
      executing: false,
      error: '',
      onConfirm: null,
    };
    renderComModal();
  }

  function openConfirmModal({
    kicker = 'CONFIRM ACTION',
    title = 'Confirm Operation',
    message = '',
    detail = '',
    confirmLabel = 'Confirm',
    danger = false,
    onConfirm = null,
  } = {}) {
    state.resetModal.open = false;
    state.resetModal.executing = false;
    state.confirmModal = {
      open: true,
      kicker,
      title,
      message,
      detail,
      confirmLabel,
      danger: Boolean(danger),
      executing: false,
      error: '',
      onConfirm: typeof onConfirm === 'function' ? onConfirm : null,
    };
    renderComModal();
  }

  async function executeConfirmModal() {
    const cm = state.confirmModal;
    if (!cm.open || cm.executing || typeof cm.onConfirm !== 'function') return;
    const seq = ++modalOpSeq;
    cm.executing = true;
    cm.error = '';
    renderComModal();
    try {
      await withPromiseTimeout(
        Promise.resolve(cm.onConfirm()),
        30000,
        'Operation timed out. Please check connectivity and try again.'
      );
      if (modalOpSeq !== seq) return;
      closeConfirmModal(true);
    } catch (err) {
      if (modalOpSeq !== seq) return;
      cm.executing = false;
      cm.error = err?.message || 'Action could not be completed.';
      renderComModal();
      showToast(cm.error);
    }
  }

  function closeMasterResetModal(force = false) {
    if (state.resetModal.executing && !force) return;
    modalOpSeq++;
    state.resetModal.open = false;
    state.resetModal.executing = false;
    state.resetModal.loadingPreview = false;
    state.resetModal.confirmText = '';
    renderComModal();
  }

  async function openMasterResetModal(defaultMode = 'partial') {
    if (!(state.user?.owner || state.user?.role === 'super_admin')) {
      showToast('Only Leonard (Owner) may open Master Reset.');
      return;
    }
    const seq = ++modalOpSeq;
    state.confirmModal.open = false;
    state.confirmModal.executing = false;
    state.resetModal = {
      open: true,
      mode: defaultMode === 'full' ? 'full' : 'partial',
      loadingPreview: true,
      executing: false,
      preview: null,
      previewError: '',
      confirmText: '',
      result: null,
    };
    renderComModal();
    try {
      const res = await withPromiseTimeout(
        apiCall('/api/admin/ops/master-reset/preview'),
        25000,
        'Preview timed out. You can close or retry Master Reset.'
      );
      if (modalOpSeq === seq && state.resetModal.open) {
        state.resetModal.preview = res?.snapshot || null;
        state.resetModal.loadingPreview = false;
        renderComModal();
      }
    } catch (err) {
      if (modalOpSeq === seq && state.resetModal.open) {
        state.resetModal.loadingPreview = false;
        state.resetModal.previewError = err?.message || 'Unable to load preview snapshot.';
        renderComModal();
      }
    }
  }

  async function executeMasterReset() {
    const rm = state.resetModal;
    if (rm.executing) return;
    const requiredPhrase = rm.mode === 'full' ? 'MASTER RESET ALL' : 'RESET LIVE STATE';
    if (String(rm.confirmText || '').trim() !== requiredPhrase) {
      showToast(`Type "${requiredPhrase}" exactly to proceed.`);
      return;
    }
    const seq = ++modalOpSeq;
    rm.executing = true;
    renderComModal();
    try {
      const res = await withPromiseTimeout(
        apiCall('/api/admin/ops/master-reset', {
          method: 'POST',
          body: { mode: rm.mode, confirm: rm.confirmText.trim() },
        }),
        45000,
        'Master Reset timed out before server confirmation. Refresh telemetry before retrying.'
      );
      if (modalOpSeq !== seq) return;
      rm.executing = false;
      rm.result = res;
      state.bookings = [];
      state.bookingsMeta = { activeCount: 0, inHouseCount: 0, liveTotal: 0 };
      state.auditLogs = [];
      if (rm.mode === 'full') {
        state.archive.selectedDayDate = '';
        state.archive.selectedDayLog = null;
        state.archive.searchResults = null;
        state.archive.lastExportDigest = '';
      }
      resetSeenWatermarks();
      renderComModal();
      await refreshAllData({ silent: true });
      showToast(`${rm.mode === 'full' ? 'Full' : 'Partial'} Healer Master Reset completed cleanly.`);
    } catch (err) {
      if (modalOpSeq !== seq) return;
      rm.executing = false;
      showToast(err?.message || 'Master Reset could not complete.');
      renderComModal();
    }
  }

  function renderComModal() {
    const root = document.getElementById('comModalRoot');
    if (!root) return;
    const cm = state.confirmModal;
    const rm = state.resetModal;
    const anyOpen = Boolean(cm.open || rm.open);
    document.body?.classList?.toggle('com-modal-open', anyOpen);

    if (!anyOpen) {
      root.classList.add('hidden');
      root.setAttribute('aria-hidden', 'true');
      root.innerHTML = '';
      return;
    }

    root.classList.remove('hidden');
    root.setAttribute('aria-hidden', 'false');
    root.scrollTop = 0;

    if (cm.open) {
      root.innerHTML = `
        <div class="com-modal com-modal-sm" role="dialog" aria-modal="true" aria-labelledby="comConfirmTitle">
          <div class="com-modal-head">
            <div>
              <div class="com-kicker" style="color:${cm.danger ? '#fda4af' : 'var(--gold)'};">${esc(cm.kicker)}</div>
              <h2 id="comConfirmTitle">${esc(cm.title)}</h2>
            </div>
            <button type="button" class="com-btn" id="cmCloseBtn" ${cm.executing ? 'disabled' : ''}>Close &times;</button>
          </div>
          <div class="com-modal-body">
            <p style="margin:0;font-size:0.9rem;line-height:1.55;color:var(--text);">${esc(cm.message)}</p>
            ${cm.detail ? `<div style="padding:11px 13px;border-radius:12px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.03);font-size:0.8rem;color:var(--muted);line-height:1.5;">${esc(cm.detail)}</div>` : ''}
            ${cm.error ? `<div class="com-alert error" role="alert">${esc(cm.error)}</div>` : ''}
          </div>
          <div class="com-modal-foot">
            <button type="button" class="com-btn" id="cmCancelBtn" ${cm.executing ? 'disabled' : ''}>Cancel</button>
            <button type="button" class="com-btn ${cm.danger ? 'com-btn-danger' : 'com-btn-gold'}" id="cmConfirmBtn" ${cm.executing ? 'disabled' : ''}>
              ${cm.executing ? 'Working...' : esc(cm.confirmLabel)}
            </button>
          </div>
        </div>
      `;
      document.getElementById('cmCloseBtn')?.addEventListener('click', () => closeConfirmModal());
      document.getElementById('cmCancelBtn')?.addEventListener('click', () => closeConfirmModal());
      document.getElementById('cmConfirmBtn')?.addEventListener('click', executeConfirmModal);
      return;
    }

    renderMasterResetModalContent(root);
  }

  function renderMasterResetModal() {
    renderComModal();
  }

  function renderMasterResetModalContent(root) {
    const rm = state.resetModal;
    if (rm.result) {
      const res = rm.result;
      root.innerHTML = `
        <div class="com-modal" role="dialog" aria-modal="true" aria-labelledby="mrModalTitle">
          <div class="com-modal-head">
            <div>
              <div class="com-kicker" style="color:var(--ok);">HEALER VERIFICATION RECEIPT</div>
              <h2 id="mrModalTitle">${res.mode === 'full' ? 'Full Master Reset Completed' : 'Partial Master Reset Completed'}</h2>
            </div>
            <button type="button" class="com-btn" id="mrCloseBtn">Close</button>
          </div>
          <div class="com-modal-body">
            <div class="com-healer-report">
              <div><strong>Integrity Status:</strong> ${res.integrityOk ? 'VERIFIED CLEAN (0 Foreign-Key Violations)' : `Warning (${res.foreignKeyViolations} FK checks)`}</div>
              <div><strong>Live Records:</strong> ${res.before?.live?.totalLiveRows ?? 0} &rarr; ${res.after?.live?.totalLiveRows ?? 0} (bookings, calendar locks, queues, accounts, rate limits, audit logs wiped)</div>
              <div><strong>Archive Vault:</strong> ${res.before?.kv?.totalSealedDays ?? 0} sealed days / ${res.before?.staging?.pendingRows ?? 0} staged &rarr; ${res.after?.kv?.totalSealedDays ?? 0} sealed days / ${res.after?.staging?.pendingRows ?? 0} staged (${res.mode === 'full' ? fmtBytes(res.after?.kv?.storageBytes || 0) : 'Preserved'})</div>
              <div><strong>Protected Catalog:</strong> ${res.after?.catalog?.hotels ?? 0} branches &middot; ${res.after?.catalog?.rooms ?? 0} active rooms (OOO: ${res.after?.catalog?.oooRooms ?? 0})</div>
              <div><strong>Owner Auth &amp; TokenVersion:</strong> Preserved (v${res.tokenVersionPreserved || 1})</div>
            </div>
          </div>
          <div class="com-modal-foot">
            <button type="button" class="com-btn com-btn-gold" id="mrDoneBtn">Done &amp; Return to Dashboard</button>
          </div>
        </div>
      `;
      document.getElementById('mrCloseBtn')?.addEventListener('click', () => closeMasterResetModal(true));
      document.getElementById('mrDoneBtn')?.addEventListener('click', () => closeMasterResetModal(true));
      return;
    }

    const snap = rm.preview;
    const requiredPhrase = rm.mode === 'full' ? 'MASTER RESET ALL' : 'RESET LIVE STATE';
    const phraseMatches = String(rm.confirmText || '').trim() === requiredPhrase;

    root.innerHTML = `
      <div class="com-modal" role="dialog" aria-modal="true" aria-labelledby="mrModalTitle">
        <div class="com-modal-head">
          <div>
            <div class="com-kicker" style="color:var(--ok);">HEALER MASTER RESET &middot; ZERO SCHEMA DAMAGE</div>
            <h2 id="mrModalTitle">Choose Reset Scope</h2>
          </div>
          <button type="button" class="com-btn" id="mrCloseBtn" ${rm.executing ? 'disabled' : ''}>Close &times;</button>
        </div>

        <div class="com-modal-body">
          <div class="com-reset-mode-grid">
            <button type="button" class="com-reset-option ${rm.mode === 'partial' ? 'selected' : ''}" data-mr-mode="partial" ${rm.executing ? 'disabled' : ''}>
              <div style="font-weight:700;color:var(--gold-light);margin-bottom:4px;">Partial Reset (Live State Clean)</div>
              <div style="font-size:0.78rem;color:var(--muted);line-height:1.45;">
                Wipes live bookings, calendar holds, guest accounts, retry/email queues, rate limits, and audit logs. Restores default room &amp; branch states. <strong>Preserves Archive Vault</strong>.
              </div>
            </button>
            <button type="button" class="com-reset-option danger ${rm.mode === 'full' ? 'selected' : ''}" data-mr-mode="full" ${rm.executing ? 'disabled' : ''}>
              <div style="font-weight:700;color:#fda4af;margin-bottom:4px;">Full Reset (Live + Vault Completely Clean)</div>
              <div style="font-size:0.78rem;color:var(--muted);line-height:1.45;">
                Wipes entire Live State <strong>PLUS</strong> clears today&rsquo;s Archive buffer and purges the entire Cloudflare Archive KV Vault back to 0 days &middot; 0 B.
              </div>
            </button>
          </div>

          <div style="padding:13px 15px;border-radius:14px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.02);font-size:0.81rem;line-height:1.5;">
            ${rm.loadingPreview ? '<span style="color:var(--muted);">Inspecting live database &amp; vault counts...</span>' : rm.previewError ? `<span style="color:#fda4af;">${esc(rm.previewError)}</span>` : snap ? `
              <div><strong>Live Database Rows to Wipe:</strong> ${snap.live.totalLiveRows} (${snap.live.bookings} bookings, ${snap.live.calendarLocks} calendar holds, ${snap.live.guestAccounts} guest accounts, ${snap.live.auditLogs} audit logs, ${snap.live.retryJobs + snap.live.emailLogs} queues/emails)</div>
              <div><strong>Archive Vault:</strong> ${snap.staging.pendingRows} staged today &middot; ${snap.kv.totalSealedDays} sealed days / ${snap.kv.totalArchivedRecords} records (${fmtBytes(snap.kv.storageBytes)}) &rarr; <strong>${rm.mode === 'full' ? 'WIPED TO 0 B' : 'PRESERVED SAFE'}</strong></div>
              <div><strong>Protected Catalog &amp; Owner Access:</strong> ${snap.catalog.hotels} branches, ${snap.catalog.roomTypes} room types, ${snap.catalog.rooms} rooms, Owner TokenVersion v${snap.settings.tokenVersion} &rarr; <strong style="color:var(--ok);">100% PROTECTED &amp; HEALED</strong></div>
            ` : ''}
          </div>

          <div class="com-field" style="margin-bottom:0;">
            <label for="mrConfirmInput">Type <code style="color:var(--gold-light);">${requiredPhrase}</code> to authorize ${rm.mode.toUpperCase()} reset:</label>
            <input id="mrConfirmInput" type="text" autocomplete="off" placeholder="${requiredPhrase}" value="${esc(rm.confirmText)}" ${rm.executing ? 'disabled' : ''} />
          </div>
        </div>

        <div class="com-modal-foot">
          <button type="button" class="com-btn" id="mrCancelBtn" ${rm.executing ? 'disabled' : ''}>Cancel</button>
          <button type="button" class="com-btn ${rm.mode === 'full' ? 'com-btn-danger' : 'com-btn-gold'}" id="mrExecuteBtn" ${phraseMatches && !rm.executing ? '' : 'disabled'}>
            ${rm.executing ? 'Healing &amp; Resetting...' : (rm.mode === 'full' ? 'Execute Full Master Reset' : 'Execute Partial Master Reset')}
          </button>
        </div>
      </div>
    `;

    document.getElementById('mrCloseBtn')?.addEventListener('click', () => closeMasterResetModal());
    document.getElementById('mrCancelBtn')?.addEventListener('click', () => closeMasterResetModal());
    root.querySelectorAll('[data-mr-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        rm.mode = btn.dataset.mrMode === 'full' ? 'full' : 'partial';
        rm.confirmText = '';
        renderComModal();
      });
    });
    const confirmInput = document.getElementById('mrConfirmInput');
    const execBtn = document.getElementById('mrExecuteBtn');
    confirmInput?.addEventListener('input', e => {
      rm.confirmText = e.target.value;
      if (execBtn) execBtn.disabled = rm.executing || String(rm.confirmText || '').trim() !== requiredPhrase;
    });
    execBtn?.addEventListener('click', executeMasterReset);
  }

  function renderActiveTab() {
    const ws = document.getElementById('comWorkspace');
    if (!ws) return;
    if (state.activeTab === 'overview') ws.innerHTML = renderOverviewTab();
    else if (state.activeTab === 'future') ws.innerHTML = renderFutureControlsTab();
    else if (state.activeTab === 'telemetry') ws.innerHTML = renderTelemetryTab();
    else if (state.activeTab === 'ops') ws.innerHTML = renderOpsTab();
    else if (state.activeTab === 'bookings') ws.innerHTML = renderBookingsTab();
    else if (state.activeTab === 'archive') ws.innerHTML = renderArchiveTab();
    else if (state.activeTab === 'permissions') ws.innerHTML = renderPermissionsTab();
    wireWorkspaceEvents();
  }

  async function withBusyButton(btn, busyLabel, fn) {
    if (!btn) return fn();
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyLabel;
    try {
      return await fn();
    } finally {
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = prevText;
      }
    }
  }

  function wireWorkspaceEvents() {
    const ws = document.getElementById('comWorkspace');
    if (!ws) return;

    ws.querySelectorAll('[data-audit-toggle]').forEach(btn => {
      btn.addEventListener('click', () => {
        const ctx = btn.dataset.auditToggle;
        if (ctx === 'overview') state.uiPrefs.showOverviewAudit = !state.uiPrefs.showOverviewAudit;
        else if (ctx === 'permissions') state.uiPrefs.showPermissionsAudit = !state.uiPrefs.showPermissionsAudit;
        saveUiPrefs();
        renderActiveTab();
      });
    });

    ws.querySelectorAll('[data-audit-clear]').forEach(btn => {
      btn.addEventListener('click', async e => {
        await withBusyButton(e.currentTarget, 'Clearing...', async () => {
          try {
            const res = await apiCall('/api/admin/audit-logs/clear', { method: 'POST', body: {} });
            state.auditLogs = [];
            if (state.overview) {
              state.overview.recentAuditLogs = [];
              if (state.overview.notifications?.accountSignals) {
                state.overview.notifications.accountSignals.latestAuditId = 0;
                state.overview.notifications.accountSignals.recentAuditIds = [];
                state.overview.notifications.accountSignals.totalAuditCount = 0;
              }
            }
            state.seen.auditId = 0;
            saveSeenWatermarks();
            updateSidebarBadges();
            renderActiveTab();
            showToast(`Audit trail cleared (${res?.cleared || 0} entries removed, starting fresh at 0).`);
          } catch (err) {
            showToast(err?.message || 'Unable to clear audit trail.');
          }
        });
      });
    });

    document.getElementById('comOpenMasterResetBtn')?.addEventListener('click', () => openMasterResetModal('partial'));
    document.getElementById('archOpenMasterResetBtn')?.addEventListener('click', () => openMasterResetModal('full'));

    document.getElementById('comRetrySyncBtn')?.addEventListener('click', () => refreshAllData());

    ws.querySelectorAll('[data-jump-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.jumpTab));
    });

    ws.querySelectorAll('[data-copy-ref]').forEach(btn => {
      btn.addEventListener('click', () => copyTextValue(btn.dataset.copyRef));
    });

    document.getElementById('ovQuickFutureToggle')?.addEventListener('change', async e => {
      triggerHaptic('medium');
      try {
        await apiCall('/api/admin/settings/future', { method: 'POST', body: { enabled: e.target.checked } });
        showToast(e.target.checked ? 'Global Future Mode ACTIVATED — same-day bookings locked.' : 'Global Future Mode turned OFF.');
        await refreshAllData();
      } catch (err) {
        showToast(err.message);
        renderActiveTab();
      }
    });

    ws.querySelectorAll('[data-quick-branch-future]').forEach(cb => {
      cb.addEventListener('change', async e => {
        triggerHaptic('medium');
        const slug = e.target.dataset.quickBranchFuture;
        try {
          await apiCall('/api/admin/settings/future', {
            method: 'POST',
            body: { branches: { [slug]: e.target.checked } },
          });
          showToast(`${slug.toUpperCase()} Future Lock ${e.target.checked ? 'ON' : 'OFF'}.`);
          await refreshAllData();
        } catch (err) {
          showToast(err.message);
          renderActiveTab();
        }
      });
    });

    ws.querySelectorAll('[data-quick-booking-mode]').forEach(btn => {
      btn.addEventListener('click', async e => {
        const nextMode = btn.dataset.quickBookingMode;
        if (!nextMode) return;
        await withBusyButton(e.currentTarget, 'Switching...', async () => {
          try {
            await apiCall('/api/admin/settings/booking-mode', { method: 'POST', body: { mode: nextMode } });
            triggerHaptic('medium');
            showToast(`Booking mode switched to ${nextMode.replace(/_/g, ' ').toUpperCase()}.`);
            await refreshAllData();
          } catch (err) {
            showToast(err.message);
          }
        });
      });
    });

    ws.querySelectorAll('[data-select-booking-mode]').forEach(card => {
      card.addEventListener('click', () => {
        const nextMode = card.dataset.selectBookingMode;
        const hidden = document.getElementById('bmGlobalModeValue');
        if (hidden && nextMode) hidden.value = nextMode;
        ws.querySelectorAll('[data-select-booking-mode]').forEach(c => {
          const isSel = c.dataset.selectBookingMode === nextMode;
          c.classList.toggle('active', isSel);
          const pill = c.querySelector('.com-live-pill');
          if (pill) pill.textContent = isSel ? 'ACTIVE' : 'SELECT';
        });
      });
    });

    document.getElementById('comSaveBookingModeBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Saving Mode...', async () => {
        try {
          const body = {
            mode: document.getElementById('bmGlobalModeValue')?.value || 'free_for_all',
            branches: {
              dodoma: document.getElementById('bmBranchDodoma')?.value || null,
              mbeya: document.getElementById('bmBranchMbeya')?.value || null,
              dar: document.getElementById('bmBranchDar')?.value || null,
            },
          };
          await apiCall('/api/admin/settings/booking-mode', { method: 'POST', body });
          triggerHaptic('medium');
          showToast('Booking acceptance mode saved live!');
          await refreshAllData();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    document.getElementById('comSaveFutureBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Saving Policy...', async () => {
        try {
          const body = {
            enabled: document.getElementById('futGlobalEnabled')?.checked || false,
            branches: {
              dodoma: document.getElementById('futDodomaEnabled')?.checked || false,
              mbeya: document.getElementById('futMbeyaEnabled')?.checked || false,
              dar: document.getElementById('futDarEnabled')?.checked || false,
            },
            notice: document.getElementById('futNoticeInput')?.value || '',
          };
          await apiCall('/api/admin/settings/future', { method: 'POST', body });
          triggerHaptic('medium');
          showToast('Future Mode policy saved live!');
          await refreshAllData();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    document.getElementById('comSaveControlsBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Applying...', async () => {
        try {
          const body = {
            maintenanceMode: document.getElementById('ctrlMaintenance')?.checked || false,
            maintenanceMessage: document.getElementById('ctrlMaintMsg')?.value || '',
            onlineBookingEnabled: document.getElementById('ctrlOnlineBooking')?.checked !== false,
            branchBookingEnabled: {
              dodoma: document.getElementById('ctrlBookDodoma')?.checked !== false,
              mbeya: document.getElementById('ctrlBookMbeya')?.checked !== false,
              dar: document.getElementById('ctrlBookDar')?.checked !== false,
            },
            guestPortalEnabled: document.getElementById('ctrlPortalEnabled')?.checked !== false,
            expressPreCheckinEnabled: document.getElementById('ctrlPreCheckinEnabled')?.checked !== false,
            emailDispatchEnabled: document.getElementById('ctrlEmailEnabled')?.checked !== false,
          };
          await apiCall('/api/admin/settings/controls', { method: 'POST', body });
          triggerHaptic('medium');
          showToast('Website operational controls updated!');
          await refreshAllData();
        } catch (err) {
          showToast(err.message);
        }
      });
    });

    document.getElementById('comRunProbeBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Probing Routes...', async () => {
        await runPerformanceProbes();
        renderActiveTab();
        triggerHaptic('light');
        showToast('Live route latency audit complete.');
      });
    });

    document.getElementById('comOpsSyncBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Syncing...', async () => {
        try {
          await apiCall('/api/admin/ops/sync', { method: 'POST', body: {} });
          showToast('PMS 3-branch snapshot sync completed.');
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('comOpsDrainBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Draining...', async () => {
        try {
          await apiCall('/api/admin/ops/retry-drain', { method: 'POST', body: { mode: 'drain' } });
          showToast('Retry queue drained.');
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('comOpsPurgeFailedBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Purging...', async () => {
        try {
          await apiCall('/api/admin/ops/retry-drain', { method: 'POST', body: { mode: 'purge_failed' } });
          showToast('Failed retry jobs cleared.');
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('comOpsPruneBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Pruning...', async () => {
        try {
          await apiCall('/api/admin/ops/prune', { method: 'POST', body: {} });
          showToast('Expired D1 rows pruned cleanly.');
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('comOpsClearRlBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Clearing...', async () => {
        try {
          await apiCall('/api/admin/ops/clear-ratelimits', { method: 'POST', body: {} });
          showToast('Rate-limit buckets cleared.');
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    const applyBookingFilter = async (nextStatus = null) => {
      state.bookingsFilter = {
        branch: document.getElementById('comBkBranch')?.value || 'all',
        status: nextStatus || state.bookingsFilter.status || 'active',
        q: document.getElementById('comBkSearch')?.value || '',
      };
      await refreshAllData();
    };
    ws.querySelectorAll('[data-bk-status]').forEach(btn => {
      btn.addEventListener('click', () => applyBookingFilter(btn.dataset.bkStatus));
    });
    document.getElementById('comBkRefreshBtn')?.addEventListener('click', () => applyBookingFilter());
    document.getElementById('comBkResetBtn')?.addEventListener('click', async () => {
      state.bookingsFilter = { branch: 'all', status: 'active', q: '' };
      await refreshAllData();
    });
    document.getElementById('comBkBranch')?.addEventListener('change', () => applyBookingFilter());
    document.getElementById('comBkSearch')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        applyBookingFilter();
      }
    });

    document.getElementById('archSealNowBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Sealing...', async () => {
        try {
          const res = await apiCall('/api/admin/archive/seal', { method: 'POST', body: { includeToday: true, forceEmptyToday: true } });
          showToast(`Sealed ${res?.sealedDays?.length || 0} daily log(s) into Cloud Archive.`);
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    const handleArchiveExport = async (encrypt) => {
      const res = await apiCall(`/api/admin/archive/export?encrypt=${encrypt ? '1' : '0'}`);
      const bundle = res?.bundle;
      if (!bundle) throw new Error('Export bundle empty');
      if (!encrypt && bundle.bundleSha256) state.archive.lastExportDigest = bundle.bundleSha256;
      else if (encrypt && bundle.bundleSha256) state.archive.lastExportDigest = bundle.bundleSha256;
      const stamp = state.archive.overview?.staging?.todayEat || new Date().toISOString().slice(0, 10);
      const fname = `ilongostan-archive-vault-${stamp}${encrypt ? '.ilovault.json' : '.json'}`;
      await saveTextDownload(fname, JSON.stringify(bundle, null, 2));
      renderActiveTab();
      return bundle;
    };

    document.getElementById('archExportPlainBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Exporting...', async () => {
        try { await handleArchiveExport(false); } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('archExportEncBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Encrypting...', async () => {
        try { await handleArchiveExport(true); } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('archWipeToggleBtn')?.addEventListener('click', () => {
      state.archive.wipeConfirmOpen = !state.archive.wipeConfirmOpen;
      renderActiveTab();
    });
    document.getElementById('archWipeCancelBtn')?.addEventListener('click', () => {
      state.archive.wipeConfirmOpen = false;
      renderActiveTab();
    });
    document.getElementById('archWipeExportFirstBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Saving Backup...', async () => {
        try { await handleArchiveExport(false); } catch (err) { showToast(err.message); }
      });
    });
    document.getElementById('archWipeConfirmBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Wiping Cloud...', async () => {
        try {
          const confirmTxt = document.getElementById('archWipeConfirmInput')?.value?.trim() || '';
          if (confirmTxt !== 'WIPE ARCHIVE') {
            showToast('Type WIPE ARCHIVE exactly to confirm.');
            return;
          }
          const res = await apiCall('/api/admin/archive/wipe', {
            method: 'POST',
            body: {
              confirm: confirmTxt,
              ...(state.archive.lastExportDigest ? { expectedBundleSha256: state.archive.lastExportDigest } : {}),
            },
          });
          state.archive.wipeConfirmOpen = false;
          state.archive.selectedDayDate = '';
          state.archive.selectedDayLog = null;
          state.archive.searchResults = null;
          showToast(`Cloud Archive wiped (${res?.deletedDaysCount || 0} day logs cleared, 0% used).`);
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('archToggleStgBtn')?.addEventListener('click', () => {
      state.archive.showStagingRecords = !state.archive.showStagingRecords;
      renderActiveTab();
    });

    const runArchSearch = async () => {
      state.archive.searchFilter = {
        from: document.getElementById('archSearchFrom')?.value || '',
        to: document.getElementById('archSearchTo')?.value || '',
        type: document.getElementById('archSearchType')?.value || 'all',
        branch: document.getElementById('archSearchBranch')?.value || 'all',
        q: document.getElementById('archSearchQ')?.value || '',
      };
      const f = state.archive.searchFilter;
      const qs = `from=${encodeURIComponent(f.from)}&to=${encodeURIComponent(f.to)}&type=${encodeURIComponent(f.type)}&branch=${encodeURIComponent(f.branch)}&q=${encodeURIComponent(f.q)}`;
      try {
        state.archive.searchResults = await apiCall(`/api/admin/archive/search?${qs}`);
        renderActiveTab();
      } catch (err) { showToast(err.message); }
    };
    document.getElementById('archSearchBtn')?.addEventListener('click', runArchSearch);
    document.getElementById('archSearchQ')?.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runArchSearch();
      }
    });

    ws.querySelectorAll('[data-arch-open-day]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const dt = btn.dataset.archOpenDay;
        try {
          const d = await apiCall(`/api/admin/archive/logs/${encodeURIComponent(dt)}`);
          state.archive.selectedDayDate = dt;
          state.archive.selectedDayLog = d?.log || null;
          renderActiveTab();
        } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('archCloseDayBtn')?.addEventListener('click', () => {
      state.archive.selectedDayDate = '';
      state.archive.selectedDayLog = null;
      renderActiveTab();
    });

    document.getElementById('archExportDayBtn')?.addEventListener('click', async () => {
      const log = state.archive.selectedDayLog;
      if (!log) return;
      try {
        await saveTextDownload(`ilongostan-archive-${log.logDate}.json`, JSON.stringify(log, null, 2));
      } catch (err) { showToast(err.message); }
    });

    ws.querySelectorAll('[data-arch-del-day]').forEach(btn => {
      btn.addEventListener('click', () => {
        const dt = btn.dataset.archDelDay;
        if (!dt) return;
        openConfirmModal({
          kicker: 'ARCHIVE VAULT · PERMANENT DELETE',
          title: `Delete Daily Log (${dt})`,
          message: `Permanently delete the entire archived Day Log for ${dt}?`,
          detail: 'This removes the sealed daily archive from Cloudflare KV. Export JSON first if you need an offline backup.',
          confirmLabel: 'Delete Day Log',
          danger: true,
          onConfirm: async () => {
            await apiCall(`/api/admin/archive/logs/${encodeURIComponent(dt)}`, { method: 'DELETE' });
            if (state.archive.selectedDayDate === dt) {
              state.archive.selectedDayDate = '';
              state.archive.selectedDayLog = null;
            }
            showToast(`Deleted daily archive log ${dt}.`);
            await refreshAllData();
          },
        });
      });
    });

    ws.querySelectorAll('[data-arch-del-rec]').forEach(btn => {
      btn.addEventListener('click', () => {
        const [dt, ref] = String(btn.dataset.archDelRec || '').split('|');
        if (!dt || !ref) return;
        openConfirmModal({
          kicker: 'ARCHIVE VAULT · RECORD REMOVAL',
          title: `Delete Record ${ref}`,
          message: `Permanently delete archived record ${ref} from ${dt}?`,
          detail: 'Other records in this daily log remain sealed and untouched.',
          confirmLabel: 'Delete Record',
          danger: true,
          onConfirm: async () => {
            await apiCall(`/api/admin/archive/logs/${encodeURIComponent(dt)}/record/${encodeURIComponent(ref)}`, { method: 'DELETE' });
            showToast(`Deleted ${ref} from ${dt}.`);
            await refreshAllData();
          },
        });
      });
    });

    document.getElementById('comUserForm')?.addEventListener('submit', async e => {
      e.preventDefault();
      try {
        const permissions = Array.from(ws.querySelectorAll('input[name="permItem"]:checked')).map(el => el.value);
        await apiCall('/api/admin/permissions/user', {
          method: 'POST',
          body: {
            username: document.getElementById('permUsername')?.value || '',
            displayName: document.getElementById('permDisplay')?.value || '',
            role: document.getElementById('permRole')?.value || 'operations',
            permissions,
            passcode: document.getElementById('permPasscode')?.value || '',
          },
        });
        state.editingUser = null;
        showToast('Operator saved cleanly.');
        await refreshAllData();
      } catch (err) { showToast(err.message); }
    });

    document.getElementById('permRole')?.addEventListener('change', e => {
      const presets = state.permissionsData?.rolePresets;
      if (!presets || !presets[e.target.value]) return;
      const list = new Set(presets[e.target.value]);
      ws.querySelectorAll('input[name="permItem"]').forEach(cb => { cb.checked = list.has(cb.value); });
    });

    document.getElementById('permCancelEdit')?.addEventListener('click', () => {
      state.editingUser = null;
      renderActiveTab();
    });

    ws.querySelectorAll('[data-edit-user]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.editingUser = (state.permissionsData?.users || []).find(u => u.username === btn.dataset.editUser) || null;
        renderActiveTab();
      });
    });

    ws.querySelectorAll('[data-del-user]').forEach(btn => {
      btn.addEventListener('click', async () => {
        try {
          await apiCall('/api/admin/permissions/user', { method: 'DELETE', body: { username: btn.dataset.delUser } });
          showToast(`Removed operator ${btn.dataset.delUser}`);
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });

    document.getElementById('comRevokeAllBtn')?.addEventListener('click', async () => {
      try {
        await apiCall('/api/admin/auth/revoke-all', { method: 'POST', body: {} });
        clearSession();
        renderShell();
        showToast('All active COM sessions revoked. Sign back in, Leonard.');
      } catch (err) { showToast(err.message); }
    });

    document.getElementById('comSaveSecBtn')?.addEventListener('click', async e => {
      await withBusyButton(e.currentTarget, 'Saving...', async () => {
        try {
          await apiCall('/api/admin/settings/controls', {
            method: 'POST',
            body: {
              securityPolicy: {
                bookingRateLimitPerMin: Number(document.getElementById('secBookLimit')?.value || 15),
                lookupRateLimitPerMin: Number(document.getElementById('secLookupLimit')?.value || 25),
                adminLoginRateLimitPerMin: Number(document.getElementById('secAdminLimit')?.value || 12),
              },
            },
          });
          showToast('Security rate limits saved live!');
          await refreshAllData();
        } catch (err) { showToast(err.message); }
      });
    });
  }

  async function switchTab(tab) {
    if (!TAB_ORDER.includes(tab)) return;
    state.activeTab = tab;
    if (state.overview) {
      markTabSeen(tab, state.overview);
    }
    triggerHaptic('light');
    updateHeaderIndicators();
    renderActiveTab();
    await refreshAllData({ silent: true });
  }

  function renderShell() {
    const authEl = document.getElementById('comAuthScreen');
    const shellEl = document.getElementById('comMainShell');
    const isAuthed = Boolean(state.token && state.user);
    if (!isAuthed) {
      forceCloseAllModals();
    }
    authEl?.classList.toggle('hidden', isAuthed);
    shellEl?.classList.toggle('hidden', !isAuthed);
    if (isAuthed) {
      updateHeaderIndicators();
      renderActiveTab();
      refreshAllData();
    }
  }

  function updateEndpointSummary() {
    const urlInput = document.getElementById('comServerUrl');
    const summary = document.getElementById('comEndpointSummary');
    if (urlInput && summary) {
      summary.textContent = normalizeBase(urlInput.value);
    }
  }

  window.__COM_HANDLE_BACK = () => {
    if (state.confirmModal.open) {
      if (!state.confirmModal.executing) closeConfirmModal();
      return true;
    }
    if (state.resetModal.open) {
      if (!state.resetModal.executing) closeMasterResetModal();
      return true;
    }
    if (state.token && state.activeTab !== 'overview') {
      switchTab('overview');
      return true;
    }
    const now = Date.now();
    if (now < state.backArmedUntil) {
      return false;
    }
    state.backArmedUntil = now + 2200;
    showToast('Press back again to exit COM');
    return true;
  };

  document.addEventListener('DOMContentLoaded', () => {
    if (isDesktopApp()) document.body.classList.add('is-desktop');
    if (isMobileApp()) document.body.classList.add('is-mobile');

    if (isDesktopApp()) {
      document.getElementById('comWinControls')?.classList.remove('hidden');
      document.getElementById('comAuthWinControls')?.classList.remove('hidden');
      document.querySelectorAll('[data-win-action]').forEach(btn => {
        btn.addEventListener('click', () => {
          window.comDesktop.windowAction(btn.dataset.winAction);
        });
      });
      if (typeof window.comDesktop.onWindowState === 'function') {
        window.comDesktop.onWindowState(st => {
          state.isFullscreen = Boolean(st?.fullscreen);
          document.body.classList.toggle('is-fullscreen', state.isFullscreen);
        });
      }
    }

    loadSession();
    const urlInput = document.getElementById('comServerUrl');
    if (urlInput) urlInput.value = state.serverUrl;
    updateEndpointSummary();

    urlInput?.addEventListener('input', updateEndpointSummary);
    document.getElementById('comPresetProd')?.addEventListener('click', () => {
      if (urlInput) urlInput.value = 'https://ilongostan.com';
      updateEndpointSummary();
    });
    document.getElementById('comPresetLocal')?.addEventListener('click', () => {
      if (urlInput) urlInput.value = 'http://127.0.0.1:8787';
      updateEndpointSummary();
    });

    const passInput = document.getElementById('comPassword');
    document.getElementById('comTogglePass')?.addEventListener('click', () => {
      if (!passInput) return;
      passInput.type = passInput.type === 'password' ? 'text' : 'password';
    });

    document.getElementById('comLoginForm')?.addEventListener('submit', async e => {
      e.preventDefault();
      const errBox = document.getElementById('comAuthError');
      const loginBtn = document.getElementById('comLoginBtn');
      errBox?.classList.add('hidden');
      state.serverUrl = normalizeBase(urlInput?.value || DEFAULT_SERVER);
      const password = passInput?.value || '';

      await withBusyButton(loginBtn, 'Unlocking COM for Leonard...', async () => {
        try {
          const data = await apiCall('/api/admin/auth/login', {
            method: 'POST',
            body: { username: 'leonard', password },
            skipAuth: true,
          });
          state.token = data.token;
          state.user = data.user || { username: 'leonard', displayName: 'Leonard', role: 'super_admin', owner: true };
          if (passInput) passInput.value = '';
          saveSession();
          triggerHaptic('medium');
          renderShell();
          showToast('Welcome back, Leonard.');
        } catch (err) {
          if (errBox) {
            errBox.textContent = err.message || 'Sign-in failed.';
            errBox.classList.remove('hidden');
          }
        }
      });
    });

    document.querySelectorAll('.com-nav-btn[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    document.getElementById('comRefreshBtn')?.addEventListener('click', () => {
      triggerHaptic('light');
      refreshAllData().then(() => {
        if (!state.lastError) showToast('Telemetry refreshed.');
      });
    });
    document.getElementById('comLogoutBtn')?.addEventListener('click', () => {
      clearSession();
      renderShell();
      showToast('Signed out cleanly.');
    });

    document.getElementById('comModalRoot')?.addEventListener('click', e => {
      if (e.target !== e.currentTarget) return;
      if (state.confirmModal.open && !state.confirmModal.executing) {
        closeConfirmModal();
      } else if (state.resetModal.open && !state.resetModal.executing) {
        closeMasterResetModal();
      }
    });

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (state.confirmModal.open && !state.confirmModal.executing) {
          e.preventDefault();
          closeConfirmModal();
          return;
        }
        if (state.resetModal.open && !state.resetModal.executing) {
          e.preventDefault();
          closeMasterResetModal();
          return;
        }
      }
      if (isDesktopApp() && e.key === 'F11') {
        e.preventDefault();
        window.comDesktop.windowAction('toggleFullscreen');
        return;
      }
      if (state.token && ((e.ctrlKey && e.key.toLowerCase() === 'r') || e.key === 'F5')) {
        e.preventDefault();
        refreshAllData().then(() => showToast('Telemetry refreshed.'));
        return;
      }
      if (state.token && e.altKey && /^[1-7]$/.test(e.key)) {
        e.preventDefault();
        const idx = Number(e.key) - 1;
        if (TAB_ORDER[idx]) switchTab(TAB_ORDER[idx]);
      }
    });

    setInterval(() => {
      if (state.token) {
        const clockEl = document.getElementById('comEatClock');
        if (clockEl) clockEl.textContent = getLiveEatTimeLabel();
      }
    }, 30000);

    setInterval(() => {
      if (state.token && !document.hidden) {
        refreshAllData({ silent: true });
      }
    }, 90000);

    forceCloseAllModals();
    renderShell();
  });
})();
