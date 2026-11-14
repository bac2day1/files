import zlib from 'node:zlib';
import type { Raster } from './pixels.js';

/**
 * Reads Paint.NET (.pdn) files and flattens the visible layers into one picture.
 *
 * A .pdn file is: "PDN3", a small XML header, a .NET BinaryFormatter stream describing the layers,
 * then each layer's pixels in compressed chunks. Only the parts needed to draw the picture are read.
 */

export class PdnError extends Error {}

const MAX_PIXELS = 36_000_000;
const MAX_OBJECTS = 200_000;
const MAX_DEPTH = 64;

class Ref {
  constructor(readonly id: number) {}
}
class NullRun {
  constructor(readonly count: number) {}
}
const END = Symbol('end');

interface Obj {
  cls: string;
  m: Map<string, unknown>;
}
interface Meta {
  name: string;
  names: string[];
  types: number[];
  extra: unknown[];
}

class Nrbf {
  pos: number;
  private readonly metas = new Map<number, Meta>();
  readonly objects = new Map<number, unknown>();
  private count = 0;

  constructor(
    private readonly buf: Buffer,
    start: number,
  ) {
    this.pos = start;
  }

  private need(n: number) {
    if (n < 0 || this.pos + n > this.buf.length) throw new PdnError('File ended early');
  }
  private u8() {
    this.need(1);
    return this.buf[this.pos++]!;
  }
  private i32() {
    this.need(4);
    const v = this.buf.readInt32LE(this.pos);
    this.pos += 4;
    return v;
  }
  private str() {
    let len = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.u8();
      len |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
    }
    this.need(len);
    const s = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return s;
  }

  private primitive(type: number): unknown {
    const take = (n: number) => {
      this.need(n);
      const at = this.pos;
      this.pos += n;
      return at;
    };
    switch (type) {
      case 1:
        return this.u8() !== 0;
      case 2:
        return this.u8();
      case 10:
        return this.buf.readInt8(take(1));
      case 3: {
        const lead = this.u8();
        const extra = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc0 ? 1 : 0;
        take(extra);
        return '';
      }
      case 5:
      case 18:
        return this.str();
      case 6:
        return this.buf.readDoubleLE(take(8));
      case 7:
        return this.buf.readInt16LE(take(2));
      case 14:
        return this.buf.readUInt16LE(take(2));
      case 8:
        return this.buf.readInt32LE(take(4));
      case 15:
        return this.buf.readUInt32LE(take(4));
      case 9:
        return Number(this.buf.readBigInt64LE(take(8)));
      case 16:
        return Number(this.buf.readBigUInt64LE(take(8)));
      case 11:
        return this.buf.readFloatLE(take(4));
      case 12:
      case 13:
        take(8);
        return 0;
      case 17:
        return null;
      default:
        throw new PdnError(`Unknown value type ${type}`);
    }
  }

  private extraInfo(type: number): unknown {
    if (type === 0 || type === 7) return this.u8();
    if (type === 3) return this.str();
    if (type === 4) {
      const name = this.str();
      this.i32();
      return name;
    }
    return undefined;
  }

  private values(meta: Meta, depth: number): Map<string, unknown> {
    const m = new Map<string, unknown>();
    meta.names.forEach((name, i) => {
      const t = meta.types[i]!;
      m.set(name, t === 0 ? this.primitive(meta.extra[i] as number) : this.record(depth + 1, true));
    });
    return m;
  }

  header(): void {
    if (this.u8() !== 0) throw new PdnError('Not a Paint.NET document');
    this.i32(); // root id
    if (this.i32() !== -1) throw new PdnError('Not a Paint.NET document');
    this.i32();
    this.i32();
  }

  /** Reads one record. Returns a value, a Ref, a NullRun, or END. */
  record(depth: number, single = false): unknown {
    if (depth > MAX_DEPTH) throw new PdnError('Document is nested too deeply');
    if (++this.count > MAX_OBJECTS) throw new PdnError('Document is too complex');
    for (;;) {
      const type = this.u8();
      switch (type) {
        case 12: // library announcement, followed by the record it belongs to
          this.i32();
          this.str();
          continue;
        case 11:
          return END;
        case 10:
          return null;
        case 13: {
          const n = this.u8();
          return single ? null : new NullRun(n);
        }
        case 14: {
          const n = this.i32();
          return single ? null : new NullRun(n);
        }
        case 9:
          return new Ref(this.i32());
        case 6: {
          const id = this.i32();
          const s = this.str();
          this.objects.set(id, s);
          return s;
        }
        case 8: {
          const p = this.u8();
          return this.primitive(p);
        }
        case 4:
        case 5: {
          const id = this.i32();
          const name = this.str();
          const n = this.i32();
          if (n < 0 || n > 4096) throw new PdnError('Document is malformed');
          const names = Array.from({ length: n }, () => this.str());
          const types = Array.from({ length: n }, () => this.u8());
          const extra = types.map((t) => this.extraInfo(t));
          if (type === 5) this.i32();
          const meta: Meta = { name, names, types, extra };
          this.metas.set(id, meta);
          const obj: Obj = { cls: name, m: this.values(meta, depth) };
          this.objects.set(id, obj);
          return obj;
        }
        case 1: {
          const id = this.i32();
          const metaId = this.i32();
          const meta = this.metas.get(metaId);
          if (!meta) throw new PdnError('Document is malformed');
          const obj: Obj = { cls: meta.name, m: this.values(meta, depth) };
          this.objects.set(id, obj);
          return obj;
        }
        case 7: {
          const id = this.i32();
          const kind = this.u8();
          const rank = this.i32();
          if (rank < 1 || rank > 8) throw new PdnError('Document is malformed');
          const lengths = Array.from({ length: rank }, () => this.i32());
          if (kind >= 3) for (let i = 0; i < rank; i++) this.i32();
          const t = this.u8();
          const extra = this.extraInfo(t);
          const total = lengths.reduce((a, b) => a * b, 1);
          const arr = this.elements(total, t === 0 ? (extra as number) : undefined, depth);
          this.objects.set(id, arr);
          return arr;
        }
        case 15: {
          const id = this.i32();
          const len = this.i32();
          const p = this.u8();
          const arr = this.elements(len, p, depth);
          this.objects.set(id, arr);
          return arr;
        }
        case 16:
        case 17: {
          const id = this.i32();
          const len = this.i32();
          const arr = this.elements(len, undefined, depth);
          this.objects.set(id, arr);
          return arr;
        }
        default:
          throw new PdnError(`Unsupported record ${type}`);
      }
    }
  }

  private elements(total: number, primitive: number | undefined, depth: number): unknown[] {
    if (total < 0 || total > 10_000_000) throw new PdnError('Document is malformed');
    const out: unknown[] = [];
    while (out.length < total) {
      if (primitive !== undefined) {
        out.push(this.primitive(primitive));
        continue;
      }
      const v = this.record(depth + 1);
      if (v === END) throw new PdnError('Document is malformed');
      if (v instanceof NullRun) for (let i = 0; i < v.count && out.length < total; i++) out.push(null);
      else out.push(v);
    }
    return out;
  }
}

