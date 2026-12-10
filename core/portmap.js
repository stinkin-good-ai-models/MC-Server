// Automatic port-forwarding without any third-party service:
//   1. UPnP-IGD  (most routers)         — discovery, SOAP control, verified
//   2. NAT-PMP   (Apple / some routers) — fallback
// Security: only TCP + the one server port is ever mapped, only to this PC,
// control URLs must live on the same private LAN host that answered discovery,
// leases are short and renewed (so a crash can't leave a port open for long),
// and every mapping is removed on exit.
const dgram = require('dgram');
const http = require('http');
const net = require('net');
const os = require('os');
const { execFile } = require('child_process');
const natpmp = require('./natpmp');

const IS_WIN = process.platform === 'win32';
const DESC = 'Minecraft Server Manager';
const LEASE = 3600;
const SSDP_ADDR = '239.255.255.250';
const SEARCH_TARGETS = [
  'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
  'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
];

// ---------- address helpers ----------
function octets(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.some((n) => n > 255) ? null : o;
}
function isPrivateIPv4(ip) {
  const o = octets(ip);
  if (!o) return false;
  return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 169 && o[1] === 254);
}
const isCgnat = (ip) => { const o = octets(ip); return !!o && o[0] === 100 && o[1] >= 64 && o[1] <= 127; };
const isLanIPv4 = (ip) => isPrivateIPv4(ip) || isCgnat(ip);
function isPublicIPv4(ip) {
  const o = octets(ip);
  if (!o || isLanIPv4(ip)) return false;
  return o[0] !== 0 && o[0] !== 127 && o[0] < 224;
}

// ---------- default route (gateway + the local address that reaches it) ----------
function run(cmd, args, ms = 6000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: ms, windowsHide: true }, (e, out) => resolve(e ? '' : String(out)));
  });
}

// Windows "route print -4 0.0.0.0": lowest-metric default route whose gateway is on a LAN
function parseWinRoute(out) {
  let best = null;
  for (const m of String(out).matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)/gm)) {
    const r = { gateway: m[1], localAddress: m[2], metric: Number(m[3]) };
    if (isLanIPv4(r.gateway) && (!best || r.metric < best.metric)) best = r;
  }
  return best;
}

// macOS "route -n get default": gateway + the IPv4 address of the interface it uses
function parseMacRoute(out, ifaces = os.networkInterfaces()) {
  const gw = /gateway:\s*(\d+\.\d+\.\d+\.\d+)/.exec(out);
  const ifc = /interface:\s*(\S+)/.exec(out);
  if (!gw || !ifc || !isLanIPv4(gw[1])) return null;
  const a = (ifaces[ifc[1]] || []).find((x) => (x.family === 'IPv4' || x.family === 4) && !x.internal);
  return a ? { gateway: gw[1], localAddress: a.address, metric: 0 } : null;
}

let routeCache = null;
async function defaultRoute() {
  if (routeCache && Date.now() - routeCache.at < 30000) return routeCache.value;
  const best = IS_WIN
    ? parseWinRoute(await run('route', ['print', '-4', '0.0.0.0']))
    : parseMacRoute(await run('route', ['-n', 'get', 'default']));
  routeCache = { at: Date.now(), value: best };
  return best;
}

function fallbackCandidates() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && isPrivateIPv4(a.address)) out.push({ localAddress: a.address, gateway: null });
    }
  }
  return out;
}

