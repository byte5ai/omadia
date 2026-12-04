// Draws the profile pictures of the scenario agents: plain illustrated busts,
// generated here (no photos, no avatar service, no downloads). The kernel
// accepts PNG, JPEG or WebP up to 2 MB as a raw request body and derives the
// 192 px icon itself, so this writes a PNG with nothing but node:zlib.
import { deflateSync } from 'node:zlib';

const SIZE = 384;
const SAMPLES = 3; // per axis: 9 samples per pixel smooth the edges

const hex = (value) => [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));

// Shapes in unit coordinates (0..1, y down). Each answers "is this point inside".
const circle = (cx, cy, r) => (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
const ellipse = (cx, cy, rx, ry) => (x, y) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
const rect = (x0, y0, x1, y1) => (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
const ring = (cx, cy, r, width) => (x, y) => {
  const d = Math.hypot(x - cx, y - cy);
  return d <= r && d >= r - width;
};
const triangle = (ax, ay, bx, by, cx, cy) => (x, y) => {
  const side = (px, py, qx, qy) => (x - qx) * (py - qy) - (px - qx) * (y - qy);
  const d1 = side(ax, ay, bx, by);
  const d2 = side(bx, by, cx, cy);
  const d3 = side(cx, cy, ax, ay);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
};
const all = (...shapes) => (x, y) => shapes.every((shape) => shape(x, y));
const not = (shape) => (x, y) => !shape(x, y);
// The lower half of a ring: a smile.
const smile = (cx, cy, r, width) => all(ring(cx, cy, r, width), (_x, y) => y >= cy + r * 0.35);

const HEAD = { cx: 0.5, cy: 0.4, r: 0.17 };
const SHOULDERS = ellipse(0.5, 1.04, 0.4, 0.32);

function face(skin) {
  const ink = '#2B2B2B';
  return [
    [rect(0.44, 0.52, 0.56, 0.68), skin],
    [circle(HEAD.cx, HEAD.cy, HEAD.r), skin],
    [circle(0.44, 0.39, 0.016), ink],
    [circle(0.56, 0.39, 0.016), ink],
    [smile(0.5, 0.42, 0.075, 0.012), ink],
  ];
}

// Layers are painted in order; a later layer covers an earlier one.
const AVATARS = {
  // Dark suit, white shirt, tie, short grey hair.
  geschaeftsfuehrung: [
    [() => true, '#C9D6E8'],
    [SHOULDERS, '#1F3A5F'],
    [triangle(0.38, 0.72, 0.62, 0.72, 0.5, 0.95), '#FFFFFF'],
    [triangle(0.47, 0.72, 0.53, 0.72, 0.5, 0.92), '#B03A2E'],
    [all(circle(HEAD.cx, HEAD.cy - 0.03, HEAD.r + 0.025), (_x, y) => y <= 0.36), '#8D9199'],
    ...face('#F0C8A0'),
  ],
  // Green pullover, round glasses, dark side-parted hair.
  buchhalter: [
    [() => true, '#D5E8D4'],
    [SHOULDERS, '#2E6F40'],
    [triangle(0.42, 0.72, 0.58, 0.72, 0.5, 0.8), '#FFFFFF'],
    [all(circle(HEAD.cx - 0.02, HEAD.cy - 0.04, HEAD.r + 0.03), (x, y) => y <= 0.33 + (x - 0.3) * 0.12), '#3B2A20'],
    ...face('#E8B98F'),
    [ring(0.44, 0.39, 0.05, 0.012), '#1B1B1B'],
    [ring(0.56, 0.39, 0.05, 0.012), '#1B1B1B'],
    [rect(0.485, 0.384, 0.515, 0.396), '#1B1B1B'],
  ],
  // Plum blouse, shoulder-length auburn hair.
  hr: [
    [() => true, '#EBD9E6'],
    [all(ellipse(0.5, 0.47, 0.25, 0.3), not(rect(0, 0.74, 1, 1))), '#7A3B2E'],
    [SHOULDERS, '#8A4F7D'],
    [ellipse(0.5, 0.74, 0.07, 0.05), '#F4D2B5'],
    ...face('#F4D2B5'),
    [all(circle(HEAD.cx, HEAD.cy - 0.02, HEAD.r + 0.02), (x, y) => y <= 0.3 + Math.abs(x - 0.42) * 0.25), '#7A3B2E'],
  ],
};

function render(layers) {
  const painted = layers.map(([shape, colour]) => [shape, hex(colour)]);
  const row = SIZE * 3 + 1;
  const raw = Buffer.alloc(row * SIZE);
  for (let py = 0; py < SIZE; py += 1) {
    for (let px = 0; px < SIZE; px += 1) {
      const sum = [0, 0, 0];
      for (let sy = 0; sy < SAMPLES; sy += 1) {
        for (let sx = 0; sx < SAMPLES; sx += 1) {
          const x = (px + (sx + 0.5) / SAMPLES) / SIZE;
          const y = (py + (sy + 0.5) / SAMPLES) / SIZE;
          let colour = painted[0][1];
          for (const [shape, c] of painted) if (shape(x, y)) colour = c;
          sum[0] += colour[0]; sum[1] += colour[1]; sum[2] += colour[2];
        }
      }
      const offset = py * row + 1 + px * 3;
      for (let channel = 0; channel < 3; channel += 1) raw[offset + channel] = Math.round(sum[channel] / SAMPLES ** 2);
    }
  }
  return raw;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, body, sum]);
}

/** PNG (8-bit RGB) of the avatar drawn for `slug`, or null when there is none. */
export function avatarPng(slug) {
  const layers = AVATARS[slug];
  if (!layers) return null;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header.set([8, 2, 0, 0, 0], 8); // bit depth 8, colour type 2 (RGB)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(render(layers))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
