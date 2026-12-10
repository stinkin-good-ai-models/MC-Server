// Live self-test for automatic port-forwarding. Maps a throwaway port on the
// real router, verifies it, then removes it again.
// Usage: node tools/selftest-network.js [port]
const net = require('net');
const pm = require('../core/portmap');

const port = Number(process.argv[2]) || 47999;
(async () => {
  const t0 = Date.now();
  const route = await pm.defaultRoute();
  console.log('default route:', JSON.stringify(route));

  // a listener so the probe has something to connect to
  const srv = net.createServer((s) => s.destroy()).listen(port, '0.0.0.0');
  await new Promise((r) => srv.once('listening', r));

  const r = await pm.map(port);
  console.log(`map(${port}) -> ${JSON.stringify(r)} in ${Date.now() - t0}ms`);
  if (r.ok) {
    console.log('status:', JSON.stringify(pm.status()));
    console.log('router IP public (directly reachable)?', pm.isPublicIPv4(r.externalIp));
    if (pm.isPublicIPv4(r.externalIp)) {
      console.log('self-probe via public IP (needs router hairpin NAT; failure is inconclusive):', await pm.probe(r.externalIp, port));
    }
    await pm.unmapAll();
    console.log('after unmapAll status:', JSON.stringify(pm.status()));
    // confirm it is really gone from the router
    const again = await pm.cleanupStale([port]);
    console.log('stale entries still found after unmap (expect 0):', again);
  }
  srv.close();
  process.exit(r.ok ? 0 : 1);
})().catch((e) => { console.error('FAILED', e); process.exit(2); });