// ---------- tiny HTTP + XML helpers ----------
function httpRequest(urlStr, { method = 'GET', headers = {}, body = null, localAddress, timeout = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(e); }
    const h = { Connection: 'close', ...headers };
    if (body) h['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({
      host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, headers: h, localAddress, agent: false, timeout,
    }, (res) => {
      let size = 0;
      const chunks = [];
      res.on('data', (c) => {
        size += c.length;
        if (size > 512 * 1024) return req.destroy(new Error('response too large'));
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const xmlEsc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlTag = (xml, name) => {
  const m = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, 'i').exec(xml);
  return m ? m[1].replace(/&amp;/g, '&') : null;
};
function safeUrl(s) { try { return new URL(s); } catch { return null; } }

// ---------- UPnP discovery ----------
function discoverIgd(candidates, timeoutMs = 6500) {
  return new Promise((resolve) => {
    const socks = [];
    const timers = [];
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      socks.forEach((s) => { try { s.close(); } catch {} });
      resolve(v);
    };
    if (!candidates.length) return finish(null);

    for (const c of candidates) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socks.push(s);
      s.on('error', () => {});
      s.on('message', (m, r) => {
        const t = m.toString();
        const st = (/^ST:\s*(.+)$/im.exec(t) || [])[1] || '';
        if (!/InternetGatewayDevice|WANIPConnection|WANPPPConnection/i.test(st)) return;
        const u = safeUrl((/^LOCATION:\s*(\S+)/im.exec(t) || [])[1]);
        // must be plain http to the very LAN host that answered — nothing else is trusted
        if (!u || u.protocol !== 'http:' || !isLanIPv4(u.hostname) || u.hostname !== r.address) return;
        finish({ location: u.href, localAddress: c.localAddress, gateway: r.address });
      });
      s.bind(0, c.localAddress, () => {
        if (done) return;
        try { s.setMulticastTTL(2); s.setMulticastInterface(c.localAddress); } catch {}
        const send = () => {
          if (done) return;
          for (const st of SEARCH_TARGETS) {
            const msg = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
            s.send(msg, 1900, SSDP_ADDR, () => {});
            if (c.gateway) s.send(msg, 1900, c.gateway, () => {});
          }
        };
        send();
        timers.push(setTimeout(send, 1200), setTimeout(send, 3200));
      });
    }
    timers.push(setTimeout(() => finish(null), timeoutMs));
  });
}

async function loadIgd(found) {
  const d = await httpRequest(found.location, { localAddress: found.localAddress });
  if (d.status !== 200) throw new Error(`router description HTTP ${d.status}`);
  const xml = d.body;
  const base = xmlTag(xml, 'URLBase');
  const rank = (t) => (/WANIPConnection:2$/.test(t) ? 0 : /WANIPConnection:1$/.test(t) ? 1 : 2);
  const services = [...xml.matchAll(/<service>([\s\S]*?)<\/service>/gi)]
    .map((m) => ({ type: xmlTag(m[1], 'serviceType'), control: xmlTag(m[1], 'controlURL') }))
    .filter((s) => s.type && s.control && /:service:WAN(IP|PPP)Connection:[12]$/.test(s.type))
    .sort((a, b) => rank(a.type) - rank(b.type));
  if (!services.length) throw new Error('router has no WAN connection service');
  const control = new URL(services[0].control, base || found.location);
  if (control.hostname !== new URL(found.location).hostname || control.protocol !== 'http:') {
    throw new Error('router returned a control address on a different host — ignored for safety');
  }
  return {
    ...found, service: services[0].type, controlUrl: control.href,
    name: xmlTag(xml, 'friendlyName') || xmlTag(xml, 'modelName') || 'router',
  };
}

let igdCache = null;
let igdPending = null;
async function getIgd(candidates, force = false) {
  if (!force && igdCache) return igdCache;
  if (igdPending) return igdPending;
  igdPending = (async () => {
    const found = await discoverIgd(candidates);
    igdCache = found ? await loadIgd(found) : null;
    return igdCache;
  })().finally(() => { igdPending = null; });
  return igdPending;
}

async function soap(igd, action, args = []) {
  const body = '<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
    + 's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
    + `<u:${action} xmlns:u="${igd.service}">${args.map(([k, v]) => `<${k}>${xmlEsc(v)}</${k}>`).join('')}</u:${action}>`
    + '</s:Body></s:Envelope>';
  const r = await httpRequest(igd.controlUrl, {
    method: 'POST', localAddress: igd.localAddress, body,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${igd.service}#${action}"` },
  });
  if (r.status === 200) {
    const fields = {};
    for (const m of r.body.matchAll(/<(New\w+)>([^<]*)<\/\1>/g)) fields[m[1]] = m[2];
    return { ok: true, fields };
  }
  const code = Number((/<errorCode>\s*(\d+)\s*<\/errorCode>/i.exec(r.body) || [])[1]) || r.status;
  return { ok: false, code, desc: xmlTag(r.body, 'errorDescription') || '' };
}

const keyArgs = (port) => [['NewRemoteHost', ''], ['NewExternalPort', port], ['NewProtocol', 'TCP']];
const getEntry = (igd, port) => soap(igd, 'GetSpecificPortMappingEntry', keyArgs(port));
const addArgs = (igd, port, lease) => [
  ...keyArgs(port), ['NewInternalPort', port], ['NewInternalClient', igd.localAddress],
  ['NewEnabled', 1], ['NewPortMappingDescription', DESC], ['NewLeaseDuration', lease],
];

async function upnpAdd(igd, port) {
  let permanent = false;
  let r = await soap(igd, 'AddPortMapping', addArgs(igd, port, LEASE));
  if (!r.ok && r.code === 725) { // router only supports permanent mappings
    permanent = true;
    r = await soap(igd, 'AddPortMapping', addArgs(igd, port, 0));
  }
  if (!r.ok && r.code === 718) { // a mapping for this port already exists
    const cur = await getEntry(igd, port);
    if (cur.ok && cur.fields.NewInternalClient && cur.fields.NewInternalClient !== igd.localAddress) {
      return { ok: false, error: `Port ${port} is already forwarded to another device on your network (${cur.fields.NewInternalClient}).` };
    }
    await soap(igd, 'DeletePortMapping', keyArgs(port));
    r = await soap(igd, 'AddPortMapping', addArgs(igd, port, permanent ? 0 : LEASE));
  }
  if (!r.ok) return { ok: false, error: `Router refused the port mapping (code ${r.code}${r.desc ? ': ' + r.desc : ''}).` };

  // Don't trust the "200 OK" — read the mapping back (in parallel with the IP lookup;
  // some routers take ~2s per command).
  const [v, ip] = await Promise.all([getEntry(igd, port), soap(igd, 'GetExternalIPAddress')]);
  let verified = false;
  if (v.ok) {
    if (v.fields.NewInternalClient !== igd.localAddress || String(v.fields.NewInternalPort) !== String(port)) {
      return { ok: false, error: 'Router accepted the request but the stored mapping does not point at this PC.' };
    }
    verified = true;
  }
  return { ok: true, verified, permanent, externalIp: ip.ok ? ip.fields.NewExternalIPAddress || null : null };
}

// ---------- public API ----------
const active = new Map(); // port -> { method, igd?, gateway?, permanent }

async function map(port) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, error: 'Port must be between 1024 and 65535.' };
  const route = await defaultRoute();
  const candidates = route ? [route] : fallbackCandidates();
  let why = '';

  for (let attempt = 0; attempt < 2; attempt++) {
    let igd;
    try { igd = await getIgd(candidates, attempt > 0); } catch (e) { why = e.message; igdCache = null; break; }
    if (!igd) { why = 'no UPnP router answered'; break; }
    try {
      const res = await upnpAdd(igd, port);
      if (!res.ok) { why = res.error; break; }
      active.set(port, { method: 'upnp', igd, permanent: res.permanent });
      return {
        ok: true, method: 'upnp', verified: res.verified, permanent: res.permanent, router: igd.name,
        externalIp: res.externalIp, externalPort: port,
      };
    } catch (e) { igdCache = null; why = `router did not respond (${e.message})`; }
  }

  if (route && route.gateway) {
    const ea = await natpmp.externalAddress(route.gateway);
    if (ea.ok) {
      const m = await natpmp.mapTcp(route.gateway, port, LEASE);
      if (m.ok) {
        active.set(port, { method: 'natpmp', gateway: route.gateway, externalPort: m.externalPort });
        return { ok: true, method: 'natpmp', verified: true, permanent: false, router: route.gateway, externalIp: ea.ip, externalPort: m.externalPort };
      }
      why = `NAT-PMP: ${m.error}`;
    }
  }
  return {
    ok: false,
    error: `Automatic port-forwarding isn't available${why ? ' (' + why + ')' : ''}. UPnP is probably switched off in your router settings, or your internet provider doesn't allow it.`,
  };
}

