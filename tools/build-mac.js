// Builds MCServerManager-Mac.tar.gz — two ready .app bundles (Apple Silicon +
// Intel) containing the app at Contents/Resources/app.
//
// Why not zip? Extracting a macOS .app on Windows loses unix permissions and
// symlinks. This script reads the Electron darwin zips (which carry unix
// modes) and re-writes everything into a tar with correct mode bits and real
// symlink entries — so extracting the tar.gz on a Mac yields a working .app.
//
// Usage: node tools/build-mac.js

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { downloadFile } = require('../core/download');

const ELECTRON_VER = require('electron/package.json').version;
const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'dist');
const DL = path.join(ROOT, 'downloads');

// ---------- minimal ZIP reader (central directory) ----------
// yauzl/adm-zip choke on Electron's darwin zips; this handles exactly what we
// need: names, unix modes (incl. symlinks), deflate/store extraction, zip64.
function readZip(file) {
  const buf = fs.readFileSync(file);
  // find End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip: ' + file);
  let count = buf.readUInt16LE(eocd + 10);
  let cdOff = buf.readUInt32LE(eocd + 16);

  // zip64?
  if (count === 0xffff || cdOff === 0xffffffff) {
    const loc = eocd - 20;
    if (buf.readUInt32LE(loc) === 0x07064b50) {
      const z64 = Number(buf.readBigUInt64LE(loc + 8));
      if (buf.readUInt32LE(z64) === 0x06064b50) {
        count = Number(buf.readBigUInt64LE(z64 + 32));
        cdOff = Number(buf.readBigUInt64LE(z64 + 48));
      }
    }
  }

  const entries = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    let csize = buf.readUInt32LE(p + 20);
    let usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const extAttrs = buf.readUInt32LE(p + 38);
    let localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    // extra fields: look for zip64 (0x0001) values when fields are saturated
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const tag = buf.readUInt16LE(e), len = buf.readUInt16LE(e + 2);
      if (tag === 0x0001) {
        let q = e + 4;
        if (usize === 0xffffffff) { usize = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (localOff === 0xffffffff) { localOff = Number(buf.readBigUInt64LE(q)); }
        break;
      }
      e += 4 + len;
    }
    entries.push({ name, method, csize, usize, extAttrs, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }

  function contents(entry) {
    const lh = entry.localOff;
    if (buf.readUInt32LE(lh) !== 0x04034b50) throw new Error('Bad local header for ' + entry.name);
    const nl = buf.readUInt16LE(lh + 26), xl = buf.readUInt16LE(lh + 28);
    const start = lh + 30 + nl + xl;
    const raw = buf.slice(start, start + entry.csize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return zlib.inflateRawSync(raw);
    throw new Error('Unsupported method ' + entry.method + ' for ' + entry.name);
  }

  return { entries, contents };
}

const GH = (f) => `https://github.com/electron/electron/releases/download/v${ELECTRON_VER}/${f}`;

// ---------- minimal tar writer ----------
function tarEntry(name, mode, type, dataOrSize, linkname) {
  const isLink = type === '2';
  const size = isLink ? 0 : (typeof dataOrSize === 'number' ? dataOrSize : dataOrSize.length);
  // split long names into prefix/name (ustar: name<=100, prefix<=155)
  let prefix = '';
  if (name.length > 100) {
    let best = 0;
    for (let i = 0; i < name.length; i++) {
      if (name[i] === '/' && i <= 155 && name.length - i - 1 <= 100 && i > best) best = i;
    }
    if (best > 0) {
      prefix = name.slice(0, best);
      name = name.slice(best + 1);
    } else {
      throw new Error('tar name too long: ' + name);
    }
  }
  const h = Buffer.alloc(512);
  const w = (str, off, len, octal) => {
    const s = octal ? str.toString(8).padStart(len - 1, '0') : str;
    h.write(s.slice(0, len - (octal ? 1 : 0)), off, octal ? len - 1 : len, 'utf8');
  };
  h.write(name, 0, 100);
  w(mode, 100, 8, true); w(0, 108, 8, true); w(0, 116, 8, true);
  w(size, 124, 12, true); w(Math.floor(Date.now() / 1000), 136, 12, true);
  h.write('        ', 148, 8); // checksum placeholder (spaces)
  h[156] = type.charCodeAt(0);
  if (linkname) h.write(linkname, 157, 100);
  h.write('ustar', 257, 5); h.write('00', 263, 2);
  if (prefix) h.write(prefix, 345, 155);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return { header: h, size };
}

function pad(size) {
  const r = size % 512;
  return r === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - r);
}

// ---------- read a darwin electron zip, stream entries into the tar ----------
async function addElectronApp(parts, zipFile, appName, bundleRoot, seen) {
  const { entries, contents } = readZip(zipFile);
  for (const entry of entries) {
    const name = entry.name;
    const rawMode = (entry.extAttrs >>> 16) & 0o177777; // full unix st_mode incl. type bits
    const isLink = (rawMode & 0o170000) === 0o120000;
    const mode = rawMode & 0o7777;
    // Skip code-signing metadata (the sig won't survive our plist edits anyway)
    if (name.includes('Contents/_CodeSignature/') || name.endsWith('CodeResources')) continue;
    if (name === 'Electron.app/Contents/Info.plist') continue; // added patched later

    // Root-level zip files (LICENSE, version, …) go into the bundle once
    const rel = name.startsWith('Electron.app')
      ? name.replace(/^Electron\.app/, `${appName}.app`)
      : `${bundleRoot}/${name}`;
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (name.endsWith('/')) {
      parts.push(tarEntry(rel, 0o755, '5', 0).header);
      continue;
    }
    if (isLink) {
      // symlink: entry content is the link target
      parts.push(tarEntry(rel, 0o777, '2', 0, contents(entry).toString('utf8').trim()).header);
      continue;
    }
    const data = contents(entry);
    parts.push(tarEntry(rel, mode, '0', data.length).header, data, pad(data.length));
  }
}

function addFile(parts, absPath, rel, mode = 0o644) {
  const data = fs.readFileSync(absPath);
  parts.push(tarEntry(rel, mode, '0', data.length).header, data, pad(data.length));
}

function addDir(parts, absDir, relBase) {
  parts.push(tarEntry(relBase + '/', 0o755, '5', 0).header);
  for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
    const p = path.join(absDir, e.name);
    const rel = relBase + '/' + e.name;
    if (e.isDirectory()) addDir(parts, p, rel);
    else addFile(parts, p, rel);
  }
}

