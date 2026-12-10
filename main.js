const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { ROOT, DIRS, IS_WIN, IS_MAC } = require('./core/paths');
const config = require('./core/config');
const servers = require('./core/server');
const versions = require('./core/versions');
const java = require('./core/java');
const network = require('./core/network');
const tunnels = require('./core/tunnel');

let win = null;

// This is a form/dashboard UI — software rendering is plenty and skips the
// GPU process entirely (~50-100 MB saved). Media features aren't used either.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'MediaRouter,GlobalMediaControls,HardwareMediaKeyHandling');

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function progress(phase, downloaded, total) {
  send('progress', { phase, downloaded, total });
}

// ---------- Public exposure: UPnP first, tunnel fallback ----------
// currentNet tracks the live exposure while a server runs so we can keep it
// alive: routers drop UPnP leases (ttl is 1h) and pinggy sessions die after
// ~60 min — both silently break new joins while existing players stay on.
let currentNet = null; // { port, provider, info }
let upnpKeepAlive = null;
let tunnelRestarting = false;

function armUpnpKeepAlive(port) {
  clearInterval(upnpKeepAlive);
  upnpKeepAlive = setInterval(async () => {
    const st = servers.status();
    if (!st || st.state === 'offline') return;
    const r = await network.upnpMap(port);
    if (!r.ok) send('console', { id: null, text: `[network] UPnP re-map failed: ${r.error}\n`, isErr: true });
  }, 15 * 60 * 1000);
  if (upnpKeepAlive.unref) upnpKeepAlive.unref();
}

async function makePublic(port) {
  const settings = config.load();
  const info = { lan: `${network.lanIp()}:${port}`, public: null, tunnel: null, upnp: null };
  currentNet = { port, provider: null, info };

  if (settings.upnpEnabled) {
    const r = await network.upnpMap(port);
    info.upnp = r;
    if (r.ok) {
      const ip = await network.publicIp();
      info.public = ip ? `${ip}:${port}` : null;
      armUpnpKeepAlive(port);
      send('network', info);
      return info;
    }
  } else {
    info.upnp = { ok: false, error: 'Disabled in settings' };
  }

  // Tunnel fallback
  const provider = settings.tunnelProvider;
  if (provider === 'none' || !provider) {
    send('network', info);
    return info;
  }
  const chosen = provider === 'auto' ? 'pinggy' : provider;
  try {
    const t = await tunnels.start(chosen, port, progress);
    info.tunnel = t.address || null;
    currentNet.provider = chosen;
  } catch (e) {
    info.tunnelError = e.message;
    send('console', { id: null, text: `[network] Tunnel failed: ${e.message}\n`, isErr: true });
  }
  send('network', info);
  return info;
}

async function teardownPublic() {
  clearInterval(upnpKeepAlive);
  upnpKeepAlive = null;
  currentNet = null;
  await network.upnpUnmap();
  tunnels.stop();
  send('network', { lan: null, public: null, tunnel: null, upnp: { mapped: false } });
}

// ---------- Live metrics (CPU/RAM of the java process) ----------
let tickTimer = null;
let lastSample = null;
let listCounter = 0;
let msptCounter = 0;
const CORES = os.cpus().length;

// wmic is far lighter than a powershell spawn (~10MB vs ~100MB+ process churn
// every tick). If it's missing/broken we flip the flag once and stay on PS.
let wmicOk = true;

