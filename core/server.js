const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { DIRS } = require('./paths');
const { downloadFile } = require('./download');
const { getJarInfo, latestRelease } = require('./versions');
const { ensureJava } = require('./java');

const DEFAULT_PROPERTIES = {
  gamemode: 'survival',
  difficulty: 'normal',
  'max-players': '20',
  pvp: 'true',
  'online-mode': 'true',
  motd: 'A Minecraft Server',
  'view-distance': '10',
  'simulation-distance': '10',
  'spawn-protection': '16',
  'level-seed': '',
  'white-list': 'false',
  'enforce-whitelist': 'false',
  'allow-flight': 'false',
  'spawn-monsters': 'true',
  'spawn-animals': 'true',
  'generate-structures': 'true',
  'max-world-size': '29999984',
};

function extractZip(archive, destDir) {
  try {
    execFileSync('tar', ['-xf', archive, '-C', destDir], { timeout: 300000 });
    return;
  } catch {}
  if (process.platform === 'win32') {
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ], { timeout: 600000 });
  } else {
    execFileSync('unzip', ['-o', archive, '-d', destDir], { timeout: 300000 });
  }
}

// Locate the directory containing level.dat inside an extracted map.
function findWorldRoot(root) {
  if (fs.existsSync(path.join(root, 'level.dat'))) return root;
  const dirs = fs.readdirSync(root)
    .map((e) => path.join(root, e))
    .filter((p) => { try { return fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'level.dat')); } catch { return false; } });
  if (!dirs.length) return null;
  // Prefer a folder that actually has region data
  return dirs.find((d) => fs.existsSync(path.join(d, 'region'))) || dirs[0];
}

function slugify(name) {
  const s = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'server';
}

function propValue(v) {
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}