function deref(nrbf: Nrbf, v: unknown): unknown {
  let hops = 0;
  while (v instanceof Ref) {
    if (++hops > 32) throw new PdnError('Document is malformed');
    v = nrbf.objects.get(v.id);
  }
  return v;
}

const norm = (key: string) => key.replace(/^.*[+.]/, '').replace(/^_+/, '').replace(/^<|>.*$/g, '').toLowerCase();

function member(nrbf: Nrbf, obj: unknown, name: string): unknown {
  if (!obj || typeof obj !== 'object' || !('m' in obj)) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of (obj as Obj).m) if (norm(k) === want) return deref(nrbf, v);
  return undefined;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

type Blend = (b: number, s: number) => number;
const BLENDS: Record<string, Blend> = {
  multiply: (b, s) => (b * s) / 255,
  additive: (b, s) => Math.min(255, b + s),
  screen: (b, s) => 255 - ((255 - b) * (255 - s)) / 255,
  darken: (b, s) => Math.min(b, s),
  lighten: (b, s) => Math.max(b, s),
  difference: (b, s) => Math.abs(b - s),
  overlay: (b, s) => (b < 128 ? (2 * b * s) / 255 : 255 - (2 * (255 - b) * (255 - s)) / 255),
};

function blendFor(nrbf: Nrbf, props: unknown): Blend | undefined {
  const op = member(nrbf, props, 'blendOp');
  const label = String(op && typeof op === 'object' && 'cls' in op ? (op as Obj).cls : (member(nrbf, props, 'blendMode') ?? ''));
  const key = label.toLowerCase();
  for (const [name, fn] of Object.entries(BLENDS)) if (key.includes(name)) return fn;
  return undefined;
}

interface LayerInfo {
  width: number;
  height: number;
  stride: number;
  length: number;
  visible: boolean;
  opacity: number;
  blend?: Blend;
}

function readChunks(buf: Buffer, pos: number, length: number): { data: Buffer; pos: number } {
  const need = (n: number) => {
    if (pos + n > buf.length) throw new PdnError('File ended early');
  };
  need(5);
  const format = buf[pos]!;
  const chunkSize = buf.readUInt32BE(pos + 1);
  pos += 5;
  if (chunkSize === 0) throw new PdnError('Document is malformed');
  const out = Buffer.alloc(length);
  const chunks = Math.ceil(length / chunkSize);
  for (let i = 0; i < chunks; i++) {
    need(8);
    const number = buf.readUInt32BE(pos);
    const size = buf.readUInt32BE(pos + 4);
    pos += 8;
    need(size);
    const raw = buf.subarray(pos, pos + size);
    pos += size;
    const at = number * chunkSize;
    if (at >= length) throw new PdnError('Document is malformed');
    const part = format === 0 ? zlib.gunzipSync(raw, { maxOutputLength: chunkSize }) : raw;
    out.set(part.subarray(0, Math.min(part.length, length - at)), at);
  }
  return { data: out, pos };
}

