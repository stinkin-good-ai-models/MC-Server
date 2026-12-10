// App self-update: check GitHub releases for a newer app version, download
// the matching installer, and hand it off for a restart-update.
//
// NOTE: this needs the releases endpoint to be reachable by the app — i.e.
// the repo must be PUBLIC (GitHub 404s release APIs on private repos). The
// check degrades quietly if it isn't.
const { getJson } = require('./download');

const REPO = 'stinkin-good-ai-models/MC-Server';
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;

const parseV = (tag) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(tag || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmpV = (a, b) => {
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  }
  return 0;
};

const ASSET_RE = {
  win32: /Setup-[\d.]+\.exe$/i,
  darwin: /Mac\.tar\.gz$/i,
};

// Returns { update, tag, url, name, size } or { error }
async function check(currentVersion) {
  const rel = await getJson(LATEST_URL);
  const cur = parseV(currentVersion);
  const next = parseV(rel && rel.tag_name);
  if (!cur || !next || cmpV(next, cur) <= 0) {
    return { update: false, latest: rel && rel.tag_name };
  }
  const re = ASSET_RE[process.platform];
  const asset = (rel.assets || []).find((a) => re && re.test(a.name));
  return {
    update: true,
    tag: rel.tag_name,
    name: asset ? asset.name : null,
    url: asset ? asset.browser_download_url : null,
    size: asset ? asset.size : null,
  };
}

module.exports = { check, parseV, cmpV };
