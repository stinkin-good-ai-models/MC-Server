const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { DIRS, IS_WIN, IS_MAC } = require('./paths');
const { getJson, downloadFile } = require('./download');

const PLAYIT_EXE = path.join(DIRS.tools, IS_WIN ? 'playit.exe' : 'playit');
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
    const asset = await latestGhAsset('playit-cloud/playit-agent', /^playit-windows-x86_64-signed\.exe$/);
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

class TunnelManager extends EventEmitter {
  constructor() {
    super();
    this.active = null; // { provider, proc, address, claimUrl }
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
}

module.exports = new TunnelManager();