function psSample(pid) {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command',
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { "$($p.CPU) $($p.WorkingSet64)" }`],
      { timeout: 8000 }, (e, out) => {
        const m = (out || '').trim().match(/([\d.]+)\s+(\d+)/);
        resolve(m ? { cpuSec: parseFloat(m[1]), ws: Number(m[2]) } : null);
      });
  });
}

function sampleProc(pid) {
  return new Promise((resolve) => {
    if (IS_WIN) {
      if (!wmicOk) return psSample(pid).then(resolve);
      execFile('wmic', ['process', 'where', `processid=${pid}`, 'get', 'KernelModeTime,UserModeTime,WorkingSetSize', '/FORMAT:CSV'],
        { timeout: 8000 }, (e, out) => {
          const line = (out || '').trim().split(/\r?\n/).filter(Boolean).pop();
          // CSV: Node,KernelModeTime,UserModeTime,WorkingSetSize (times in 100ns units)
          const m = line && line.match(/,(\d+),(\d+),(\d+)/);
          if (m) return resolve({ cpuSec: (Number(m[1]) + Number(m[2])) / 1e7, ws: Number(m[3]) });
          wmicOk = false;
          psSample(pid).then(resolve);
        });
      return;
    } else {
      // BSD ps (macOS): %cpu is per-CPU (can exceed 100 on multicore), rss in KB
      execFile('ps', ['-p', String(pid), '-o', '%cpu=', '-o', 'rss='],
        { timeout: 8000 }, (e, out) => {
          const m = (out || '').trim().match(/([\d.]+)\s+(\d+)/);
          if (!m) return resolve(null);
          resolve({ cpuPct: Math.min(100, Math.max(0, parseFloat(m[1]) / CORES)), ws: Number(m[2]) * 1024 });
        });
    }
  });
}

async function doTick() {
  const st = servers.status();
  const t = { running: st, metrics: null };
  if (st.pid && st.state !== 'offline') {
    const s = await sampleProc(st.pid);
    if (s) {
      let cpuPct = s.cpuPct != null ? s.cpuPct : null;
      if (cpuPct == null && lastSample && lastSample.pid === st.pid) {
        const dt = (Date.now() - lastSample.at) / 1000;
        if (dt > 0) cpuPct = Math.min(100, Math.max(0, (s.cpuSec - lastSample.cpuSec) / dt / CORES * 100));
      }
      lastSample = { ...s, pid: st.pid, at: Date.now() };
      t.metrics = { cpuPct, memMb: Math.round(s.ws / 1024 / 1024) };
    }
    // Refresh the player list every ~60s (join/leave events cover the rest)
    if (st.state === 'online' && ++listCounter >= 30) {
      listCounter = 0;
      try { servers.command('list'); } catch {}
    }
    // Poll mspt for TPS on Paper every ~10s
    if (st.state === 'online' && st.cfg && st.cfg.type === 'paper' && ++msptCounter >= 5) {
      msptCounter = 0;
      try { servers.command('mspt'); } catch {}
    }
  }
  send('tick', t);
}

function startTick() {
  if (!tickTimer) tickTimer = setInterval(doTick, 2000);
}
function stopTick() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  lastSample = null;
  listCounter = 0;
  msptCounter = 0;
}

// ---------- Server event wiring ----------
servers.on('console', (d) => send('console', d));
servers.on('status', (d) => {
  send('server-status', { ...d, servers: servers.list() });
  if (d.state === 'offline') stopTick(); else startTick();
});
servers.on('ready', async ({ id }) => {
  const cfg = servers.get(id);
  send('console', { id, text: '[manager] Server is online. Making it publicly reachable...\n', isErr: false });
  const info = await makePublic(cfg.port);
  if (!info.public && !info.tunnel) {
    send('console', { id, text: '[network] Could not expose the server publicly. Friends on your Wi-Fi can still use the LAN address. Check the Network panel.\n', isErr: true });
  }
});
servers.on('stopped', () => { teardownPublic(); });

tunnels.on('log', ({ provider, text }) =>
  send('console', { id: null, text: `[tunnel:${provider}] ${text}`, isErr: false }));
tunnels.on('address', ({ address }) =>
  send('console', { id: null, text: `[network] Public tunnel address: ${address}\n`, isErr: false }));
tunnels.on('claim', ({ url }) => send('tunnel-claim', { url }));
tunnels.on('address', ({ provider, address }) => send('tunnel-status', tunnels.status()));
tunnels.on('link', (st) => {
  send('playit-link', st);
  if (st.status === 'done') startTunnelsPoll();
});

// Poll the playit account for tunnels so the Network panel can show each
// server's public address without the user pasting anything.
let tunnelsPoll = null;
let cachedTunnels = [];
async function refreshTunnels() {
  try { cachedTunnels = await tunnels.listTunnels(); }
  catch { /* keep last good list */ }
  send('playit-state', playitState());
  return cachedTunnels;
}
function playitState() {
  return { ...tunnels.linkStatus(), tunnels: cachedTunnels };
}
function startTunnelsPoll() {
  if (tunnelsPoll) return;
  tunnelsPoll = setInterval(() => {
    if (!tunnels.playitClaimed()) return;
    refreshTunnels();
  }, 12000);
  refreshTunnels();
}

tunnels.on('exit', async () => {
  send('tunnel-status', tunnels.status());
  if (tunnelRestarting || !currentNet || !currentNet.provider) return;
  const st = servers.status();
  if (!st || st.state === 'offline' || !currentNet.info.tunnel) return;
  // Tunnel died while the server is still online (pinggy sessions expire)
  tunnelRestarting = true;
  send('console', { id: null, text: '[network] Tunnel lost — reconnecting (the address may change)…\n', isErr: true });
  try {
    const t = await tunnels.start(currentNet.provider, currentNet.port, progress);
    currentNet.info.tunnel = t.address || null;
    send('network', { ...currentNet.info });
    send('console', { id: null, text: `[network] Tunnel restored${t.address ? ': ' + t.address : ''}\n`, isErr: false });
  } catch (e) {
    currentNet.info.tunnel = null;
    send('network', { ...currentNet.info });
    send('console', { id: null, text: `[network] Tunnel reconnect failed: ${e.message}\n`, isErr: true });
  } finally {
    tunnelRestarting = false;
  }
});

// ---------- Window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#0b0f14',
    title: 'Minecraft Server Manager',
    icon: path.join(DIRS.assets, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// Kill orphaned java servers left behind by a previous app instance
// (e.g. the app was force-closed while a server was running).
function reapOrphans() {
  const report = (e, out) => {
    const pids = (out || '').trim().split(/\r?\n/).filter(Boolean);
    if (pids.length) send('console', { id: null, text: `[manager] Killed ${pids.length} orphaned server process(es) from a previous session.\n`, isErr: false });
  };
  if (IS_WIN) {
    execFile('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='java.exe'" | Where-Object { $_.ExecutablePath -like '*MCServerManager*' -or $_.CommandLine -like '*MCServerManager*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }`],
      { timeout: 20000 }, report);
  } else {
    execFile('sh', ['-c',
      `pgrep -fl 'java' | grep 'MCServerManager' | awk '{print $1}' | xargs kill 2>/dev/null; pgrep -fl 'java' | grep -c 'MCServerManager' || true`],
      { timeout: 20000 }, (e, out) => {
        // count remaining is informational; report killed via a message instead
        const m = (out || '').trim().match(/^(\d+)/);
        if (m && Number(m[1]) === 0) { /* reaped or none existed */ }
        send('console', { id: null, text: `[manager] Cleaned up any orphaned server processes.\n`, isErr: false });
      });
  }
}

