// Draws the app icon (blue square, white folder) into the PNG sizes phones need.
// Run with: node scripts/make-icons.mjs   (output goes to web/public)
import fs from 'node:fs';
import zlib from 'node:zlib';

// Same folder shape as web/public/favicon.svg, in a 64-unit box.
const arc = (cx, cy, r, from, to) => Array.from({ length: 9 }, (_, i) => {
  const a = ((from + ((to - from) * i) / 8) * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
});
const folder = [
  ...arc(18, 22, 4, 180, 270),
  [28, 18], [33, 24], [46, 24],
  ...arc(46, 28, 4, 270, 360),
  ...arc(46, 46, 4, 0, 90),
  ...arc(18, 46, 4, 90, 180),
];

const inside = (x, y) => {
  let c = false;
  for (let i = 0, j = folder.length - 1; i < folder.length; j = i++) {
    const [xi, yi] = folder[i];
    const [xj, yj] = folder[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
};

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
};

function render(size) {
  const view = 52; // zoom in so the folder fills the icon
  const origin = 6;
  const ss = 4;
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let py = 0; py < size; py++) {
    raw[py * (size * 3 + 1)] = 0;
    for (let px = 0; px < size; px++) {
      let hit = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = origin + ((px + (sx + 0.5) / ss) / size) * view;
          const y = origin + ((py + (sy + 0.5) / ss) / size) * view;
          if (inside(x, y)) hit++;
        }
      }
      const cover = hit / (ss * ss);
      const t = py / (size - 1);
      const bg = [0x3d + (0x1f - 0x3d) * t, 0x8b + (0x6f - 0x8b) * t, 0xff + (0xeb - 0xff) * t];
      const o = py * (size * 3 + 1) + 1 + px * 3;
      for (let k = 0; k < 3; k++) raw[o + k] = Math.round(bg[k] * (1 - cover) + 255 * cover);
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head[8] = 8;
  head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

for (const [name, size] of [['apple-touch-icon.png', 180], ['icon-192.png', 192], ['icon-512.png', 512]]) {
  fs.writeFileSync(new URL(`../web/public/${name}`, import.meta.url), render(size));
  console.log('wrote', name);
}
