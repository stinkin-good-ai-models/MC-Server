// Generates assets/icon.png, assets/icon-512.png, assets/icon.ico, assets/icon.icns
// — a grass-block pixel icon. Pure Node (zlib only): PNG encoder + ICO/ICNS wrappers.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function makePng(SIZE) {
  const R = Math.round(SIZE * 0.19); // corner radius
  const grassH = Math.round(SIZE * 0.344);
  const grass = [0x4f, 0xae, 0x4f], grassD = [0x3d, 0x8a, 0x3d];
  const dirt = [0x7a, 0x52, 0x30], dirtD = [0x5e, 0x3d, 0x22];
  const rnd = (x, y) => ((x * 73856093) ^ (y * 19349663)) >>> 0;

  const px = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = (y * SIZE + x) * 4;
      const inCorner = (cx, cy) => (x - cx) ** 2 + (y - cy) ** 2 > R * R;
      if ((x < R && y < R && inCorner(R, R)) || (x >= SIZE - R && y < R && inCorner(SIZE - R - 1, R)) ||
          (x < R && y >= SIZE - R && inCorner(R, SIZE - R - 1)) || (x >= SIZE - R && y >= SIZE - R && inCorner(SIZE - R - 1, SIZE - R - 1))) {
        px[i + 3] = 0;
        continue;
      }
      const bx = Math.floor(x / (SIZE / 32)), by = Math.floor(y / (SIZE / 32));
      const n = rnd(bx, by) % 100;
      let c;
      if (y < grassH) {
        c = n < 20 ? grassD : grass;
        if (y >= grassH - Math.ceil(SIZE / 21) && n < 45) c = grassD;
      } else {
        c = n < 25 ? dirtD : n < 40 ? [0x8f, 0x62, 0x38] : dirt;
      }
      px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = 255;
    }
  }

  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  for (let y = 0; y < SIZE; y++) {
    raw[y * (SIZE * 4 + 1)] = 0;
    px.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0); ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA

  return Buffer.concat([
    PNG_SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeIco(pngBuf, size) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size; entry[1] = size >= 256 ? 0 : size;
  entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuf.length, 8); entry.writeUInt32LE(22, 12);
  return Buffer.concat([head, entry, pngBuf]);
}

// ICNS: 'icns' magic + one 'ic09' (512x512 PNG) block
function makeIcns(pngBuf) {
  const block = Buffer.alloc(8);
  block.write('ic09', 0);
  block.writeUInt32BE(pngBuf.length + 8, 4);
  const head = Buffer.alloc(8);
  head.write('icns', 0);
  head.writeUInt32BE(pngBuf.length + 16, 4);
  return Buffer.concat([head, block, pngBuf]);
}

const assets = path.resolve(__dirname, '..', 'assets');
fs.mkdirSync(assets, { recursive: true });
const png64 = makePng(64);
const png512 = makePng(512);
fs.writeFileSync(path.join(assets, 'icon.png'), png64);
fs.writeFileSync(path.join(assets, 'icon-512.png'), png512);
fs.writeFileSync(path.join(assets, 'icon.ico'), makeIco(png512, 256));
fs.writeFileSync(path.join(assets, 'icon.icns'), makeIcns(png512));
console.log('Wrote icon.png, icon-512.png, icon.ico, icon.icns');
