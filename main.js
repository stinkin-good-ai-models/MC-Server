const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { ROOT, DIRS, IS_WIN, IS_MAC } = require('./core/paths');
const config = require('./core/config');
const servers = require('./core/server');
const versions = require('./core/versions');
const java = require('./core/java');
const network = require('./core/network');
const portmap = require('./core/portmap');
const presets = require('./core/presets');
const tunnels = require('./core/tunnel');
const updater = require('./core/updater');
const { downloadFile } = require('./core/download');

let win = null;

// This is a form/dashboard UI — software rendering is plenty and skips the
// GPU process entirely. Media features, background networking, component
// updates and sync are never used here, so they're switched off.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'MediaRouter,GlobalMediaControls,HardwareMediaKeyHandling,AudioServiceOutOfProcess');
for (const sw of ['disable-background-networking', 'disable-component-update', 'disable-sync', 'no-pings', 'disable-breakpad']) {
  app.commandLine.appendSwitch(sw);
}
// Hard ceiling on JS heap growth so the UI process can never balloon.
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=192');

const isVisible = () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function progress(phase, downloaded, total) {
  send('progress', { phase, downloaded, total });
}

// ---------- Public exposure: automatic direct port-forwarding ----------
// UPnP / NAT-PMP talks to YOUR router only — no third-party relay, so latency
// is a direct player->PC path. A tunnel is used only if the user opted in.
// currentNet tracks the live exposure while a server runs so it can be renewed.
let currentNet = null; // { port, provider, info }
let keepAlive = null;
let pendingMap = null; // mapping started while the server is still booting
let tunnelRestarting = false;

const CGNAT_HELP = 'Your provider shares one public address between many customers (CGNAT) or a second router sits in front of yours, so friends cannot reach you directly. '
  + 'Fixes that keep full speed: ask your provider for a public IPv4 address (often free), or put the router in front into bridge mode. '
  + 'A tunnel is available as an opt-in in the Network panel, but it adds latency.';

function armKeepAlive(port) {
  clearInterval(keepAlive);
  keepAlive = setInterval(async () => {
    const st = servers.status();
    if (!st || st.state === 'offline') return;
    const r = await portmap.map(port); // idempotent: renews the lease, re-discovers a rebooted router
    if (!r.ok) { send('console', { id: null, text: `[network] Port-forward renewal failed: ${r.error}\n`, isErr: true }); return; }
    if (currentNet && r.externalIp && portmap.isPublicIPv4(r.externalIp)) {
      const addr = `${r.externalIp}:${r.externalPort || port}`;
      if (currentNet.info.public !== addr) {
        currentNet.info.public = addr;
        currentNet.info.warning = null;
        send('network', { ...currentNet.info });
        send('console', { id: null, text: `[network] Your public address changed — it is now ${addr}\n`, isErr: false });
      }
    }
  }, 10 * 60 * 1000);
  if (keepAlive.unref) keepAlive.unref();
}

async function describeReachability(info, r, port) {
  let ip = r.externalIp;
  if (!ip) ip = await network.publicIp(); // router wouldn't say — fall back to an external lookup
  const extPort = r.externalPort || port;
  if (ip && portmap.isPublicIPv4(ip)) {
    info.public = `${ip}:${extPort}`;
    portmap.probe(ip, extPort).then((ok) => {
      if (ok && currentNet && currentNet.info === info) { info.reachable = true; send('network', { ...info }); }
    });
  } else if (ip) {
    info.warning = `Your router's internet address is ${ip}, which is not a public address. ${CGNAT_HELP}`;
  } else {
    info.warning = 'The port is forwarded, but your public address could not be determined (no internet?).';
  }
}

