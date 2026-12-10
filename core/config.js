const fs = require('fs');
const path = require('path');
const { DIRS } = require('./paths');

const CONFIG_PATH = path.join(DIRS.root, 'settings.json');
const SETTINGS_VERSION = 2;

const DEFAULTS = {
  settingsVersion: SETTINGS_VERSION,
  upnpEnabled: true,
  tunnelProvider: 'none',   // third-party tunnels are strictly opt-in: 'none' | 'auto' (pinggy) | 'playit'
  autoStart: false,
  activeServerId: null,
};

let cache = null;

function load() {
  if (cache) return cache;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  cache = { ...DEFAULTS, ...(raw || {}) };
  // v2: direct connections (UPnP / NAT-PMP) replace tunnels. Older installs had
  // the pinggy tunnel on by default; switch it off once. An explicit playit.gg
  // choice is kept, and users can still re-enable a tunnel in the Network panel.
  if (raw && (raw.settingsVersion || 1) < SETTINGS_VERSION) {
    if (cache.tunnelProvider !== 'playit') cache.tunnelProvider = 'none';
    cache.settingsVersion = SETTINGS_VERSION;
    try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(cache, null, 2)); } catch {}
  }
  return cache;
}

function save(patch) {
  cache = { ...load(), ...patch };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cache, null, 2));
  return cache;
}

module.exports = { load, save, CONFIG_PATH };
