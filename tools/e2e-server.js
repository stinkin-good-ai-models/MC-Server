// End-to-end check with a REAL Paper server (throwaway, whitelisted, no player can join):
//   start -> automatic port-forward while booting -> ready -> parse list/mspt
//   -> graceful stop (world saved, exit code 0) -> port removed from the router.
// Usage: node tools/e2e-server.js <path-to-a-paper-server.jar> [ramMb]   (8192+ exercises the ZGC path)
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const { DIRS } = require('../core/paths');
const servers = require('../core/server');
const portmap = require('../core/portmap');

const SRC_JAR = process.argv[2];
const ID = 'e2e-test';
const PORT = 25590;
if (!SRC_JAR || !fs.existsSync(SRC_JAR)) { console.error('usage: node tools/e2e-server.js <server.jar>'); process.exit(2); }

const dir = path.join(DIRS.servers, ID);
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
fs.copyFileSync(SRC_JAR, path.join(dir, 'server.jar'));
fs.writeFileSync(path.join(dir, 'eula.txt'), 'eula=true\n');
fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({
  id: ID, name: 'e2e', type: 'paper', version: '26.4', jarVersion: '26.4', javaMajor: 25, port: PORT, ramMb: Number(process.argv[3]) || 1024,
  gamemode: 'survival', difficulty: 'peaceful', maxPlayers: 2, pvp: true, onlineMode: true, motd: 'e2e',
  viewDistance: 3, simulationDistance: 3, spawnProtection: 0, seed: '', whitelist: true, autoUpdate: false,
}, null, 2));
// same properties writer the app uses
const cfg = servers.get(ID);
require('../core/server'); // (writeProperties is internal; emulate the security-relevant keys the app writes)
fs.writeFileSync(path.join(dir, 'server.properties'), [
  `server-port=${PORT}`, 'online-mode=true', 'white-list=true', 'enforce-whitelist=true', 'max-players=2',
  'view-distance=3', 'simulation-distance=3', 'level-seed=', 'enable-rcon=false', 'enable-query=false', 'difficulty=peaceful',
].join('\n') + '\n');

const log = [];
const t0 = Date.now();
const stamp = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6) + 's';
const step = (m) => console.log(`${stamp()}  ${m}`);
const fail = (m) => { console.error('FAIL:', m); cleanup(1); };
let pendingMap = null;

servers.on('console', (d) => {
  for (const l of d.text.split('\n').filter(Boolean)) {
    log.push(l);
    if (/Starting Java|Ignoring option|WARNING|Exception|ERROR|Done \(|Saving|Stopping/.test(l)) step('   | ' + l.trim().slice(0, 150));
  }
});
servers.on('status', (d) => {
  if (d.state === 'starting') pendingMap = portmap.map(PORT);
});

function cleanup(code) {
  portmap.unmapAll().finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    process.exit(code);
  });
}

servers.on('ready', async () => {
  step('server READY');
  const r = await pendingMap;
  step(`port-forward (started while booting): ${JSON.stringify({ ok: r.ok, method: r.method, verified: r.verified, ext: r.externalIp, router: r.router })}`);
  if (!r.ok) return fail('port-forward failed: ' + r.error);
  if (!r.verified) return fail('mapping was not verified on the router');

  // an empty probe connection must not create a player or crash anything
  const before = log.length;
  await portmap.probe('127.0.0.1', PORT, 2000);
  await new Promise((res) => setTimeout(res, 1500));
  const noise = log.slice(before).filter((l) => /WARN|ERROR|Exception/.test(l));
  step(`log noise after an empty local probe connection: ${noise.length} warning/error lines`);

  servers.command('list');
  servers.command('mspt');
  await new Promise((res) => setTimeout(res, 4000));
  const st = servers.status();
  step(`status: state=${st.state} players=${JSON.stringify(st.players)} lastMspt=${st.lastMspt} pid=${st.pid}`);
  if (st.state !== 'online') return fail('state not online');
  if (st.players.length !== 0) return fail('unexpected players');
  if (!(st.lastMspt > 0)) step('   (note: mspt not parsed — Paper may not support /mspt on this version)');

  // memory of the real JVM, for reference
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${st.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    step('java process: ' + out.trim().split(',').slice(4, 5).join('').replace(/"/g, '') + ' working set');
  } catch {}

  step('requesting graceful stop…');
  const stopped = new Promise((res) => servers.once('stopped', res));
  await servers.stop(ID);
  const { code } = await stopped;
  step(`server exited with code ${code}`);
  if (code !== 0) return fail('server did not exit cleanly');
  const saved = fs.existsSync(path.join(dir, 'world', 'level.dat'));
  step(`world saved to disk (level.dat present): ${saved}`);
  if (!saved) return fail('world was not saved');

  await portmap.unmapAll();
  const left = await portmap.cleanupStale([PORT]);
  step(`router entries left after shutdown (expect 0): ${left}`);
  if (left !== 0) return fail('port-forward was not removed');
  const vmWarn = log.filter((l) => /Ignoring option|Unrecognized VM option|Could not create the Java Virtual Machine/.test(l));
  if (vmWarn.length) return fail('JVM flag warnings: ' + vmWarn.join(' | '));
  console.log('\nE2E: all checks passed');
  cleanup(0);
});

step('starting real Paper server…');
servers.start(ID).catch((e) => fail(e.message));
setTimeout(() => fail('timed out after 4 minutes'), 240000).unref();
