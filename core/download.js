const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UA = 'MCServerManager/1.0';

function get(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { headers: { 'User-Agent': UA }, timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects'));
        return resolve(get(new URL(res.headers.location, url).href, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      resolve(res);
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
  });
}

async function getJson(url) {
  const res = await get(url);
  let body = '';
  for await (const chunk of res) body += chunk;
  return JSON.parse(body);
}

// Downloads url to dest (written to dest + '.part' then renamed).
// onProgress(downloadedBytes, totalBytes|null)
async function downloadFile(url, dest, onProgress) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  const res = await get(url);
  const total = res.headers['content-length'] ? Number(res.headers['content-length']) : null;
  const out = fs.createWriteStream(tmp);
  let downloaded = 0;
  try {
    for await (const chunk of res) {
      out.write(chunk);
      downloaded += chunk.length;
      if (onProgress) onProgress(downloaded, total);
    }
    await new Promise((r, j) => { out.end(r); out.on('error', j); });
    fs.renameSync(tmp, dest);
  } catch (err) {
    out.destroy();
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
  return dest;
}

async function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

module.exports = { get, getJson, downloadFile, sha256 };
