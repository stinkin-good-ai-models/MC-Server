const os = require('os');
const { get } = require('./download');
const portmap = require('./portmap');

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]).catch((e) => (fallback !== undefined ? fallback : Promise.reject(e)));
}

// Virtual adapters (VPN / ZeroTier / VMs / containers) must not be shown as "your LAN address".
const VIRTUAL = /zerotier|^zt|vmware|virtualbox|vbox|vethernet|hyper-v|wsl|docker|tailscale|hamachi|utun|awdl|llw|bridge|vpn|tap-|npcap|loopback/i;

function lanIp() {
  let best = null;
  let bestScore = -1;
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const n of list || []) {
      if (n.family !== 'IPv4' || n.internal) continue;
      let score = 1;
      if (portmap.isPrivateIPv4(n.address)) score += 2;
      if (n.address.startsWith('192.168.')) score += 1;
      if (n.address.startsWith('169.254.')) score -= 3;
      if (VIRTUAL.test(name)) score -= 4;
      if (score > bestScore) { best = n.address; bestScore = score; }
    }
  }
  return best || '127.0.0.1';
}

async function publicIp() {
  try {
    const res = await withTimeout(get('https://api.ipify.org'), 8000);
    let body = '';
    for await (const c of res) body += c;
    const ip = body.trim();
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null;
  } catch {
    return null;
  }
}

module.exports = {
  lanIp,
  publicIp,
  upnpMap: (port) => portmap.map(port),
  upnpUnmap: () => portmap.unmapAll(),
  upnpStatus: () => portmap.status(),
};