async function makePublic(port) {
  const settings = config.load();
  const info = { lan: `${network.lanIp()}:${port}`, public: null, tunnel: null, upnp: null, method: null, warning: null, reachable: null };
  currentNet = { port, provider: null, info };

  if (settings.upnpEnabled !== false) {
    const r = await (pendingMap && pendingMap.port === port ? pendingMap.promise : portmap.map(port));
    pendingMap = null;
    info.upnp = r;
    if (r.ok) {
      info.method = r.method;
      armKeepAlive(port);
      await describeReachability(info, r, port);
      if (info.public) send('console', { id: null, text: `[network] Port ${port} forwarded automatically (${r.method === 'upnp' ? 'UPnP' : 'NAT-PMP'}${r.router ? ' on ' + r.router : ''}). Public address: ${info.public}\n`, isErr: false });
      send('network', { ...info });
      if (info.public) return info;
    } else {
      info.warning = r.error;
    }
  } else {
    info.upnp = { ok: false, error: 'Disabled in settings' };
  }

  // Tunnel fallback — strictly opt-in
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
  clearInterval(keepAlive);
  keepAlive = null;
  currentNet = null;
  if (pendingMap) { const p = pendingMap.promise; pendingMap = null; await p.catch(() => {}); }
  await portmap.unmapAll();
  tunnels.stop();
  send('network', { lan: null, public: null, tunnel: null, upnp: { mapped: false } });
}

// ---------- Live metrics (CPU/RAM of the java process) ----------
let tickTimer = null;
let lastSample = null;
let listCounter = 0;
let msptCounter = 0;
const CORES = os.cpus().length;

// Windows: wmic (fast, 100ns CPU precision) -> tasklist (present everywhere,
// incl. Windows 11 24H2+ where wmic was removed) -> PowerShell (last resort,
// heavy). The first sampler that works is kept for the rest of the session.
const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 8000, windowsHide: true }, (e, out) => resolve(e ? '' : String(out)));
});

