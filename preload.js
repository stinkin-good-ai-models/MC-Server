const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('mc', {
  getState: () => invoke('state'),
  getVersions: (type) => invoke('versions', type),
  getPublicIp: () => invoke('public-ip'),
  createServer: (cfg) => invoke('create-server', cfg),
  updateServer: (id, cfg) => invoke('update-server', id, cfg),
  deleteServer: (id) => invoke('delete-server', id),
  startServer: (id) => invoke('start-server', id),
  stopServer: (id) => invoke('stop-server', id),
  restartServer: (id) => invoke('restart-server', id),
  sendCommand: (cmd) => invoke('command', cmd),
  saveSettings: (patch) => invoke('save-settings', patch),
  tunnelStart: (provider, port) => invoke('tunnel-start', provider, port),
  tunnelStop: () => invoke('tunnel-stop'),
  tunnelStatus: () => invoke('tunnel-status'),
  playitState: () => invoke('playit-state'),
  playitLinkStart: () => invoke('playit-link-start'),
  playitLinkCancel: () => invoke('playit-link-cancel'),
  playitRefresh: () => invoke('playit-refresh'),
  upnpMap: (port) => invoke('upnp-map', port),
  upnpUnmap: () => invoke('upnp-unmap'),
  firewallAllow: () => invoke('firewall-allow'),
  worldInfo: (id) => invoke('world-info', id),
  backupWorld: (id) => invoke('backup-world', id),
  resetWorld: (id) => invoke('reset-world', id),
  importWorld: (id, srcPath) => invoke('import-world', id, srcPath),
  pickPath: (opts) => invoke('pick-path', opts),
  openPath: (which) => invoke('open-path', which),
  openUrl: (url) => invoke('open-url', url),
  updateCheck: () => invoke('update-check'),
  updateDownload: () => invoke('update-download'),
  updateApply: () => invoke('update-apply'),

  on: (channel, cb) => {
    const valid = ['console', 'server-status', 'servers', 'progress', 'network', 'tunnel-claim', 'tunnel-status', 'tick', 'playit-state', 'playit-link', 'update-available'];
    if (!valid.includes(channel)) return;
    const listener = (_e, data) => cb(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