function patchPlist(parts, zipFile, appName) {
  const { entries, contents } = readZip(zipFile);
  const entry = entries.find((e) => e.name === 'Electron.app/Contents/Info.plist');
  if (!entry) throw new Error('Info.plist not found in ' + zipFile);
  const xml = contents(entry).toString('utf8')
    .replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*/, '$1Minecraft Server Manager')
    .replace(/(<key>CFBundleName<\/key>\s*<string>)[^<]*/, '$1Minecraft Server Manager')
    .replace(/(<key>CFBundleIdentifier<\/key>\s*<string>)[^<]*/, '$1com.mcsm.app')
    .replace(/(<key>CFBundleIconFile<\/key>\s*<string>)[^<]*/, '$1icon');
  const data = Buffer.from(xml);
  parts.push(tarEntry(`${appName}.app/Contents/Info.plist`, 0o644, '0', data.length).header, data, pad(data.length));
}

// settings.json is per-user runtime data (never ship the developer's copy)
const APP_FILES = ['package.json', 'main.js', 'preload.js'];

// Only production deps — excludes electron/yauzl and their chains.
function prodModules() {
  const out = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: ROOT, encoding: 'utf8', shell: true });
  const nm = path.join(ROOT, 'node_modules') + path.sep;
  return out.trim().split(/\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p.startsWith(nm) && fs.existsSync(p));
}

async function build() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(DL, { recursive: true });

  const zips = {};
  for (const arch of ['arm64', 'x64']) {
    const f = `electron-v${ELECTRON_VER}-darwin-${arch}.zip`;
    const p = path.join(DL, f);
    if (!fs.existsSync(p) || fs.statSync(p).size < 50_000_000) {
      console.log('Downloading', f);
      await downloadFile(GH(f), p, (d, t) => process.stdout.write(`\r${(d / 1e6).toFixed(0)} / ${t ? (t / 1e6).toFixed(0) : '?'} MB`));
      console.log();
    } else {
      console.log('Cached:', f);
    }
    zips[arch] = p;
  }

  const parts = [];
  const bundleRoot = 'MCServerManager-Mac';
  parts.push(tarEntry(bundleRoot + '/', 0o755, '5', 0).header);

  const seen = new Set();
  for (const [arch, label] of [['arm64', 'Apple Silicon'], ['x64', 'Intel']]) {
    const appName = `Minecraft Server Manager (${label})`;
    console.log('Building', appName + '.app');
    await addElectronApp(parts, zips[arch], appName, bundleRoot, seen);
    await patchPlist(parts, zips[arch], appName);

    // Inject the app + its runtime deps at Contents/Resources/app
    const appBase = `${appName}.app/Contents/Resources/app`;
    addDir(parts, path.join(ROOT, 'core'), `${appBase}/core`);
    addDir(parts, path.join(ROOT, 'renderer'), `${appBase}/renderer`);
    addDir(parts, path.join(ROOT, 'assets'), `${appBase}/assets`);
    for (const modDir of prodModules()) {
      const rel = path.relative(ROOT, modDir).split(path.sep).join('/');
      addDir(parts, modDir, `${appBase}/${rel}`);
    }
    for (const f of APP_FILES) {
      if (fs.existsSync(path.join(ROOT, f))) addFile(parts, path.join(ROOT, f), `${appBase}/${f}`);
    }
    addFile(parts, path.join(ROOT, 'assets', 'icon.icns'), `${appName}.app/Contents/Resources/icon.icns`);
    addFile(parts, path.join(ROOT, 'assets', 'icon.icns'), `${appName}.app/Contents/Resources/electron.icns`);
  }

  addFile(parts, path.join(ROOT, 'tools', 'README-Mac.txt'), `${bundleRoot}/READ ME FIRST.txt`);
  addFile(parts, path.join(ROOT, 'tools', 'Install-Mac.command'), `${bundleRoot}/Install.command`, 0o755);

  parts.push(Buffer.alloc(1024)); // end-of-tar
  const tar = Buffer.concat(parts);
  const out = path.join(OUT_DIR, 'MCServerManager-Mac.tar.gz');
  fs.writeFileSync(out, zlib.gzipSync(tar, { level: 6 }));
  console.log('Wrote', out, `(${(tar.length / 1e6).toFixed(0)} MB uncompressed -> ${(fs.statSync(out).size / 1e6).toFixed(0)} MB)`);
}

build().catch((e) => { console.error('BUILD FAILED:', e); process.exit(1); });
