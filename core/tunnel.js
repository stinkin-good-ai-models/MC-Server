const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const { spawn, execFile, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { DIRS, IS_WIN, IS_MAC } = require('./paths');
const { getJson, downloadFile } = require('./download');

const PLAYIT_EXE = path.join(DIRS.tools, IS_WIN ? 'playit.exe' : 'playit');
// Where the playit agent stores its claimed secret (platform config dir).
const PLAYIT_SECRET_FILE = IS_WIN
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'playit_gg', 'playit.toml')
  : IS_MAC
    ? path.join(os.homedir(), 'Library', 'Application Support', 'playit_gg', 'playit.toml')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'playit_gg', 'playit.toml');
const PLAYIT_API = 'https://api.playit.gg';
const SSH_EXE = IS_WIN
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
  : '/usr/bin/ssh';
const ASKPASS = path.join(DIRS.tools, IS_WIN ? 'askpass.cmd' : 'askpass.sh');

// Strip ANSI escape sequences (pinggy renders a terminal UI)
const ANSI = /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;
const stripAnsi = (s) => s.replace(ANSI, '');

// Supplies a throwaway password for SSH tunnel providers (pinggy) that require
// password auth but accept anything on the free tier.
function ensureAskpass() {
  if (!fs.existsSync(ASKPASS)) {
    if (IS_WIN) {
      fs.writeFileSync(ASKPASS, '@echo off\r\necho mcsm\r\n');
    } else {
      fs.writeFileSync(ASKPASS, '#!/bin/sh\necho mcsm\n');
      fs.chmodSync(ASKPASS, 0o755);
    }
  }
  return ASKPASS;
}

async function latestGhAsset(repo, matchRegex) {
  const rel = await getJson(`https://api.github.com/repos/${repo}/releases/latest`);
  const asset = (rel.assets || []).find((a) => matchRegex.test(a.name));
  if (!asset) throw new Error(`No matching asset in ${repo} latest release`);
  return { name: asset.name, url: asset.browser_download_url, tag: rel.tag_name };
}

async function ensurePlayit(onProgress) {
  if (fs.existsSync(PLAYIT_EXE)) return PLAYIT_EXE;
  if (IS_WIN) {
    const asset = await latestGhAsset('playit-cloud/playit-agent', /^playit-windows-x86_64\.exe$/);
    await downloadFile(asset.url, PLAYIT_EXE, (d, t) => onProgress && onProgress('download-playit', d, t));
  } else {
    const asset = await latestGhAsset('playit-cloud/playit-agent', /^playit-macos-universal\.tar\.gz$/);
    const tmp = path.join(DIRS.downloads, asset.name);
    await downloadFile(asset.url, tmp, (d, t) => onProgress && onProgress('download-playit', d, t));
    execFileSync('tar', ['-xf', tmp, '-C', DIRS.tools], { timeout: 120000 });
    // Find the playit binary inside whatever the archive produced
    const find = (dir) => {
      for (const e of fs.readdirSync(dir)) {
        const p = path.join(dir, e);
        if (fs.statSync(p).isDirectory()) { const r = find(p); if (r) return r; }
        else if (/^playit/.test(e) && !/\.(tar\.gz|zip|md|txt)$/i.test(e)) return p;
      }
      return null;
    };
    const bin = find(DIRS.tools);
    if (bin && bin !== PLAYIT_EXE) fs.renameSync(bin, PLAYIT_EXE);
    if (fs.existsSync(PLAYIT_EXE)) fs.chmodSync(PLAYIT_EXE, 0o755);
    try { fs.unlinkSync(tmp); } catch {}
  }
  return PLAYIT_EXE;
}

// ---------- playit account API (agent-key auth) ----------
function playitApi(ep, data) {
  const key = module.exports.playitReadSecret();
  if (!key) return Promise.reject(new Error('playit agent not linked yet'));
  return new Promise((resolve, reject) => {
    const req = https.request(PLAYIT_API + ep, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'agent-key ' + key, 'User-Agent': 'MCServerManager/1.0' },
    }, (r) => {
      let b = '';
      r.on('data', (c) => b += c);
      r.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end(JSON.stringify(data || {}));
  });
}