async function unmap(port) {
  port = Number(port);
  const a = active.get(port);
  if (!a) return;
  active.delete(port);
  try {
    if (a.method === 'upnp') await soap(a.igd, 'DeletePortMapping', keyArgs(port));
    else await natpmp.mapTcp(a.gateway, port, 0);
  } catch {}
}

async function unmapAll() {
  await Promise.all([...active.keys()].map(unmap));
}

// Remove a mapping this app created in a previous (crashed) session.
async function cleanupStale(ports) {
  try {
    const route = await defaultRoute();
    const igd = await getIgd(route ? [route] : fallbackCandidates());
    if (!igd) return 0;
    let n = 0;
    for (const p of ports) {
      if (active.has(Number(p))) continue;
      const cur = await getEntry(igd, p);
      if (cur.ok && cur.fields.NewPortMappingDescription === DESC && cur.fields.NewInternalClient === igd.localAddress) {
        await soap(igd, 'DeletePortMapping', keyArgs(p));
        n++;
      }
    }
    return n;
  } catch { return 0; }
}

function probe(host, port, ms = 2500) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const end = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(ms, () => end(false));
    s.on('connect', () => end(true));
    s.on('error', () => end(false));
  });
}

function status() {
  const first = [...active.entries()][0];
  return first ? { mapped: true, port: first[0], method: first[1].method } : { mapped: false };
}

module.exports = {
  map, unmap, unmapAll, cleanupStale, probe, status, defaultRoute,
  isPublicIPv4, isLanIPv4, isCgnat, isPrivateIPv4, DESC,
  _parseWinRoute: parseWinRoute, _parseMacRoute: parseMacRoute,
};