app.whenReady().then(() => {
  reapOrphans();
  if (tunnels.playitClaimed()) startTunnelsPoll();
  createWindow();
  if (servers.status().state !== 'offline') startTick();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  stopTick();
  servers.running && servers.running.proc && servers.running.proc.kill();
  teardownPublic();
  app.quit();
});

// ---------- IPC ----------
ipcMain.handle('state', async () => ({
  platform: process.platform,
  servers: servers.list(),
  running: servers.status(),
  settings: config.load(),
  lanIp: network.lanIp(),
  totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
  java: java.listInstalled(),
  upnp: network.upnpStatus(),
  tunnel: tunnels.status(),
  root: ROOT,
}));

ipcMain.handle('versions', async (_e, type) => versions.getVersions(type));
ipcMain.handle('public-ip', async () => network.publicIp());

ipcMain.handle('create-server', async (_e, cfg) => {
  const created = await servers.create(cfg, progress);
  config.save({ activeServerId: created.id });
  send('servers', servers.list());
  return created;
});

ipcMain.handle('update-server', async (_e, id, cfg) => {
  const updated = await servers.update(id, cfg);
  send('servers', servers.list());
  return updated;
});

ipcMain.handle('delete-server', async (_e, id) => {
  servers.delete(id);
  const s = config.load();
  if (s.activeServerId === id) config.save({ activeServerId: null });
  send('servers', servers.list());
});

ipcMain.handle('start-server', async (_e, id) => {
  const r = await servers.start(id, progress);
  config.save({ activeServerId: id });
  return r;
});

ipcMain.handle('stop-server', async (_e, id) => servers.stop(id));
ipcMain.handle('command', (_e, cmd) => servers.command(cmd));

ipcMain.handle('restart-server', async (_e, id) => {
  const st = servers.status();
  if (!st.id || st.state === 'offline') return servers.start(id, progress);
  await servers.stop(id);
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 45000);
    servers.once('stopped', () => { clearTimeout(t); resolve(); });
  });
  return servers.start(id, progress);
});

