const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Menu, ipcMain, net, clipboard, protocol } = require('electron');

const IS_SELFTEST = process.argv.includes('--selftest');
const SELFTEST_OUT_ARG = process.argv.find(a => a.startsWith('--selftest-out='));
const SELFTEST_OUT = SELFTEST_OUT_ARG ? SELFTEST_OUT_ARG.slice('--selftest-out='.length) : '';
const PROBE_PATHS = ['/', '/dodoma', '/mbeya', '/dar', '/portal', '/api/health'];

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

let mainWindow = null;

app.setName('ILONGOSTAN COM');
app.setAppUserModelId('com.ilongostan.com.desktop');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'comapp',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      allowServiceWorkers: false,
    },
  },
]);

if (!IS_SELFTEST) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    process.exit(0);
  }
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function registerComProtocol() {
  const uiRoot = path.resolve(__dirname, 'ui');
  protocol.handle('comapp', request => {
    try {
      const u = new URL(request.url);
      let rel = decodeURIComponent(u.pathname || '/');
      if (!rel || rel === '/') rel = 'index.html';
      else if (rel.startsWith('/')) rel = rel.slice(1);

      const targetPath = path.resolve(uiRoot, rel);
      if (!targetPath.startsWith(uiRoot + path.sep) && targetPath !== uiRoot) {
        return new Response('Forbidden', { status: 403 });
      }
      if (!fs.existsSync(targetPath) || fs.statSync(targetPath).isDirectory()) {
        return new Response('Not Found', { status: 404 });
      }

      const ext = path.extname(targetPath).toLowerCase();
      return new Response(fs.readFileSync(targetPath), {
        status: 200,
        headers: {
          'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      return new Response('Internal Error', { status: 500 });
    }
  });
}

function sendWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('com:window-state', {
    fullscreen: mainWindow.isFullScreen(),
    maximized: mainWindow.isMaximized(),
  });
}

function registerIpc() {
  ipcMain.handle('com:api-request', async (_event, opts = {}) => {
    const url = String(opts.url || '');
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = opts.headers && typeof opts.headers === 'object' ? { ...opts.headers } : {};
    const hasBody = opts.body !== undefined && opts.body !== null && method !== 'GET' && method !== 'HEAD';

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('Request timeout (25s)')), 25000);
    try {
      const res = await net.fetch(url, {
        method,
        headers,
        body: hasBody ? String(opts.body) : undefined,
        signal: ac.signal,
      });
      const text = await res.text();
      return {
        ok: res.ok,
        status: res.status,
        text,
        contentType: res.headers.get('content-type') || 'application/json; charset=utf-8',
      };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        networkError: true,
        error: String(err?.message || err || 'Network request failed'),
        text: '',
      };
    } finally {
      clearTimeout(timer);
    }
  });

  ipcMain.handle('com:probe-routes', async (_event, rawBaseUrl) => {
    const cleanBase = String(rawBaseUrl || 'https://ilongostan.com').trim().replace(/\/+$/, '') || 'https://ilongostan.com';
    return Promise.all(
      PROBE_PATHS.map(async p => {
        const t0 = Date.now();
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('Probe timeout (12s)')), 12000);
        try {
          const res = await net.fetch(`${cleanBase}${p}`, {
            method: 'GET',
            headers: { 'User-Agent': 'ILONGOSTAN-COM-PC/2.0', 'Cache-Control': 'no-cache' },
            signal: ac.signal,
          });
          await res.arrayBuffer();
          return {
            path: p,
            status: res.status,
            ms: Math.max(1, Date.now() - t0),
            cacheControl: res.headers.get('cache-control') || '',
            speculationRules: res.headers.get('speculation-rules') || '',
          };
        } catch (err) {
          return {
            path: p,
            status: 0,
            ms: Math.max(1, Date.now() - t0),
            error: String(err?.message || err || 'Error'),
          };
        } finally {
          clearTimeout(timer);
        }
      })
    );
  });

  ipcMain.handle('com:window-action', (_event, action) => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'toggleFullscreen') mainWindow.setFullScreen(!mainWindow.isFullScreen());
    else if (action === 'toggleMaximize') {
      if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
      else if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    } else if (action === 'close') mainWindow.close();
    sendWindowState();
    return {
      fullscreen: mainWindow.isFullScreen(),
      maximized: mainWindow.isMaximized(),
    };
  });

  ipcMain.handle('com:copy-text', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  ipcMain.handle('com:save-file', (_event, opts = {}) => {
    const rawName = String(opts.defaultName || `ilongostan-archive-${Date.now()}.json`).trim();
    const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_') || `ilongostan-archive-${Date.now()}.json`;
    const docsRoot = app.getPath('documents') || app.getPath('userData');
    const vaultDir = path.join(docsRoot, 'ILONGOSTAN-Archive-Vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const outPath = path.join(vaultDir, safeName);
    const buf = Buffer.from(String(opts.content ?? ''), 'utf8');
    fs.writeFileSync(outPath, buf);
    return { ok: true, path: outPath, bytes: buf.byteLength };
  });
}

function createMainWindow() {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    title: 'COM — ILONGOSTAN Control & Technical Hub (Leonard)',
    icon: path.join(__dirname, 'icon.ico'),
    backgroundColor: '#07070d',
    frame: false,
    fullscreen: !IS_SELFTEST,
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.on('enter-full-screen', sendWindowState);
  mainWindow.on('leave-full-screen', sendWindowState);
  mainWindow.on('maximize', sendWindowState);
  mainWindow.on('unmaximize', sendWindowState);

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      event.preventDefault();
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
      sendWindowState();
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (!IS_SELFTEST && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
      sendWindowState();
    }
  });

  mainWindow.loadURL('comapp://ilongostan/index.html');

  if (IS_SELFTEST) {
    mainWindow.webContents.once('did-finish-load', async () => {
      try {
        const domCheck = await mainWindow.webContents.executeJavaScript(`
          (function() {
            const origin = window.location.origin;
            let localStorageOk = false;
            try {
              localStorage.setItem('__com_selftest', 'ok');
              localStorageOk = localStorage.getItem('__com_selftest') === 'ok';
              localStorage.removeItem('__com_selftest');
            } catch {}
            const h1 = document.querySelector('#comAuthScreen h1')?.textContent || '';
            const hasPass = Boolean(document.getElementById('comPassword'));
            const hasForm = Boolean(document.getElementById('comLoginForm'));
            const hasShell = Boolean(document.getElementById('comMainShell'));
            const hasBridge = Boolean(window.comDesktop && typeof window.comDesktop.apiRequest === 'function' && typeof window.comDesktop.probeRoutes === 'function');
            const isDesktop = document.body.classList.contains('is-desktop');
            const bgColor = getComputedStyle(document.body).backgroundColor;
            return { origin, localStorageOk, h1, hasPass, hasForm, hasShell, hasBridge, isDesktop, bgColor };
          })();
        `);

        let healthStatus = 0;
        try {
          const hRes = await net.fetch('https://ilongostan.com/api/health');
          healthStatus = hRes.status;
        } catch {}

        const ok = Boolean(
          domCheck &&
          domCheck.origin === 'comapp://ilongostan' &&
          domCheck.localStorageOk &&
          domCheck.h1.includes('Leonard') &&
          domCheck.hasPass &&
          domCheck.hasForm &&
          domCheck.hasShell &&
          domCheck.hasBridge &&
          domCheck.isDesktop &&
          healthStatus === 200
        );

        const report = { ok, ...domCheck, healthStatus };
        if (SELFTEST_OUT) {
          fs.writeFileSync(SELFTEST_OUT, JSON.stringify(report, null, 2), 'utf8');
        }
        if (!ok) {
          throw new Error('COM PC selftest assertion failed: ' + JSON.stringify(report));
        }
        process.stdout.write('COM_PC_SELFTEST_OK\n');
        app.exit(0);
      } catch (err) {
        if (SELFTEST_OUT) {
          try { fs.writeFileSync(SELFTEST_OUT, JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2), 'utf8'); } catch {}
        }
        process.stderr.write(`COM_PC_SELFTEST_FAIL: ${err?.stack || err}\n`);
        app.exit(1);
      }
    });
  }
}

app.whenReady().then(() => {
  registerComProtocol();
  registerIpc();
  createMainWindow();
});

app.on('window-all-closed', () => {
  app.quit();
});
