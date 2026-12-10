// Offline checks for the console parser and the server-id guard.
const assert = require('assert');
const sm = require('../core/server');
const p = sm.parseConsoleLine;

const T = (line, expected, why) => {
  const got = p(line);
  try { assert.deepStrictEqual(got, expected); } catch { console.error('FAIL:', why, '\n  line:', JSON.stringify(line), '\n  got :', JSON.stringify(got)); process.exit(1); }
};

// --- real log formats ---
T('[17:23:45 INFO]: Steve joined the game', { type: 'join', name: 'Steve' }, 'paper join');
T('[17:23:45] [Server thread/INFO]: Steve joined the game', { type: 'join', name: 'Steve' }, 'vanilla join');
T('[17:23:45 INFO]: Steve left the game\r', { type: 'leave', name: 'Steve' }, 'CRLF leave');
T('[2026-12-10 17:23:45] [Server thread/INFO]: .BedrockPal joined the game', { type: 'join', name: '.BedrockPal' }, 'floodgate name');
T('\x1b[33m[17:23:45 INFO]\x1b[m: Steve joined the game', { type: 'join', name: 'Steve' }, 'ANSI colours');
T('[17:23:45 INFO]: There are 2 of a max of 20 players online: Steve, Alex_9', { type: 'list', names: ['Steve', 'Alex_9'] }, 'list');
T('[17:23:45 INFO]: There are 0 of a max of 20 players online:', { type: 'list', names: [] }, 'empty list');
T('[17:23:45 INFO]: Done (3.452s)! For help, type "help"', { type: 'done' }, 'done');
T('[17:23:45 INFO]: Stopping the server', { type: 'stopping' }, 'stopping');
T('[17:23:45 INFO]: Stopping server', { type: 'stopping' }, 'stopping (alt)');

// --- spoofing attempts via chat / commands must be ignored ---
T('[17:23:45 INFO]: <Evil> Bob joined the game', null, 'chat forging a join');
T('[17:23:45 INFO]: [Not Secure] <Evil> Bob joined the game', null, 'secure-chat forging a join');
T('[17:23:45 INFO]: <Evil> There are 1 of a max of 20 players online: Admin', null, 'chat forging a player list');
T('[17:23:45 INFO]: <Evil> Done (1.0s)! For help', null, 'chat forging server-ready');
T('[17:23:45 INFO]: <Evil> Stopping the server', null, 'chat forging a stop');
T('[17:23:45 INFO]: Evil issued server command: /say Bob joined the game', null, 'command text forging a join');
T('Bob joined the game', null, 'line without log prefix');
T('[17:23:45 INFO]: [Server] Bob joined the game', null, '/say broadcast');
T('[17:23:45 INFO]: There are 1 of a max of 20 players online: <b>x</b>, Steve', { type: 'list', names: ['Steve'] }, 'markup in list entries is dropped');
T('[17:23:45 INFO]: There are 1 of a max of 20 players online: Steve ban Alex', { type: 'list', names: [] }, 'names with spaces (command injection) dropped');

// --- server ids can never escape the servers folder ---
for (const bad of ['..', '../x', '..\\x', 'a/b', '', null, undefined, '.hidden', 'A', 'x y']) {
  assert.throws(() => sm.dir(bad), /Invalid server id/, 'dir() must reject ' + JSON.stringify(bad));
  assert.strictEqual(sm.get(bad), null, 'get() must reject ' + JSON.stringify(bad));
}
assert.doesNotThrow(() => sm.dir('my-server-2'));

// --- address classification (decides "direct" vs "CGNAT / double NAT") ---
const pm = require('../core/portmap');
for (const [ip, pub] of [['37.134.183.6', true], ['8.8.8.8', true], ['192.168.1.1', false], ['10.0.0.5', false], ['172.16.4.4', false],
  ['172.32.0.1', true], ['100.64.0.1', false], ['100.127.255.254', false], ['100.128.0.1', true], ['169.254.1.1', false],
  ['127.0.0.1', false], ['0.0.0.0', false], ['224.0.0.1', false], ['999.1.1.1', false], ['', false], [null, false]]) {
  assert.strictEqual(pm.isPublicIPv4(ip), pub, `isPublicIPv4(${ip})`);
}

// --- default-route parsing, from real captured output ---
const WIN = `IPv4 Route Table
===========================================================================
Active Routes:
Network Destination        Netmask          Gateway       Interface  Metric
          0.0.0.0          0.0.0.0   25.255.255.254   10.106.160.125  10034
          0.0.0.0          0.0.0.0      192.168.1.1    192.168.1.150    276
===========================================================================`;
assert.deepStrictEqual(pm._parseWinRoute(WIN), { gateway: '192.168.1.1', localAddress: '192.168.1.150', metric: 276 }, 'windows: picks the LAN gateway, not the ZeroTier one');
assert.strictEqual(pm._parseWinRoute('nothing here'), null);
const MAC = `   route to: default
destination: default
       mask: default
    gateway: 192.168.0.1
  interface: en0
      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>`;
const ifs = { en0: [{ family: 'IPv6', internal: false, address: 'fe80::1' }, { family: 'IPv4', internal: false, address: '192.168.0.23' }], lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }] };
assert.deepStrictEqual(pm._parseMacRoute(MAC, ifs), { gateway: '192.168.0.1', localAddress: '192.168.0.23', metric: 0 }, 'macOS route parse');
assert.strictEqual(pm._parseMacRoute(MAC.replace('en0', 'utun3'), ifs), null, 'unknown interface -> null');
assert.strictEqual(pm._parseMacRoute(MAC.replace('192.168.0.1', '8.8.8.8'), ifs), null, 'public gateway rejected');

console.log('parser + id guard + address/route parsing: all checks passed');
