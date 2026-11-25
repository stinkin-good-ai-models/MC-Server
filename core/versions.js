const { getJson } = require('./download');

const VANILLA_MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const PAPER_API = 'https://fill.papermc.io/v3';

let cache = { vanilla: null, paper: null, at: 0 };

async function vanillaVersions() {
  if (!cache.vanilla || Date.now() - cache.at > 10 * 60 * 1000) {
    const manifest = await getJson(VANILLA_MANIFEST);
    cache.vanilla = manifest.versions.filter((v) => v.type === 'release').map((v) => v.id);
  }
  return cache.vanilla;
}

async function vanillaServerJar(version) {
  const manifest = await getJson(VANILLA_MANIFEST);
  const entry = manifest.versions.find((v) => v.id === version);
  if (!entry) throw new Error(`Unknown vanilla version ${version}`);
  const meta = await getJson(entry.url);
  const server = meta.downloads && meta.downloads.server;
  if (!server) throw new Error(`No server jar for ${version}`);
  return {
    url: server.url, sha1: server.sha1, name: `minecraft_server.${version}.jar`,
    javaMajor: meta.javaVersion && meta.javaVersion.majorVersion,
  };
}

async function paperVersions() {
  if (!cache.paper || Date.now() - cache.at > 10 * 60 * 1000) {
    const proj = await getJson(`${PAPER_API}/projects/paper`);
    const all = [];
    for (const list of Object.values(proj.versions)) all.push(...list);
    // Exclude pre-releases/rcs for a clean dropdown
    cache.paper = all.filter((v) => !/(pre|rc)/i.test(v));
  }
  return cache.paper;
}

async function paperServerJar(version) {
  const info = await getJson(`${PAPER_API}/projects/paper/versions/${version}`);
  const builds = info.builds || [];
  if (!builds.length) throw new Error(`No Paper builds for ${version}`);
  const javaMajor = info.version && info.version.java && info.version.java.version
    ? info.version.java.version.minimum : null;
  // First (newest) STABLE build, else newest overall
  for (const b of builds) {
    const bi = await getJson(`${PAPER_API}/projects/paper/versions/${version}/builds/${b}`);
    if (bi.channel === 'STABLE' && bi.downloads && bi.downloads['server:default']) {
      const d = bi.downloads['server:default'];
      return { url: d.url, sha256: d.checksums && d.checksums.sha256, name: d.name, build: b, javaMajor };
    }
  }
  const bi = await getJson(`${PAPER_API}/projects/paper/versions/${version}/builds/${builds[0]}`);
  const d = bi.downloads['server:default'];
  return { url: d.url, sha256: d.checksums && d.checksums.sha256, name: d.name, build: builds[0], javaMajor };
}

async function getVersions(type) {
  return type === 'paper' ? paperVersions() : vanillaVersions();
}

async function getJarInfo(type, version) {
  return type === 'paper' ? paperServerJar(version) : vanillaServerJar(version);
}

module.exports = { getVersions, getJarInfo };