const winSamplers = {
  async wmic(pid) {
    const out = await run('wmic', ['process', 'where', `processid=${pid}`, 'get', 'KernelModeTime,UserModeTime,WorkingSetSize', '/FORMAT:CSV']);
    const line = out.trim().split(/\r?\n/).filter(Boolean).pop();
    const m = line && line.match(/,(\d+),(\d+),(\d+)\s*$/); // Node,Kernel,User,WorkingSet (times in 100ns)
    return m ? { cpuSec: (Number(m[1]) + Number(m[2])) / 1e7, ws: Number(m[3]) } : null;
  },
  async tasklist(pid) {
    const out = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH', '/V']);
    const cols = ((out.trim().split(/\r?\n/)[0] || '').match(/"([^"]*)"/g) || []).map((s) => s.slice(1, -1));
    if (cols.length < 8 || cols[1] !== String(pid)) return null;
    const t = cols[7].split(':').map(Number); // h:mm:ss CPU time (1s resolution)
    if (t.length !== 3 || t.some(Number.isNaN)) return null;
    return { cpuSec: t[0] * 3600 + t[1] * 60 + t[2], ws: Number(cols[4].replace(/\D/g, '')) * 1024, coarse: true };
  },
  async ps(pid) {
    const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { "$($p.CPU) $($p.WorkingSet64)" }`]);
    const m = out.trim().match(/([\d.]+)\s+(\d+)/);
    return m ? { cpuSec: parseFloat(m[1]), ws: Number(m[2]) } : null;
  },
};
const winOrder = ['wmic', 'tasklist', 'ps'];
let winMode = 0;

async function sampleProc(pid) {
  if (!IS_WIN) {
    // BSD ps (macOS): %cpu is per-CPU (can exceed 100 on multicore), rss in KB
    const out = await run('ps', ['-p', String(pid), '-o', '%cpu=', '-o', 'rss=']);
    const m = out.trim().match(/([\d.]+)\s+(\d+)/);
    return m ? { cpuPct: Math.min(100, Math.max(0, parseFloat(m[1]) / CORES)), ws: Number(m[2]) * 1024 } : null;
  }
  while (winMode < winOrder.length) {
    const s = await winSamplers[winOrder[winMode]](pid);
    if (s) return s;
    if (!servers.status().pid) return null;       // process simply gone — not a sampler failure
    winMode++;                                      // sampler unavailable here -> fall to the next one
  }
  return null;
}

// CPU% over a short rolling window (smoother than a single 3s delta, and it makes
// the 1-second-resolution tasklist numbers usable).
let cpuWindow = [];
function cpuFromWindow(s) {
  const now = Date.now();
  cpuWindow.push({ at: now, cpuSec: s.cpuSec });
  const span = s.coarse ? 12000 : 6000;
  while (cpuWindow.length > 2 && now - cpuWindow[1].at >= span) cpuWindow.shift();
  const first = cpuWindow[0];
  const dt = (now - first.at) / 1000;
  if (cpuWindow.length < 2 || dt < 2) return null;
  return Math.min(100, Math.max(0, (s.cpuSec - first.cpuSec) / dt / CORES * 100));
}

const TICK_MS = 3000;
let tickBusy = false;

async function doTick() {
  if (tickBusy) return;
  tickBusy = true;
  try {
    const st = servers.status();
    const t = { running: st, metrics: null };
    if (st.pid && st.state !== 'offline') {
      // Nothing to draw while minimised/hidden -> don't even spawn the probe.
      if (isVisible()) {
        const s = await sampleProc(st.pid);
        if (s) {
          if (lastSample && lastSample.pid !== st.pid) cpuWindow = [];
          const cpuPct = s.cpuPct != null ? s.cpuPct : cpuFromWindow(s);
          lastSample = { pid: st.pid };
          t.metrics = { cpuPct, memMb: Math.round(s.ws / 1024 / 1024) };
        }
      } else {
        cpuWindow = [];
      }
      // Refresh the player list every ~60s (join/leave events cover the rest)
      if (st.state === 'online' && ++listCounter >= 20) {
        listCounter = 0;
        try { servers.command('list'); } catch {}
      }
      // Poll mspt for TPS on Paper every ~9s
      if (st.state === 'online' && st.cfg && st.cfg.type === 'paper' && ++msptCounter >= 3) {
        msptCounter = 0;
        try { servers.command('mspt'); } catch {}
      }
    }
    if (isVisible()) send('tick', t);
  } finally {
    tickBusy = false;
  }
}

function startTick() {
  if (!tickTimer) tickTimer = setInterval(doTick, TICK_MS);
}
function stopTick() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  lastSample = null;
  cpuWindow = [];
  listCounter = 0;
  msptCounter = 0;
}

// ---------- Server event wiring ----------
servers.on('console', (d) => send('console', d));
servers.on('status', (d) => {
  send('server-status', { ...d, servers: servers.list() });
  if (d.state === 'offline') stopTick(); else startTick();
  // Routers can be slow (~2s per command) — start forwarding while the server is still booting
  if (d.state === 'starting' && config.load().upnpEnabled !== false) {
    const port = servers.running && servers.running.cfg && servers.running.cfg.port;
    if (port) pendingMap = { port, promise: portmap.map(port).catch((e) => ({ ok: false, error: e.message })) };
  }
});
servers.on('ready', async ({ id }) => {
  const cfg = servers.get(id);
  send('console', { id, text: '[manager] Server is online. Making it reachable from the internet…\n', isErr: false });
  const info = await makePublic(cfg.port);
  if (!info.public && !info.tunnel) {
    send('console', { id, text: `[network] ${info.warning || 'Could not expose the server publicly.'} Friends on your Wi-Fi can still use the LAN address.\n`, isErr: true });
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
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  win.setMenuBarVisibility(false);

  // The UI is a single local page: never navigate away, never open windows,
  // never grant camera/mic/geolocation/etc.
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-attach-webview', (e) => e.preventDefault());
  wc.session.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  wc.session.setPermissionCheckHandler(() => false);

  // Closing the window with a live server must save the world first.
  win.on('close', (e) => {
    if (!quitting && servers.running) {
      e.preventDefault();
      send('console', { id: null, text: '[manager] Saving the world and shutting down safely…\n', isErr: false });
      win.setTitle('Minecraft Server Manager — saving world…');
      app.quit();
    }
  });
  win.on('restore', () => doTick());
  win.on('show', () => doTick());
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

  // A crash can leave a port forwarded on the router — remove our own leftovers.
  if (config.load().upnpEnabled !== false) {
    setTimeout(async () => {
      if (servers.running) return;
      const n = await portmap.cleanupStale(servers.list().map((s) => s.port));
      if (n) send('console', { id: null, text: `[network] Removed ${n} leftover port-forward(s) from a previous session.\n`, isErr: false });
    }, 8000).unref();
  }

  // Daily upkeep: look for a newer app release on GitHub and a newer
  // Minecraft release for each server (the app stays open — it just notifies
  // or pre-downloads so nothing has to be closed "when needed").
  const dailyCheck = async () => {
    if (config.load().appAutoUpdate !== false) await checkAppUpdate(false);
    try { await servers.checkUpdates(); } catch {}
  };
  setTimeout(dailyCheck, 30000).unref();
  setInterval(dailyCheck, 24 * 3600 * 1000).unref();
});

app.on('window-all-closed', () => app.quit());

// ---------- App self-update ----------
const APP_VERSION = require('./package.json').version;
let pendingUpdate = null; // { tag, url, name, size, path? }

async function checkAppUpdate(manual) {
  let r;
  try {
    r = await updater.check(APP_VERSION);
  } catch (e) {
    r = { error: e.message };
  }
  if (r.error) {
    if (manual) send('console', { id: null, text: `[update] Update check failed: ${r.error}\n`, isErr: true });
    return r;
  }
  if (!r.update) {
    if (manual) send('console', { id: null, text: `[update] You're on the latest version (v${APP_VERSION}).\n`, isErr: false });
    return r;
  }
  if (pendingUpdate && pendingUpdate.tag === r.tag) return r; // already known
  pendingUpdate = r;
  send('console', { id: null, text: `[update] New version ${r.tag} available — Settings → About → "Get update".\n`, isErr: false });
  send('update-available', { tag: r.tag, name: r.name, size: r.size, downloaded: false });
  return r;
}