/** Finds where the object stream starts. Some files have two extra bytes in front of it. */
function streamStart(buf: Buffer): number {
  if (buf.toString('latin1', 0, 4) !== 'PDN3') throw new PdnError('Not a Paint.NET document');
  if (buf.length < 12) throw new PdnError('File ended early');
  const headerLen = buf[4]! | (buf[5]! << 8) | (buf[6]! << 16);
  const after = 7 + headerLen;
  for (const start of [after, after + 2]) {
    if (start + 9 <= buf.length && buf[start] === 0 && buf.readInt32LE(start + 5) === -1) return start;
  }
  throw new PdnError('Not a Paint.NET document');
}

export function readPdn(buf: Buffer): Raster {
  const nrbf = new Nrbf(buf, streamStart(buf));
  nrbf.header();
  const root = nrbf.record(0);
  if (root === END || !root || typeof root !== 'object') throw new PdnError('Document is malformed');
  // the stream ends with a MessageEnd record, after which the pixel data begins
  while (nrbf.record(0) !== END);

  const width = num(member(nrbf, root, 'width'));
  const height = num(member(nrbf, root, 'height'));
  if (!width || !height || width < 1 || height < 1 || width * height > MAX_PIXELS) throw new PdnError('Picture is too large or empty');

  const list = member(nrbf, root, 'layers');
  const items = member(nrbf, list, 'items');
  const size = num(member(nrbf, list, 'size')) ?? (Array.isArray(items) ? items.length : 0);
  if (!Array.isArray(items) || size < 1 || size > 400) throw new PdnError('No layers found');

  const layers: LayerInfo[] = [];
  for (let i = 0; i < size; i++) {
    const layer = deref(nrbf, items[i]);
    const surface = member(nrbf, layer, 'surface');
    const props = member(nrbf, layer, 'properties');
    const lw = num(member(nrbf, layer, 'width')) ?? num(member(nrbf, surface, 'width'));
    const lh = num(member(nrbf, layer, 'height')) ?? num(member(nrbf, surface, 'height'));
    const stride = num(member(nrbf, surface, 'stride'));
    const length = num(member(nrbf, member(nrbf, surface, 'scan0'), 'length64'));
    if (!lw || !lh || !stride || !length) throw new PdnError('Layer is malformed');
    if (lw * lh > MAX_PIXELS || length < stride * lh) throw new PdnError('Layer is malformed');
    const visible = member(nrbf, props, 'visible');
    const hidden = member(nrbf, props, 'hidden');
    layers.push({
      width: lw,
      height: lh,
      stride,
      length,
      visible: visible !== false && hidden !== true,
      opacity: Math.max(0, Math.min(255, num(member(nrbf, props, 'opacity')) ?? 255)),
      blend: blendFor(nrbf, props),
    });
  }

  const out = new Uint8Array(width * height * 4);
  let pos = nrbf.pos;
  for (const layer of layers) {
    const { data, pos: next } = readChunks(buf, pos, layer.length);
    pos = next;
    if (!layer.visible || layer.opacity === 0) continue;
    const bpp = Math.round((layer.stride * 8) / layer.width / 8);
    if (bpp !== 4 && bpp !== 3) throw new PdnError('Unsupported pixel format');
    paint(out, width, height, data, layer, bpp);
  }
  return { width, height, data: out };
}

function paint(out: Uint8Array, width: number, height: number, src: Buffer, layer: LayerInfo, bpp: number) {
  const w = Math.min(width, layer.width);
  const h = Math.min(height, layer.height);
  const opacity = layer.opacity / 255;
  const { blend } = layer;
  for (let y = 0; y < h; y++) {
    let s = y * layer.stride;
    let d = y * width * 4;
    for (let x = 0; x < w; x++, s += bpp, d += 4) {
      const sa = (bpp === 4 ? src[s + 3]! / 255 : 1) * opacity;
      if (sa === 0) continue;
      const da = out[d + 3]! / 255;
      const oa = sa + da * (1 - sa);
      for (let c = 0; c < 3; c++) {
        const sc = src[s + 2 - c]!; // stored as BGR
        const dc = out[d + c]!;
        const top = blend && da > 0 ? (1 - da) * sc + da * blend(dc, sc) : sc;
        out[d + c] = Math.round((top * sa + dc * da * (1 - sa)) / oa);
      }
      out[d + 3] = Math.round(oa * 255);
    }
  }
}