function writeProperties(dir, cfg) {
  const props = { ...DEFAULT_PROPERTIES, 'server-port': cfg.port };
  const map = {
    gamemode: cfg.gamemode,
    difficulty: cfg.difficulty,
    'max-players': cfg.maxPlayers,
    pvp: cfg.pvp,
    'online-mode': cfg.onlineMode,
    motd: cfg.motd,
    'view-distance': cfg.viewDistance,
    'simulation-distance': cfg.simulationDistance,
    'spawn-protection': cfg.spawnProtection,
    'level-seed': cfg.seed,
    'white-list': cfg.whitelist,
    'enforce-whitelist': cfg.whitelist,
  };
  for (const [k, v] of Object.entries(map)) {
    if (v !== undefined && v !== null && v !== '') props[k] = v;
  }
  const body = '#Minecraft server properties\n' +
    Object.entries(props).map(([k, v]) => `${k}=${propValue(v)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, 'server.properties'), body);
}

class ServerManager extends EventEmitter {
  constructor() {
    super();
    this.running = null; // { id, proc, startedAt, players:Set }
  }

  list() {
    const out = [];
    for (const entry of fs.readdirSync(DIRS.servers)) {
      const cfgPath = path.join(DIRS.servers, entry, 'server.json');
      try {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        out.push({
          ...cfg,
          status: this.running && this.running.id === cfg.id ? this.running.state : 'offline',
        });
      } catch {}
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id) {
    const cfgPath = path.join(DIRS.servers, id, 'server.json');
    if (!fs.existsSync(cfgPath)) return null;
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  }

  dir(id) { return path.join(DIRS.servers, id); }

  async create(cfg, onProgress) {
    const id = slugify(cfg.name);
    if (this.get(id)) throw new Error(`A server named "${cfg.name}" already exists`);
    const dir = this.dir(id);
    fs.mkdirSync(dir, { recursive: true });

    onProgress && onProgress('fetch-info', 0, null);
    const jar = await getJarInfo(cfg.type, cfg.version);
    const jarPath = path.join(dir, 'server.jar');

    await downloadFile(jar.url, jarPath, (d, t) => onProgress && onProgress('download-jar', d, t));

    const full = {
      id,
      name: cfg.name,
      type: cfg.type,
      version: cfg.version,
      jarVersion: cfg.version,   // which MC version server.jar actually is
      autoUpdate: cfg.autoUpdate !== false,
      build: jar.build || null,
      javaMajor: jar.javaMajor || null,
      port: Number(cfg.port) || 25565,
      ramMb: Number(cfg.ramMb) || 4096,
      gamemode: cfg.gamemode || 'survival',
      difficulty: cfg.difficulty || 'normal',
      maxPlayers: Number(cfg.maxPlayers) || 20,
      pvp: cfg.pvp !== false,
      onlineMode: cfg.onlineMode !== false,
      motd: cfg.motd || 'A Minecraft Server',
      viewDistance: Number(cfg.viewDistance) || 10,
      simulationDistance: Number(cfg.simulationDistance) || 10,
      spawnProtection: Number(cfg.spawnProtection) ?? 16,
      seed: cfg.seed || '',
      whitelist: !!cfg.whitelist,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify(full, null, 2));
    fs.writeFileSync(path.join(dir, 'eula.txt'),
      `#By changing the setting below to TRUE you are indicating your agreement to our EULA (https://aka.ms/MinecraftEULA).\neula=true\n`);
    writeProperties(dir, full);
    onProgress && onProgress('done', 1, 1);
    return full;
  }

  async update(id, cfg) {
    const existing = this.get(id);
    if (!existing) throw new Error('Server not found');
    if (this.running && this.running.id === id) throw new Error('Stop the server before editing it');
    const full = {
      ...existing,
      name: cfg.name ?? existing.name,
      version: cfg.version || existing.version,
      autoUpdate: cfg.autoUpdate !== undefined ? !!cfg.autoUpdate : existing.autoUpdate !== false,
      port: Number(cfg.port) || existing.port,
      ramMb: Number(cfg.ramMb) || existing.ramMb,
      gamemode: cfg.gamemode || existing.gamemode,
      difficulty: cfg.difficulty || existing.difficulty,
      maxPlayers: Number(cfg.maxPlayers) || existing.maxPlayers,
      pvp: cfg.pvp !== undefined ? cfg.pvp : existing.pvp,
      onlineMode: cfg.onlineMode !== undefined ? cfg.onlineMode : existing.onlineMode,
      motd: cfg.motd ?? existing.motd,
      viewDistance: Number(cfg.viewDistance) || existing.viewDistance,
      simulationDistance: cfg.simulationDistance !== undefined ? Number(cfg.simulationDistance) : existing.simulationDistance,
      spawnProtection: cfg.spawnProtection !== undefined ? Number(cfg.spawnProtection) : existing.spawnProtection,
      seed: cfg.seed !== undefined ? cfg.seed : existing.seed,
      whitelist: cfg.whitelist !== undefined ? !!cfg.whitelist : existing.whitelist,
    };
    fs.writeFileSync(path.join(this.dir(id), 'server.json'), JSON.stringify(full, null, 2));
    writeProperties(this.dir(id), full);
    return full;
  }

  delete(id) {
    if (this.running && this.running.id === id) throw new Error('Stop the server first');
    fs.rmSync(this.dir(id), { recursive: true, force: true });
  }

  // Operator names from ops.json — used to badge ops in the player list.
  opNames(id) {
    try {
      const ops = JSON.parse(fs.readFileSync(path.join(this.dir(id), 'ops.json'), 'utf8'));
      return new Set((Array.isArray(ops) ? ops : []).map((o) => o.name));
    } catch { return new Set(); }
  }

  // ---------- worlds ----------
  worldInfo(id) {
    const dir = this.dir(id);
    const cfg = this.get(id) || {};
    const exists = fs.existsSync(path.join(dir, 'world', 'level.dat'));
    return {
      exists,
      source: cfg.worldSource || null,
      backups: fs.readdirSync(dir).filter((d) => d.startsWith('world-backup-')),
    };
  }

  // Snapshot the world into world-backup-<timestamp>. If the server is
  // running we flush chunks to disk first so the copy is consistent.
  async backupWorld(id) {
    const dir = this.dir(id);
    const src = path.join(dir, 'world');
    if (!fs.existsSync(path.join(src, 'level.dat'))) throw new Error('No world to back up yet');
    if (this.running && this.running.id === id) {
      try { this.running.proc.stdin.write('save-all flush\n'); } catch {}
      await new Promise((r) => setTimeout(r, 4000));
    }
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    await fsp.cp(src, path.join(dir, 'world-backup-' + stamp), { recursive: true });
    return { name: 'world-backup-' + stamp };
  }

  resetWorld(id) {
    if (this.running && this.running.id === id) throw new Error('Stop the server first');
    const dir = this.dir(id);
    for (const w of ['world', 'world_nether', 'world_the_end']) {
      fs.rmSync(path.join(dir, w), { recursive: true, force: true });
    }
    const cfg = this.get(id);
    if (cfg) {
      cfg.worldSource = null;
      fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify(cfg, null, 2));
    }
  }

  // Import a downloaded map: a .zip or a folder containing level.dat.
  // Existing world is moved aside to world-backup-<timestamp> first.
  async importWorld(id, srcPath) {
    if (this.running && this.running.id === id) throw new Error('Stop the server first');
    const cfg = this.get(id);
    if (!cfg) throw new Error('Server not found');
    if (!fs.existsSync(srcPath)) throw new Error('File not found: ' + srcPath);

    const dir = this.dir(id);
    let worldSrc = null;
    let cleanup = null;

    if (fs.statSync(srcPath).isDirectory()) {
      if (!fs.existsSync(path.join(srcPath, 'level.dat'))) {
        throw new Error('That folder is not a Minecraft world — no level.dat inside');
      }
      worldSrc = srcPath;
    } else {
      if (!/\.zip$/i.test(srcPath)) throw new Error('Pick a .zip file or a world folder');
      cleanup = path.join(DIRS.downloads, 'import-' + Date.now());
      fs.mkdirSync(cleanup, { recursive: true });
      extractZip(srcPath, cleanup);
      worldSrc = findWorldRoot(cleanup);
      if (!worldSrc) throw new Error('No Minecraft world found inside that zip (missing level.dat)');
    }

    // Move the current world aside rather than deleting it
    const dest = path.join(dir, 'world');
    if (fs.existsSync(path.join(dest, 'level.dat'))) {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      fs.renameSync(dest, path.join(dir, 'world-backup-' + stamp));
    }

    await fsp.cp(worldSrc, dest, { recursive: true });
    if (cleanup) fs.rmSync(cleanup, { recursive: true, force: true });

    cfg.worldSource = worldSrc === srcPath
      ? path.basename(srcPath)
      : worldSrc === cleanup
        ? path.basename(srcPath, '.zip')
        : path.basename(worldSrc);
    fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify(cfg, null, 2));
    return { name: cfg.worldSource };
  }

  async start(id, onProgress) {
    if (this.running) throw new Error('A server is already running. Stop it first.');
    const cfg = this.get(id);
    if (!cfg) throw new Error('Server not found');
    const dir = this.dir(id);
    const jarPath = path.join(dir, 'server.jar');

    // --- Keep server.jar in sync with the wanted MC version ---
    // Auto-update: resolve the newest release with a downloadable jar for this
    // type (for Paper that's the newest version Paper actually ships builds
    // for — which may lag Mojang's release, and that's the correct choice).
    let wanted = cfg.version;
    if (cfg.autoUpdate !== false) {
      try {
        const latest = await latestRelease(cfg.type);
        if (latest) wanted = latest;
      } catch (e) {
        this.emit('console', { id, text: `[manager] Couldn't check for MC updates (${e.message}) — staying on ${cfg.version}.\n`, isErr: true });
      }
    }
    if (!fs.existsSync(jarPath) || wanted !== cfg.jarVersion) {
      try {
        onProgress && onProgress('fetch-info', 0, null);
        const jar = await getJarInfo(cfg.type, wanted);
        if (wanted !== cfg.version || wanted !== cfg.jarVersion) {
          this.emit('console', { id, text: `[manager] Updating to ${cfg.type === 'paper' ? 'Paper' : 'Vanilla'} ${wanted}${jar.build ? ` (build ${jar.build})` : ''}…\n`, isErr: false });
        } else {
          this.emit('console', { id, text: `[manager] server.jar missing — downloading ${wanted}…\n`, isErr: false });
        }
        await downloadFile(jar.url, jarPath, (d, t) => onProgress && onProgress('download-jar', d, t));
        cfg.version = wanted;
        cfg.jarVersion = wanted;
        cfg.build = jar.build || null;
        cfg.javaMajor = jar.javaMajor || cfg.javaMajor;
        fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify(cfg, null, 2));
      } catch (e) {
        if (!fs.existsSync(jarPath)) throw e; // no usable jar at all
        this.emit('console', { id, text: `[manager] Update to ${wanted} failed (${e.message}) — keeping ${cfg.jarVersion}.\n`, isErr: true });
      }
    }

    const java = await ensureJava(cfg.version, cfg.javaMajor, (phase, d, t) => onProgress && onProgress(phase, d, t));

    const ram = Math.max(512, Number(cfg.ramMb) || 4096);
    // On big heaps (8+ GB) generational ZGC (Java 21+) gives sub-millisecond GC
    // pauses — no periodic lag spikes at all. Below that, Aikar's tuned G1GC
    // stays the most efficient collector per GB of heap.
    const useZgc = ram >= 8192 && (java.major || 0) >= 21;
    const args = useZgc ? [
      `-Xms${ram}M`, `-Xmx${ram}M`,
      '-XX:+UseZGC', '-XX:+ZGenerational',
      '-XX:+AlwaysPreTouch',        // commit the whole heap at startup → no allocation hitches mid-game
      '-XX:+PerfDisableSharedMem',
      '-Dfile.encoding=UTF-8',
      '-jar', jarPath, 'nogui',
    ] : [
      `-Xms${ram}M`, `-Xmx${ram}M`,
      '-XX:+UseG1GC', '-XX:+ParallelRefProcEnabled', '-XX:MaxGCPauseMillis=200',
      '-XX:+UnlockExperimentalVMOptions', '-XX:+DisableExplicitGC', '-XX:+UseStringDeduplication',
      '-XX:G1NewSizePercent=30', '-XX:G1MaxNewSizePercent=40', '-XX:G1HeapRegionSize=8M',
      '-XX:G1ReservePercent=20', '-XX:G1MixedGCCountTarget=4', '-XX:InitiatingHeapOccupancyPercent=15',
      '-XX:G1MixedGCLiveThresholdPercent=90', '-XX:G1RSetUpdatingPauseTimePercent=5',
      '-XX:SurvivorRatio=32', '-XX:+PerfDisableSharedMem', '-XX:MaxTenuringThreshold=1',
      '-Dusing.aikars.flags=https://mcflags.emc.gs', '-Daikars.new.flags=true',
      '-Dfile.encoding=UTF-8',
      '-jar', jarPath, 'nogui',
    ];

    const proc = spawn(java.exe, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
    this.emit('console', { id, text: `[manager] Starting Java ${java.major || '?'} — ${(ram / 1024).toFixed(0)} GB heap, ${useZgc ? 'ZGC (spike-free GC)' : 'G1GC (Aikar-tuned)'}\n`, isErr: false });
    this.running = {
      id, proc, cfg, java,
      state: 'starting',
      startedAt: Date.now(),
      players: new Set(),
      buffer: '',
    };
    this.emit('status', { id, state: 'starting' });

    const onData = (chunk, isErr) => {
      const text = chunk.toString();
      this.emit('console', { id, text, isErr });
      this._parse(text);
    };
    proc.stdout.on('data', (c) => onData(c, false));
    proc.stderr.on('data', (c) => onData(c, true));

    proc.on('exit', (code) => {
      const r = this.running;
      this.running = null;
      this.emit('status', { id, state: 'offline', code });
      this.emit('stopped', { id, code });
    });
    proc.on('error', (err) => {
      this.emit('console', { id, text: `Failed to start Java: ${err.message}\n`, isErr: true });
    });

    return { java: java.exe };
  }

  _parse(text) {
    const r = this.running;
    if (!r) return;
    r.buffer = (r.buffer + text).slice(-20000);

    if (r.state === 'starting' && /Done \([\d.]+s\)! For help/.test(text)) {
      r.state = 'online';
      this.emit('status', { id: r.id, state: 'online' });
      this.emit('ready', { id: r.id });
    }
    if (/Stopping the server|Stopping server/.test(text)) {
      r.state = 'stopping';
      this.emit('status', { id: r.id, state: 'stopping' });
    }
    for (const m of text.matchAll(/(\w{3,16}) joined the game/g)) r.players.add(m[1]);
    for (const m of text.matchAll(/(\w{3,16}) left the game/g)) r.players.delete(m[1]);
    const list = text.match(/There are (\d+) of a max of (\d+) players online:? ?(.*)/);
    if (list) {
      const names = list[3] ? list[3].split(',').map((s) => s.trim()).filter(Boolean) : [];
      r.players = new Set(names);
    }
    // Paper /mspt: "Server tick times (avg/min/max) from last 5s, 10s, 1m:"
    // followed by "? a/b/c, a/b/c, a/b/c" — third triple's avg = 1m mspt.
    // Match the rolling buffer so chunk boundaries can't split the pair.
    const matches = [...r.buffer.matchAll(
      /tick times[^\n]*\r?\n[^\n]*?[\d.]+\/[\d.]+\/[\d.]+,\s*[\d.]+\/[\d.]+\/[\d.]+,\s*([\d.]+)\//g)];
    if (matches.length) r.lastMspt = parseFloat(matches[matches.length - 1][1]);
  }

  async stop(id) {
    const r = this.running;
    if (!r || r.id !== id) return;
    try { r.proc.stdin.write('stop\n'); } catch {}
    // Force kill if it doesn't exit within 30s
    const proc = r.proc;
    setTimeout(() => { if (!proc.killed && proc.exitCode === null) proc.kill(); }, 30000).unref();
  }

  command(cmd) {
    const r = this.running;
    if (!r) throw new Error('No server is running');
    r.proc.stdin.write(cmd.replace(/\n/g, ' ') + '\n');
  }

  status() {
    if (!this.running) return { state: 'offline' };
    const r = this.running;
    return {
      state: r.state,
      id: r.id,
      pid: r.proc && !r.proc.killed ? r.proc.pid : null,
      startedAt: r.startedAt,
      players: [...r.players],
      ops: [...this.opNames(r.id)],
      lastMspt: r.lastMspt || null,
      java: r.java.exe,
      cfg: r.cfg,
    };
  }
}

module.exports = new ServerManager();