async function applyUpdate() {
  if (!pendingUpdate || !pendingUpdate.path) throw new Error('No update downloaded yet');
  if (!app.isPackaged) throw new Error('Updates only apply to installed builds');
  if (IS_WIN) {
    // The installer can't overwrite a running exe: spawn a watcher that waits
    // for this process to exit, then silently installs + relaunches (the
    // installer itself starts the new version at the end).
    spawn('cmd', ['/c', `for /l %i in (1,1,120) do @(tasklist /FI "IMAGENAME eq Minecraft Server Manager.exe" | find /i "Minecraft" >nul && timeout /t 2 /nobreak >nul) & "${pendingUpdate.path}" /S`], { detached: true, stdio: 'ignore', shell: false }).unref();
    setTimeout(() => app.quit(), 300);
    return { ok: true };
  }
  if (IS_MAC) {
    // Swap the running .app bundle for the new one, then relaunch.
    const exe = app.getPath('exe'); // …/X.app/Contents/MacOS/X
    const bundle = path.resolve(exe, '..', '..', '..');
    if (!bundle.endsWith('.app')) throw new Error('Not running from an .app bundle');
    const stage = path.join(os.tmpdir(), `mcsm-update-${Date.now()}`);
    fs.mkdirSync(stage, { recursive: true });
    execFile('tar', ['-xzf', pendingUpdate.path, '-C', stage], () => {
      try {
        const newApp = fs.readdirSync(stage).find((d) => d.endsWith('.app'));
        if (!newApp) throw new Error('Archive has no .app');
        const backup = bundle + '.prev';
        fs.rmSync(backup, { recursive: true, force: true });
        fs.renameSync(bundle, backup);
        fs.renameSync(path.join(stage, newApp), bundle);
        app.relaunch();
        app.exit(0);
      } catch (e) {
        send('console', { id: null, text: `[update] Install failed: ${e.message}\n`, isErr: true });
      }
    });
    return { ok: true };
  }
  throw new Error('Unsupported platform');
}

