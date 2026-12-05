import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createIconPng(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cx = size / 2;
  const cy = size / 2;
  const radius = size * 0.45;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);

      // Rounded-square / badge gradient: indigo (#4f46e5) -> violet (#7c3aed)
      const inBox =
        Math.abs(dx) <= radius &&
        Math.abs(dy) <= radius &&
        (Math.abs(dx) <= radius * 0.65 ||
          Math.abs(dy) <= radius * 0.65 ||
          Math.hypot(Math.abs(dx) - radius * 0.65, Math.abs(dy) - radius * 0.65) <= radius * 0.35);

      if (!inBox && dist > radius) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const t = (x + y) / (2 * size);
      let r = Math.round(79 + t * (124 - 79));
      let g = Math.round(70 + t * (58 - 70));
      let b = Math.round(229 + t * (237 - 229));

      // Draw a crisp "E" / scrape-lines glyph in white
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      const isSpine = nx >= 0.28 && nx <= 0.38 && ny >= 0.24 && ny <= 0.76;
      const isTopBar = nx >= 0.28 && nx <= 0.72 && ny >= 0.24 && ny <= 0.34;
      const isMidBar = nx >= 0.28 && nx <= 0.64 && ny >= 0.45 && ny <= 0.55;
      const isBotBar = nx >= 0.28 && nx <= 0.72 && ny >= 0.66 && ny <= 0.76;

      if (isSpine || isTopBar || isMidBar || isBotBar) {
        r = 255;
        g = 255;
        b = 255;
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const outDir = resolve(process.cwd(), 'public', 'icons');
mkdirSync(outDir, { recursive: true });
for (const size of [16, 48, 128]) {
  writeFileSync(resolve(outDir, `icon${size}.png`), createIconPng(size));
}
console.log('Generated PNG icons in public/icons/');
