// Offline test of the NAT-PMP client against a fake gateway on localhost.
const dgram = require('dgram');
const assert = require('assert');
const pmp = require('../core/natpmp');

const PORT = 15351;
const GW = '127.0.0.1';
const opts = { port: PORT, timeouts: [80, 120, 200] };

function fakeGateway(mode) {
  const s = dgram.createSocket('udp4');
  s.on('message', (m, r) => {
    if (mode === 'silent') return;
    if (m[1] === 0) { // external address request
      const out = Buffer.alloc(12);
      out[0] = 0; out[1] = 128; out.writeUInt16BE(mode === 'refuse' ? 2 : 0, 2);
      Buffer.from([203, 0, 113, 9]).copy(out, 8);
      return s.send(out, r.port, r.address);
    }
    if (m[1] === 2) { // map request
      const out = Buffer.alloc(16);
      out[0] = 0; out[1] = 130;
      out.writeUInt16BE(0, 2);
      m.copy(out, 8, 4, 6); // internal port echoed
      out.writeUInt16BE(mode === 'remap' ? m.readUInt16BE(4) + 1 : m.readUInt16BE(4), 10);
      out.writeUInt32BE(m.readUInt32BE(8), 12);
      return s.send(out, r.port, r.address);
    }
  });
  return new Promise((res) => s.bind(PORT, GW, () => res(s)));
}

(async () => {
  let gw = await fakeGateway('ok');
  const ea = await pmp.externalAddress(GW, opts);
  assert.deepStrictEqual(ea, { ok: true, ip: '203.0.113.9' });
  const m = await pmp.mapTcp(GW, 25565, 3600, opts);
  assert.deepStrictEqual(m, { ok: true, externalPort: 25565, lifetime: 3600 });
  const del = await pmp.mapTcp(GW, 25565, 0, opts);
  assert.strictEqual(del.ok, true);
  assert.strictEqual(del.lifetime, 0);
  gw.close();

  gw = await fakeGateway('remap');
  const rm = await pmp.mapTcp(GW, 25565, 3600, opts);
  assert.strictEqual(rm.externalPort, 25566, 'router-chosen external port must be reported');
  gw.close();

  gw = await fakeGateway('refuse');
  const rf = await pmp.externalAddress(GW, opts);
  assert.strictEqual(rf.ok, false);
  assert.match(rf.error, /not authorized/);
  gw.close();

  gw = await fakeGateway('silent');
  const t0 = Date.now();
  const sl = await pmp.externalAddress(GW, opts);
  assert.strictEqual(sl.ok, false);
  assert.ok(Date.now() - t0 < 1000, 'silent gateway must time out quickly');
  gw.close();

  // a reply from the wrong source address/port must be ignored (spoof protection)
  const spoof = dgram.createSocket('udp4');
  await new Promise((r) => spoof.bind(0, '127.0.0.1', r));
  const victim = dgram.createSocket('udp4');
  victim.on('message', () => {});
  const real = await fakeGateway('silent');
  real.on('message', (m, r) => { // answers from a different port than 5351-equivalent
    const out = Buffer.alloc(12); out[1] = 128; Buffer.from([6, 6, 6, 6]).copy(out, 8);
    spoof.send(out, r.port, r.address);
  });
  const sp = await pmp.externalAddress(GW, opts);
  assert.strictEqual(sp.ok, false, 'spoofed reply from another port must be rejected');
  real.close(); spoof.close(); victim.close();

  console.log('NAT-PMP: all checks passed');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
