import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { detectAnimated } from '../src/animated.js';
import { PdnError, readPdn } from '../src/pdn.js';
import { downscale, encodePng, hasTransparency } from '../src/pixels.js';

// ---- a tiny writer for the .NET object stream used inside .pdn files ----
const i32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n);
  return b;
};
const lps = (s: string) => {
  const body = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([body.length]), body]);
};
const PRIM = { bool: 1, byte: 2, int32: 8, int64: 9 } as const;

interface Field {
  name: string;
  type: 'int32' | 'int64' | 'byte' | 'bool' | 'string' | 'class';
  value?: number | boolean | string | Buffer;
  className?: string;
}

let nextId = 1;
function classRecord(className: string, fields: Field[]): Buffer {
  const id = nextId++;
  const parts: Buffer[] = [Buffer.from([5]), i32(id), lps(className), i32(fields.length)];
  for (const f of fields) parts.push(lps(f.name));
  for (const f of fields) parts.push(Buffer.from([f.type === 'string' ? 1 : f.type === 'class' ? 4 : 0]));
  for (const f of fields) {
    if (f.type === 'class') parts.push(lps(f.className!), i32(2));
    else if (f.type !== 'string') parts.push(Buffer.from([PRIM[f.type]]));
  }
  parts.push(i32(2)); // library id
  for (const f of fields) {
    if (f.type === 'int32') parts.push(i32(f.value as number));
    else if (f.type === 'int64') {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(BigInt(f.value as number));
      parts.push(b);
    } else if (f.type === 'byte') parts.push(Buffer.from([f.value as number]));
    else if (f.type === 'bool') parts.push(Buffer.from([f.value ? 1 : 0]));
    else if (f.type === 'string') parts.push(Buffer.from([6]), i32(nextId++), lps(f.value as string));
    else parts.push(f.value as Buffer);
  }
  return Buffer.concat(parts);
}

function layerRecord(w: number, h: number, name: string, opacity: number, visible: boolean, blend: string) {
  const blendOp = classRecord(blend, []);
  const props = classRecord('PaintDotNet.Layer+Props', [
    { name: 'name', type: 'string', value: name },
    { name: 'visible', type: 'bool', value: visible },
    { name: 'opacity', type: 'byte', value: opacity },
    { name: 'blendOp', type: 'class', className: 'Op', value: blendOp },
  ]);
  const block = classRecord('PaintDotNet.MemoryBlock', [{ name: 'length64', type: 'int64', value: w * h * 4 }]);
  const surface = classRecord('PaintDotNet.Surface', [
    { name: 'width', type: 'int32', value: w },
    { name: 'height', type: 'int32', value: h },
    { name: 'stride', type: 'int32', value: w * 4 },
    { name: 'scan0', type: 'class', className: 'PaintDotNet.MemoryBlock', value: block },
  ]);
  return classRecord('PaintDotNet.BitmapLayer', [
    { name: 'Layer+width', type: 'int32', value: w },
    { name: 'Layer+height', type: 'int32', value: h },
    { name: 'Layer+properties', type: 'class', className: 'PaintDotNet.Layer+Props', value: props },
    { name: 'surface', type: 'class', className: 'PaintDotNet.Surface', value: surface },
  ]);
}

interface TestLayer {
  bgra: number[];
  opacity?: number;
  visible?: boolean;
  blend?: string;
}

function buildPdn(w: number, h: number, layers: TestLayer[], opts: { skipTwo?: boolean; gzip?: boolean } = {}): Buffer {
  nextId = 10;
  const records = layers.map((l) => layerRecord(w, h, 'L', l.opacity ?? 255, l.visible ?? true, l.blend ?? 'PaintDotNet.UserBlendOps+NormalBlendOp'));
  const items = Buffer.concat([Buffer.from([16]), i32(nextId++), i32(layers.length), ...records]);
  const list = classRecord('System.Collections.ArrayList', [
    { name: '_items', type: 'class', className: 'System.Object[]', value: items },
    { name: '_size', type: 'int32', value: layers.length },
  ]);
  const doc = classRecord('PaintDotNet.Document', [
    { name: 'width', type: 'int32', value: w },
    { name: 'height', type: 'int32', value: h },
    { name: 'layers', type: 'class', className: 'System.Collections.ArrayList', value: list },
  ]);
  const stream = Buffer.concat([
    Buffer.from([0]), i32(1), i32(-1), i32(1), i32(0),
    Buffer.from([12]), i32(2), lps('PaintDotNet'),
    doc,
    Buffer.from([11]),
  ]);

  const xml = Buffer.from('<pdnImage width="1" height="1"/>');
  const header = Buffer.concat([Buffer.from('PDN3'), Buffer.from([xml.length & 255, xml.length >> 8, 0]), xml]);
  const pixels = layers.map((l) => {
    const raw = Buffer.from(l.bgra);
    const chunk = opts.gzip === false ? raw : zlib.gzipSync(raw);
    const meta = Buffer.alloc(5);
    meta[0] = opts.gzip === false ? 1 : 0;
    meta.writeUInt32BE(raw.length, 1);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(0, 0);
    head.writeUInt32BE(chunk.length, 4);
    return Buffer.concat([meta, head, chunk]);
  });
  return Buffer.concat([header, ...(opts.skipTwo ? [Buffer.from([0, 1])] : []), stream, ...pixels]);
}

