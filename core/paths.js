const path = require('path');
const fs = require('fs');
const os = require('os');

// APP_ROOT: where the code lives (read-only-ish).
// DATA_ROOT: where mutable data lives (servers, runtimes, downloads, settings).
// On macOS, when the app runs from inside a .app bundle, data goes to
// ~/Documents/MCServerManager so it survives app replacement.
const APP_ROOT = path.resolve(__dirname, '..');

let DATA_ROOT;
const packaged = APP_ROOT.includes('app.asar') || (process.platform === 'darwin' && APP_ROOT.includes('.app/'));
if (packaged) {
  DATA_ROOT = path.join(os.homedir(), 'Documents', 'MCServerManager');
} else {
  DATA_ROOT = APP_ROOT;
}

const DIRS = {
  root: DATA_ROOT,
  app: APP_ROOT,
  servers: path.join(DATA_ROOT, 'servers'),
  runtime: path.join(DATA_ROOT, 'runtime'),
  tools: path.join(DATA_ROOT, 'tools'),
  downloads: path.join(DATA_ROOT, 'downloads'),
  assets: path.join(APP_ROOT, 'assets'), // read-only app content — never mkdir
};

for (const dir of [DIRS.root, DIRS.servers, DIRS.runtime, DIRS.tools, DIRS.downloads]) {
  fs.mkdirSync(dir, { recursive: true });
}

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

module.exports = { ROOT: DATA_ROOT, APP_ROOT, DIRS, IS_WIN, IS_MAC };