ipcMain.handle('save-settings', (_e, patch) => {
  const s = config.save(patch);
  if (patch.autoStart !== undefined) {
    app.setLoginItemSettings({ openAtLogin: !!patch.autoStart, args: app.isPackaged ? [] : [ROOT] });
  }
  return s;
});

ipcMain.handle('tunnel-start', async (_e, provider, port) => tunnels.start(provider, port, progress));
ipcMain.handle('tunnel-stop', async () => tunnels.stop());
ipcMain.handle('tunnel-status', async () => tunnels.status());
ipcMain.handle('playit-state', async () => playitState());
ipcMain.handle('playit-link-start', async () => tunnels.linkStart(progress));
ipcMain.handle('playit-link-cancel', async () => tunnels.linkCancel());
ipcMain.handle('playit-refresh', async () => refreshTunnels());

ipcMain.handle('upnp-map', async (_e, port) => {
  const r = await network.upnpMap(port);
  const ip = r.ok ? await network.publicIp() : null;
  return { ...r, publicIp: ip };
});
ipcMain.handle('upnp-unmap', async () => { await network.upnpUnmap(); return { ok: true }; });

ipcMain.handle('world-info', (_e, id) => servers.worldInfo(id));
ipcMain.handle('backup-world', async (_e, id) => {
  const r = await servers.backupWorld(id);
  send('console', { id, text: `[manager] World backed up to ${r.name}\n`, isErr: false });
  return r;
});
ipcMain.handle('reset-world', (_e, id) => { servers.resetWorld(id); return { ok: true }; });
ipcMain.handle('import-world', async (_e, id, srcPath) => {
  const r = await servers.importWorld(id, srcPath);
  send('console', { id, text: `[manager] Imported map "${r.name}" as the world.\n`, isErr: false });
  return r;
});

ipcMain.handle('pick-path', async (_e, opts) => {
  const r = await dialog.showOpenDialog(win, {
    title: (opts && opts.title) || 'Choose',
    properties: (opts && opts.properties) || ['openFile'],
    filters: (opts && opts.filters) || undefined,
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('open-path', (_e, which) => {
  const p = which === 'servers' ? DIRS.servers : ROOT;
  shell.openPath(p);
});
ipcMain.handle('open-url', (_e, url) => {
  if (/^https:\/\/([\w.-]+\.)?(playit\.gg|papermc\.io|minecraft\.net|aka\.ms)/.test(url)) shell.openExternal(url);
});

// Add a firewall rule for the java runtime.
// Windows: elevated netsh/PowerShell (one UAC prompt).
// macOS: Application Firewall via socketfilterfw (one GUI password prompt).
ipcMain.handle('firewall-allow', async () => {
  const javas = java.listInstalled().managed.map((r) => r.exe);
  const sys = java.systemJava();
  if (sys) javas.push(sys.exe);
  if (!javas.length) return { ok: false, error: 'No Java runtime installed yet — start a server once first.' };
  if (IS_WIN) {
    const rules = javas.map((j) =>
      `New-NetFirewallRule -DisplayName 'MCServerManager Java (${path.basename(path.dirname(path.dirname(j)))})' -Direction Inbound -Program '${j.replace(/'/g, "''")}' -Action Allow -Protocol TCP -ErrorAction SilentlyContinue`
    ).join('; ');
    return new Promise((resolve) => {
      const p = spawn('powershell', [
        '-NoProfile', '-Command',
        `Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-Command','${rules.replace(/'/g, "''")}'`,
      ], { stdio: 'ignore' });
      p.on('exit', () => resolve({ ok: true }));
      p.on('error', (e) => resolve({ ok: false, error: e.message }));
    });
  }
  // macOS
  const cmds = javas.map((j) => {
    const q = j.replace(/"/g, '\\"');
    return `/usr/libexec/ApplicationFirewall/socketfilterfw --add "${q}" ; /usr/libexec/ApplicationFirewall/socketfilterfw --unblockapp "${q}"`;
  }).join(' ; ');
  return new Promise((resolve) => {
    const p = spawn('osascript', [
      '-e', `do shell script "${cmds.replace(/"/g, '\\"')}" with administrator privileges`,
    ], { stdio: 'ignore' });
    p.on('exit', (code) => resolve({ ok: code === 0, error: code ? 'Cancelled or failed' : null }));
    p.on('error', (e) => resolve({ ok: false, error: e.message }));
  });
});