const px = (r: number, g: number, b: number, a: number) => [b, g, r, a];

describe('Paint.NET reader', () => {
  it('reads a single layer and swaps BGRA to RGBA', () => {
    const img = readPdn(buildPdn(2, 1, [{ bgra: [...px(255, 0, 0, 255), ...px(0, 0, 255, 128)] }]));
    expect(img.width).toBe(2);
    expect(img.height).toBe(1);
    expect([...img.data]).toEqual([255, 0, 0, 255, 0, 0, 255, 128]);
  });

  it('flattens layers, skipping hidden ones and honouring opacity', () => {
    const img = readPdn(
      buildPdn(1, 1, [
        { bgra: px(0, 0, 255, 255) },
        { bgra: px(255, 0, 0, 255), visible: false },
        { bgra: px(255, 255, 255, 255), opacity: 128 },
      ]),
    );
    expect(img.data[3]).toBe(255);
    expect(img.data[2]).toBeGreaterThan(img.data[0]!); // still bluish, lightened by the white layer
    expect(img.data[0]).toBeGreaterThan(100);
    expect(img.data[0]).toBeLessThan(150);
  });

  it('applies a multiply blend mode', () => {
    const img = readPdn(
      buildPdn(1, 1, [
        { bgra: px(200, 100, 50, 255) },
        { bgra: px(128, 128, 128, 255), blend: 'PaintDotNet.UserBlendOps+MultiplyBlendOp' },
      ]),
    );
    expect(img.data[0]).toBeLessThan(110);
    expect(img.data[0]).toBeGreaterThan(95);
  });

  it('accepts raw chunks and the variant with two extra bytes before the stream', () => {
    const img = readPdn(buildPdn(1, 1, [{ bgra: px(1, 2, 3, 255) }], { gzip: false, skipTwo: true }));
    expect([...img.data]).toEqual([1, 2, 3, 255]);
  });

  it('rejects files that are not Paint.NET documents or are cut short', () => {
    expect(() => readPdn(Buffer.from('hello world, definitely not a picture'))).toThrow(PdnError);
    const good = buildPdn(1, 1, [{ bgra: px(1, 2, 3, 255) }]);
    expect(() => readPdn(good.subarray(0, good.length - 10))).toThrow(PdnError);
    expect(() => readPdn(good.subarray(0, 60))).toThrow(PdnError);
  });
});

describe('animated picture detection', () => {
  const reader = (buf: Buffer) => async (pos: number, len: number) => buf.subarray(pos, pos + len);
  const gif = (frames: number) => {
    const head = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00', 'latin1');
    const table = Buffer.alloc(6);
    const frame = Buffer.concat([Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0]), Buffer.alloc(0)]);
    return Buffer.concat([head, table, ...Array.from({ length: frames }, () => frame), Buffer.from([0x3b])]);
  };

  it('tells a one-frame GIF from a multi-frame GIF', async () => {
    expect(await detectAnimated(reader(gif(1)), gif(1).length, 'gif')).toBe(false);
    expect(await detectAnimated(reader(gif(3)), gif(3).length, 'gif')).toBe(true);
  });

  it('reads the animation flag of WebP files', async () => {
    const webp = (flags: number) => {
      const b = Buffer.alloc(30);
      b.write('RIFF', 0, 'latin1');
      b.write('WEBP', 8, 'latin1');
      b.write('VP8X', 12, 'latin1');
      b[20] = flags;
      return b;
    };
    expect(await detectAnimated(reader(webp(0x02)), 30, 'webp')).toBe(true);
    expect(await detectAnimated(reader(webp(0x10)), 30, 'webp')).toBe(false);
  });

  it('spots animated PNG and ignores plain PNG', async () => {
    const plain = encodePng({ width: 1, height: 1, data: new Uint8Array([1, 2, 3, 255]) });
    expect(await detectAnimated(reader(plain), plain.length, 'png')).toBe(false);
    const acTL = Buffer.alloc(20);
    acTL.writeUInt32BE(8, 0);
    acTL.write('acTL', 4, 'latin1');
    const apng = Buffer.concat([plain.subarray(0, 8 + 25), acTL, plain.subarray(8 + 25)]);
    expect(await detectAnimated(reader(apng), apng.length, 'png')).toBe(true);
  });
});

describe('picture helpers', () => {
  it('shrinks pictures while keeping transparency', () => {
    const data = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) data.set([200, 100, 50, i < 8 ? 255 : 0], i * 4);
    const small = downscale({ width: 4, height: 4, data }, 2);
    expect(small.width).toBe(2);
    expect(small.height).toBe(2);
    expect(hasTransparency(small)).toBe(true);
    expect([...small.data.subarray(0, 4)]).toEqual([200, 100, 50, 255]);
  });

  it('writes PNG files that decode back to the same pixels', () => {
    const png = encodePng({ width: 1, height: 1, data: new Uint8Array([9, 8, 7, 6]) });
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    const idatAt = png.indexOf('IDAT');
    const len = png.readUInt32BE(idatAt - 4);
    const raw = zlib.inflateSync(png.subarray(idatAt + 4, idatAt + 4 + len));
    expect([...raw]).toEqual([0, 9, 8, 7, 6]);
  });
});
