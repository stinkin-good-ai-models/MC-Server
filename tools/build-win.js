// Builds the Windows installer from dist/win-unpacked (an Electron runtime made
// once by electron-builder): stages the app, packs it into resources/app.asar,
// then runs NSIS. Usage: node tools/build-win.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const stage = path.join(ROOT, 'dist', 'app-stage');
const asarOut = path.join(ROOT, 'dist', 'win-unpacked', 'resources', 'app.asar');
if (!fs.existsSync(path.dirname(asarOut))) throw new Error('dist/win-unpacked is missing - run "npx electron-builder --win --dir" once first');

fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
for (const d of ['core', 'renderer', 'assets']) fs.cpSync(path.join(ROOT, d), path.join(stage, d), { recursive: true });
for (const f of ['main.js', 'preload.js', 'package.json', 'README.txt']) fs.copyFileSync(path.join(ROOT, f), path.join(stage, f));

// production dependencies only (currently none, kept for future-proofing)
const out = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: ROOT, encoding: 'utf8', shell: true });
const nm = path.join(ROOT, 'node_modules') + path.sep;
for (const p of out.split(/\r?\n/).map((s) => s.trim()).filter((p) => p.startsWith(nm) && fs.existsSync(p))) {
  fs.cpSync(p, path.join(stage, path.relative(ROOT, p)), { recursive: true });
}

execFileSync(process.execPath, [path.join(ROOT, 'node_modules', '@electron', 'asar', 'bin', 'asar.js'), 'pack', stage, asarOut], { stdio: 'inherit' });
const nsis = path.join(ROOT, 'tools', 'nsis-bundle', 'makensis.cmd');
execFileSync('cmd', ['/c', nsis, path.join(ROOT, 'tools', 'installer-win.nsi')], { stdio: 'inherit', cwd: path.join(ROOT, 'tools') });
const ver = require('../package.json').version;
console.log('Built', path.join(ROOT, 'dist', `MCServerManager-Setup-${ver}.exe`));
