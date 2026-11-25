const os = require('os');
const { get } = require('./download');

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]).catch((e) => (fallback !== undefined ? fallback : Promise.reject(e)));
}

function lanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const n of nets[name] || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return '127.0.0.1';
}

async function publicIp() {
  try {
    const res = await withTimeout(get('https://api.ipify.org'), 8000);
    let body = '';
    for await (const c of res) body += c;
    return body.trim();
  } catch {
    return null;
  }
}

// --- UPnP ---
let upnpClient = null;
let mapped = null; // { public, private }

function client() {
  if (!upnpClient) {
    const natUpnp = require('nat-upnp');
    upnpClient = natUpnp.createClient();
  }
  return upnpClient;
}

async function upnpMap(port) {
  try {
    const c = client();
    await withTimeout(c.portMapping({
      public: port, private: port, protocol: 'TCP', ttl: 3600,
      description: 'Minecraft Server Manager',
    }), 8000);
    mapped = { public: port, private: port };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : 'UPnP failed (router may not support it or it is disabled)' };
  }
}

async function upnpUnmap() {
  if (!mapped) return;
  try {
    await withTimeout(client().portUnmapping({ public: mapped.public, protocol: 'TCP' }), 5000);
  } catch {}
  mapped = null;
}

function upnpStatus() {
  return mapped ? { mapped: true, port: mapped.public } : { mapped: false };
}

module.exports = { lanIp, publicIp, upnpMap, upnpUnmap, upnpStatus };
