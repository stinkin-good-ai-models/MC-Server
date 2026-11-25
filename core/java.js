const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { DIRS, IS_MAC } = require('./paths');
const { downloadFile } = require('./download');

const OS = IS_MAC ? 'mac' : 'windows';
// Adoptium arch names: windows x64 | mac x64 (Intel) | mac aarch64 (Apple Silicon)
const ARCH = IS_MAC && process.arch === 'arm64' ? 'aarch64' : 'x64';
const JAVA_BIN = IS_MAC ? 'java' : 'java.exe';

const ADOPTIUM = (major) =>
  `https://api.adoptium.net/v3/binary/latest/${major}/ga/${OS}/${ARCH}/jre/hotspot/normal/eclipse`;

// Parse "1.20.4" / "26.1.1" style versions into [major, minor, patch]
function parseVersion(v) {
  const m = String(v).match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

// Fallback: minimum Java major for a Minecraft version when the manifest
// doesn't tell us (both Mojang and Paper metadata usually do).
function requiredJava(mcVersion) {
  const v = parseVersion(mcVersion);
  if (!v) return 21;
  const [maj, min, patch] = v;
  if (maj >= 26) return 25;                       // new versioning (26.x needs Java 25)
  if (maj === 1 && min >= 21) return 21;          // 1.21+
  if (maj === 1 && min >= 20 && patch >= 5) return 21;   // 1.20.5+
  if (maj === 1 && min >= 18) return 17;          // 1.18 - 1.20.4
  if (maj === 1 && min === 17) return 16;
  return 8;                                       // 1.16.5 and older
}

// Smallest Temurin LTS that satisfies `need` (Temurin ships 8, 11, 17, 21, 25+)
function temurinBucket(need) {
  for (const b of [8, 11, 17, 21, 25]) if (need <= b) return b;
  return need; // >=26: try the exact major
}

// Find the java executable inside an extracted runtime dir.
// Windows: jre-*/bin/java.exe — macOS: jdk-*/Contents/Home/bin/java
function javaExeIn(dir) {
  for (const entry of fs.readdirSync(dir)) {
    for (const rel of IS_MAC
      ? [path.join('Contents', 'Home', 'bin', JAVA_BIN), path.join('bin', JAVA_BIN)]
      : [path.join('bin', JAVA_BIN)]) {
      const exe = path.join(dir, entry, rel);
      if (fs.existsSync(exe)) return exe;
    }
  }
  const direct = path.join(dir, 'bin', JAVA_BIN);
  return fs.existsSync(direct) ? direct : null;
}

function javaVersionOf(exe) {
  try {
    // java -version writes to stderr and exits 0
    const r = spawnSync(exe, ['-version'], { timeout: 15000, encoding: 'utf8' });
    return ((r.stderr || '') + (r.stdout || '')).toString();
  } catch {
    return '';
  }
}

function javaMajor(exe) {
  const out = javaVersionOf(exe);
  const m = out.match(/version "(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return m[1] === '1' ? Number(m[2]) : Number(m[1]);
}

// Managed runtimes we downloaded
function managedRuntimes() {
  const list = [];
  for (const entry of fs.readdirSync(DIRS.runtime)) {
    const dir = path.join(DIRS.runtime, entry);
    const exe = javaExeIn(dir);
    if (exe) list.push({ name: entry, exe, major: javaMajor(exe) });
  }
  return list;
}

function systemJava() {
  try {
    const cmd = IS_MAC ? 'which' : 'where.exe';
    const out = execFileSync(cmd, ['java'], { encoding: 'utf8', timeout: 10000 }).trim().split(/\r?\n/);
    for (const exe of out) {
      const major = javaMajor(exe.trim());
      if (major) return { exe: exe.trim(), major };
    }
  } catch {}
  return null;
}

function listInstalled() {
  const sys = systemJava();
  return {
    system: sys,
    managed: managedRuntimes(),
  };
}

// Extract a zip or tar.gz with the built-in tar, falling back to platform tools
async function extract(archive, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  try {
    execFileSync('tar', ['-xf', archive, '-C', destDir], { timeout: 300000 });
    return;
  } catch {}
  if (IS_MAC) {
    execFileSync('unzip', ['-o', archive, '-d', destDir], { timeout: 300000 });
  } else {
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ], { timeout: 600000 });
  }
}

// Ensure a Java runtime satisfying `mcVersion`'s requirement exists; download
// Temurin if needed. requiredMajor overrides the heuristic when known.
// onProgress(phase, downloaded, total)
async function ensureJava(mcVersion, requiredMajor, onProgress) {
  const need = requiredMajor || requiredJava(mcVersion);

  // Prefer a managed runtime that satisfies the requirement, then system java
  const managed = managedRuntimes().filter((r) => r.major && r.major >= need).sort((a, b) => a.major - b.major);
  if (managed.length) return { exe: managed[0].exe, major: managed[0].major, managed: true };

  const sys = systemJava();
  if (sys && sys.major >= need) return { exe: sys.exe, major: sys.major, managed: false };

  // Download the smallest Temurin LTS that satisfies the requirement
  const major = temurinBucket(need);
  const tag = `jre-${major}`;
  const destDir = path.join(DIRS.runtime, tag);
  const archive = path.join(DIRS.downloads, `temurin-${major}-jre${IS_MAC ? '.tar.gz' : '.zip'}`);
  if (onProgress) onProgress('download-java', 0, null);
  await downloadFile(ADOPTIUM(major), archive, (d, t) => onProgress && onProgress('download-java', d, t));
  if (onProgress) onProgress('extract-java', 0, null);
  fs.rmSync(destDir, { recursive: true, force: true });
  await extract(archive, destDir);
  try { fs.unlinkSync(archive); } catch {}
  const exe = javaExeIn(destDir);
  if (!exe) throw new Error('Java download succeeded but the java binary was not found');
  if (IS_MAC) { try { fs.chmodSync(exe, 0o755); } catch {} }
  return { exe, major: javaMajor(exe) || major, managed: true };
}

module.exports = { ensureJava, listInstalled, requiredJava, systemJava };
