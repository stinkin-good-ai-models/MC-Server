// NAT-PMP (RFC 6886) — tiny automatic port-forwarding client. Used when the
// router has no UPnP but speaks NAT-PMP. Replies are only accepted from the
// gateway's own address so another device on the LAN can't spoof them.
const dgram = require('dgram');

const PMP_PORT = 5351;
const RESULT = {
  1: 'unsupported version', 2: 'not authorized / refused by router', 3: 'router has no network connection',
  4: 'router out of resources', 5: 'unsupported opcode',
};

function exchange(gateway, req, { port = PMP_PORT, timeouts = [250, 500, 1000] } = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    const timers = [];
    const finish = (v) => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      try { sock.close(); } catch {}
      resolve(v);
    };
    sock.on('error', () => finish(null));
    sock.on('message', (msg, rinfo) => {
      if (rinfo.address === gateway && rinfo.port === port) finish(msg);
    });
    let at = 0;
    for (const t of timeouts) {
      timers.push(setTimeout(() => { try { sock.send(req, port, gateway); } catch { finish(null); } }, at));
      at += t;
    }
    timers.push(setTimeout(() => finish(null), at));
  });
}

async function externalAddress(gateway, opts) {
  const msg = await exchange(gateway, Buffer.from([0, 0]), opts);
  if (!msg || msg.length < 12 || msg[0] !== 0 || msg[1] !== 128) return { ok: false, error: 'no NAT-PMP reply' };
  const code = msg.readUInt16BE(2);
  if (code !== 0) return { ok: false, error: RESULT[code] || `NAT-PMP error ${code}` };
  return { ok: true, ip: `${msg[8]}.${msg[9]}.${msg[10]}.${msg[11]}` };
}

// lifetime 0 deletes the mapping
async function mapTcp(gateway, port, lifetime, opts) {
  const req = Buffer.alloc(12);
  req[0] = 0; req[1] = 2;
  req.writeUInt16BE(port, 4);
  req.writeUInt16BE(lifetime === 0 ? 0 : port, 6);
  req.writeUInt32BE(lifetime, 8);
  const msg = await exchange(gateway, req, opts);
  if (!msg || msg.length < 16 || msg[0] !== 0 || msg[1] !== 130) return { ok: false, error: 'no NAT-PMP reply' };
  const code = msg.readUInt16BE(2);
  if (code !== 0) return { ok: false, error: RESULT[code] || `NAT-PMP error ${code}` };
  if (msg.readUInt16BE(8) !== port) return { ok: false, error: 'router answered for a different port' };
  return { ok: true, externalPort: msg.readUInt16BE(10), lifetime: msg.readUInt32BE(12) };
}

module.exports = { externalAddress, mapTcp, PMP_PORT };