// Quit = stop the server cleanly (so the world is saved), then close the router
// port and any tunnel. Hard-kill only as a last resort.
let quitting = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function gracefulShutdown() {
  stopTick();
  const r = servers.running;
  if (r) {
    const stopped = new Promise((res) => servers.once('stopped', res));
    try { await servers.stop(r.id); } catch {}
    await Promise.race([stopped, sleep(40000)]);
    if (servers.running && servers.running.proc) { try { servers.running.proc.kill(); } catch {} }
  }
  await Promise.race([teardownPublic(), sleep(8000)]);
  try { tunnels.stop(); } catch {}
}
app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  gracefulShutdown().finally(() => app.exit(0));
});

// ---------- IPC ----------
ipcMain.handle('state', async () => ({
  platform: process.platform,
  servers: servers.list(),
  running: servers.status(),
  settings: config.load(),
  presets: presets.forRenderer(config.load()),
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

ipcMain.handle('save-settings', (_e, rawPatch) => {
  const patch = presets.sanitizePatch(rawPatch); // whitelisted keys, validated values
  const s = config.save(patch);
  if (patch.autoStart !== undefined) {
    app.setLoginItemSettings({ openAtLogin: !!patch.autoStart, args: app.isPackaged ? [] : [ROOT] });
  }
  return { ...s, presets: presets.forRenderer(s) };
});

ipcMain.handle('tunnel-start', async (_e, provider, port) => tunnels.start(provider, port, progress));
ipcMain.handle('tunnel-stop', async () => tunnels.stop());
ipcMain.handle('tunnel-status', async () => tunnels.status());
ipcMain.handle('playit-state', async () => playitState());
ipcMain.handle('playit-link-start', async () => tunnels.linkStart(progress));
ipcMain.handle('playit-link-cancel', async () => tunnels.linkCancel());
ipcMain.handle('playit-refresh', async () => refreshTunnels());

ipcMain.handle('upnp-map', async (_e, port) => {
  const r = await network.upnpMap(Number(port));
  if (!r.ok) return r;
  const ip = r.externalIp || await network.publicIp();
  const direct = !!ip && portmap.isPublicIPv4(ip);
  return { ...r, publicIp: ip, direct, warning: direct ? null : (ip ? `Your router's internet address is ${ip}, which is not a public address. ${CGNAT_HELP}` : null) };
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
const OPEN_HOSTS = ['playit.gg', 'papermc.io', 'minecraft.net', 'aka.ms'];
ipcMain.handle('open-url', (_e, url) => {
  let u;
  try { u = new URL(String(url)); } catch { return; }
  // exact host or a real subdomain — "playit.gg.evil.com" must not pass
  if (u.protocol === 'https:' && !u.username && !u.password
    && OPEN_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) shell.openExternal(u.href);
});

// Add a firewall rule for the java runtime.
// Windows: elevated netsh/PowerShell (one UAC prompt).
// macOS: Application Firewall via socketfilterfw (one GUI password prompt).
ipcMain.handle('update-check', async () => checkAppUpdate(true));
ipcMain.handle('update-download', async () => {
  if (!pendingUpdate || !pendingUpdate.url) throw new Error('No update available');
  if (pendingUpdate.path) return { ok: true, tag: pendingUpdate.tag };
  const dest = path.join(os.tmpdir(), pendingUpdate.name);
  await downloadFile(pendingUpdate.url, dest, (d, t) => progress('app-update', d, t));
  pendingUpdate.path = dest;
  send('update-available', { tag: pendingUpdate.tag, name: pendingUpdate.name, size: pendingUpdate.size, downloaded: true });
  send('console', { id: null, text: `[update] ${pendingUpdate.tag} downloaded — click "Restart & update" to apply.\n`, isErr: false });
  return { ok: true, tag: pendingUpdate.tag };
});
ipcMain.handle('update-apply', async () => applyUpdate());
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
