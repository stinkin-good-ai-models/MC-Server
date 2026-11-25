const fs = require('fs');
const path = require('path');
const { DIRS } = require('./paths');

const CONFIG_PATH = path.join(DIRS.root, 'settings.json');

const DEFAULTS = {
  upnpEnabled: true,
  tunnelProvider: 'auto',   // 'auto' (bore fallback) | 'none' | 'bore' | 'playit'
  autoStart: false,
  activeServerId: null,
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

function save(patch) {
  cache = { ...load(), ...patch };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cache, null, 2));
  return cache;
}

module.exports = { load, save, CONFIG_PATH };
