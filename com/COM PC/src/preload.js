const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('comDesktop', {
  platform: process.platform,
  apiRequest: opts => ipcRenderer.invoke('com:api-request', opts),
  probeRoutes: baseUrl => ipcRenderer.invoke('com:probe-routes', baseUrl),
  windowAction: action => ipcRenderer.invoke('com:window-action', action),
  copyText: text => ipcRenderer.invoke('com:copy-text', text),
  saveFile: opts => ipcRenderer.invoke('com:save-file', opts),
  onWindowState: cb => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('com:window-state', handler);
    return () => ipcRenderer.removeListener('com:window-state', handler);
  },
});