class TunnelManager extends EventEmitter {
  constructor() {
    super();
    this.active = null; // { provider, proc, address, claimUrl }
    this.linkProc = null;
    this.linkState = null; // { code, url, status: waiting|done|failed|cancelled }
  }

  async start(provider, port, onProgress) {
    this.stop();
    if (provider === 'pinggy') return this._startPinggy(port);
    if (provider === 'playit') return this._startPlayit(onProgress);
    throw new Error(`Unknown tunnel provider ${provider}`);
  }

  // pinggy.io — free TCP tunnel over the built-in OpenSSH client.
  // No download, no account. Free sessions last ~60 minutes.
  _startPinggy(port) {
    return new Promise((resolve, reject) => {
      if (!fs.existsSync(SSH_EXE)) return reject(new Error('OpenSSH client not found'));
      ensureAskpass();
      const proc = spawn(SSH_EXE, [
        '-tt', '-p', '443',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ConnectTimeout=15',
        '-o', 'NumberOfPasswordPrompts=1',
        `-R0:localhost:${port}`,
        'tcp@a.pinggy.io',
      ], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          SSH_ASKPASS: ASKPASS,
          SSH_ASKPASS_REQUIRE: 'force',
          DISPLAY: 'mcsm',
        },
      });

      this.active = { provider: 'pinggy', proc, address: null };
      let settled = false;
      let buf = '';
      const onData = (chunk) => {
        const text = chunk.toString();
        buf = (buf + stripAnsi(text)).slice(-20000);
        this.emit('log', { provider: 'pinggy', text });
        const m = buf.match(/tcp:\/\/([\w.-]+:\d+)/);
        if (m && !settled) {
          settled = true;
          this.active.address = m[1];
          this.emit('address', { provider: 'pinggy', address: m[1] });
          resolve({ provider: 'pinggy', address: m[1] });
        }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('exit', (code) => {
        if (this.active && this.active.proc === proc) this.active = null;
        this.emit('exit', { provider: 'pinggy', code });
        if (!settled) { settled = true; reject(new Error(`pinggy tunnel closed (code ${code}) — the free tier may have expired or is unreachable`)); }
      });
      proc.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
      setTimeout(() => {
        if (!settled) { settled = true; proc.kill(); reject(new Error('pinggy timed out — no address assigned')); }
      }, 45000).unref();
    });
  }

  _startPlayit(onProgress) {
    return ensurePlayit(onProgress).then((exe) => {
      const proc = spawn(exe, [], { stdio: ['ignore', 'pipe', 'pipe'] });
      this.active = { provider: 'playit', proc, address: null, claimUrl: null };
      const onLine = (text) => {
        this.emit('log', { provider: 'playit', text });
        const claim = text.match(/https:\/\/playit\.gg\/\S*claim\S*/i);
        if (claim && !this.active.claimUrl) {
          this.active.claimUrl = claim[0];
          this.emit('claim', { url: claim[0] });
        }
        const addr = text.match(/[\w-]+(?:\.[\w-]+)*\.(?:at\.ply\.gg|ply\.gg|playit\.gg)(?::\d+)?/i);
        if (addr && this.active.address !== addr[0]) {
          this.active.address = addr[0];
          this.emit('address', { provider: 'playit', address: addr[0] });
        }
      };
      proc.stdout.on('data', (c) => onLine(c.toString()));
      proc.stderr.on('data', (c) => onLine(c.toString()));
      proc.on('exit', (code) => {
        if (this.active && this.active.proc === proc) this.active = null;
        this.emit('exit', { provider: 'playit', code });
      });
      return Promise.resolve({ provider: 'playit', started: true });
    });
  }

  stop() {
    if (this.active && this.active.proc) {
      try { this.active.proc.kill(); } catch {}
    }
    this.active = null;
    this.emit('exit', { provider: null, code: null });
  }

  status() {
    if (!this.active) return { active: false };
    return {
      active: true,
      provider: this.active.provider,
      address: this.active.address || null,
      claimUrl: this.active.claimUrl || null,
    };
  }

  // ---------- playit account linking (in-app claim flow) ----------
  async linkStart(onProgress) {
    await ensurePlayit(onProgress);
    if (this.linkProc) return this.linkState; // already waiting
    if (module.exports.playitClaimed()) {
      this.linkState = { code: null, url: null, status: 'done' };
      this.emit('link', this.linkState);
      return this.linkState;
    }
    const code = await new Promise((resolve, reject) => {
      execFile(PLAYIT_EXE, ['claim', 'generate'], { timeout: 20000 }, (e, out) => {
        const m = (out || '').trim().match(/^([a-z0-9]{6,})$/im);
        if (e || !m) return reject(new Error('Could not generate a claim code'));
        resolve(m[1]);
      });
    });
    const proc = spawn(PLAYIT_EXE, ['claim', 'exchange', code], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.linkProc = proc;
    this.linkState = { code, url: `https://playit.gg/claim/${code}`, status: 'waiting' };
    this.emit('link', this.linkState);
    let buf = '';
    const onData = (c) => {
      buf += c.toString();
      const secs = [...buf.matchAll(/\b([0-9a-f]{64})\b/g)].map((m) => m[1]);
      if (secs.length) this._linkFinish(secs[secs.length - 1]);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', () => {
      this.linkProc = null;
      if (this.linkState && this.linkState.status === 'waiting') {
        this.linkState.status = 'failed';
        this.emit('link', this.linkState);
      }
    });
    setTimeout(() => { // give up after 10 min
      if (this.linkProc === proc) { this.linkProc = null; try { proc.kill(); } catch {} }
    }, 600000).unref();
    return this.linkState;
  }

  _linkFinish(secret) {
    if (this.linkProc) { try { this.linkProc.kill(); } catch {} this.linkProc = null; }
    try {
      fs.mkdirSync(path.dirname(PLAYIT_SECRET_FILE), { recursive: true });
      if (fs.existsSync(PLAYIT_SECRET_FILE)) {
        try { fs.copyFileSync(PLAYIT_SECRET_FILE, PLAYIT_SECRET_FILE + '.bak'); } catch {}
      }
      fs.writeFileSync(PLAYIT_SECRET_FILE, `secret_key = "${secret}"\n`);
      this.linkState = { ...this.linkState, status: 'done' };
    } catch (e) {
      this.linkState = { ...this.linkState, status: 'failed', error: e.message };
    }
    this.emit('link', this.linkState);
  }

  linkCancel() {
    if (this.linkProc) { try { this.linkProc.kill(); } catch {} this.linkProc = null; }
    if (this.linkState && this.linkState.status === 'waiting') {
      this.linkState = { ...this.linkState, status: 'cancelled' };
      this.emit('link', this.linkState);
    }
  }

  linkStatus() {
    return {
      installed: module.exports.playitInstalled(),
      claimed: module.exports.playitClaimed(),
      link: this.linkState,
    };
  }

  // List tunnels from the playit account: [{id,name,localPort,address,active}]
  async listTunnels() {
    const r = await playitApi('/tunnels/list', { tunnel_id: null, agent_id: null });
    const tunnels = r?.data?.tunnels;
    if (!Array.isArray(tunnels)) throw new Error(r?.data?.message || 'tunnels/list failed');
    return tunnels.map((t) => {
      const a = t.alloc?.status === 'allocated' ? t.alloc.data : null;
      const host = a ? (a.assigned_domain || a.ip_hostname) : null;
      const addr = host ? (a.port_start && a.port_start !== 25565 ? `${host}:${a.port_start}` : host) : null;
      return {
        id: t.id,
        name: t.name || '',
        tunnelType: t.tunnel_type || '',
        localPort: t.origin?.data?.local_port ?? null,
        address: addr,
        active: !!t.active && !!a,
        allocStatus: t.alloc?.status || 'none',
      };
    });
  }
}

module.exports = new TunnelManager();
module.exports.PLAYIT_EXE = PLAYIT_EXE;
module.exports.PLAYIT_SECRET_FILE = PLAYIT_SECRET_FILE;
module.exports.playitInstalled = () => fs.existsSync(PLAYIT_EXE);
module.exports.playitReadSecret = () => {
  try {
    const m = fs.readFileSync(PLAYIT_SECRET_FILE, 'utf8').match(/secret_key\s*=\s*"([^"]+)"/);
    return m ? m[1] : null;
  } catch { return null; }
};
module.exports.playitClaimed = () => !!module.exports.playitReadSecret();
