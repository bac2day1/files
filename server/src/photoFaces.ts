import { setImmediate } from 'node:timers/promises';
import sharp, { type Sharp } from 'sharp';
import type { FaceMark } from './faceWorker.js';
import type { FaceDetector } from './people.js';
import type { Enhancement } from './photoProviders.js';

type Size = { width: number; height: number };
type Match = FaceMark & { dx: number; dy: number };

// Compare the whole local pattern, independent of exposure. Move the original
// as a unit: fitting individual eyes or lips would copy the editor's expression.
function align(face: FaceMark, other: FaceMark | undefined, before: Buffer, after: Buffer, { width, height }: Size) {
  const r = face.radius * width;
  const x = Math.round(face.x * width), y = Math.round(face.y * height);
  const step = Math.max(1, Math.round(r / 12));
  const reach = Math.ceil(r * 0.42);
  const mx = other ? Math.round((other.x - face.x) * width) : 0;
  const my = other ? Math.round((other.y - face.y) * height) : 0;
  let best = -1, dx = mx, dy = my;
  function search(cx: number, cy: number, range: number, stride: number) {
    for (let j = cy - range; j <= cy + range; j += stride) {
      for (let i = cx - range; i <= cx + range; i += stride) {
        let a = 0, b = 0, aa = 0, bb = 0, ab = 0, n = 0;
        for (let v = y - Math.floor(r); v <= y + r; v += step) {
          if (v < 0 || v >= height || v + j < 0 || v + j >= height) continue;
          for (let u = x - Math.floor(r); u <= x + r; u += step) {
            if (u < 0 || u >= width || u + i < 0 || u + i >= width) continue;
            const l = before[v * width + u]!, h = after[(v + j) * width + u + i]!;
            a += l; b += h; aa += l * l; bb += h * h; ab += l * h; n++;
          }
        }
        if (n < 64 || aa * n - a * a < 16 * n * n || bb * n - b * b < 16 * n * n) continue;
        const score = (ab * n - a * b) / Math.sqrt((aa * n - a * a) * (bb * n - b * b));
        if (score > best) { best = score; dx = i; dy = j; }
      }
    }
  }
  search(mx, my, reach, step);
  if (step > 1) search(dx, dy, step, Math.max(1, Math.floor(step / 6)));
  // A change in exposure alone can lose a detection. In that case require
  // a strong match to the original patch at almost the same position.
  if (best < (other ? 0.62 : 0.88)) return;
  return { ...face, dx: dx / width, dy: dy / height };
}

export async function matchFaces(detector: FaceDetector, original: Sharp, edited: Sharp) {
  const source = await detector.locate(original);
  const target = await detector.locate(edited);
  const matches: Match[] = [];
  if (!source.length) return { matches, missed: target.length };
  const { width, height } = (await original.metadata()).autoOrient;
  const output = await edited.metadata();
  if (Math.abs(width * output.height / (height * output.width) - 1) > 0.04) {
    return { matches, missed: Math.max(source.length, target.length) };
  }
  const { data: before, info } = await original.clone().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  const after = await edited.clone().resize(info.width, info.height, { fit: 'fill' }).removeAlpha().greyscale().raw().toBuffer();
  let paired = 0;
  const nearby = (a: FaceMark, b: FaceMark) =>
    Math.max(a.radius, b.radius) < Math.min(a.radius, b.radius) * 1.55 &&
    Math.hypot(a.x - b.x, (a.y - b.y) * height / width) < (a.radius + b.radius) * 0.45;
  for (const face of source) {
    const candidates = target.filter((other) => nearby(face, other));
    const other = candidates[0];
    if (candidates.length > 1 || (other && source.some((f) => f !== face && nearby(f, other)))) continue;
    const match = align(face, other, before, after, info);
    if (match) {
      matches.push(match);
      if (other) paired++;
    }
  }
  return { matches, missed: Math.max(source.length - matches.length, target.length - paired) };
}

// A blurred, coarse light map transfers broad shadows and channel shifts,
// never the editor's sharp edges, eye details or skin texture.
async function lightingChange(original: Sharp, edited: Sharp) {
  const side = 7;
  const map = (image: Sharp) => image.resize(side, side, { fit: 'fill' }).removeAlpha().toColourspace('srgb').blur(0.95).raw().toBuffer();
  const [from, to] = await Promise.all([map(original), map(edited)]);
  const delta = Int16Array.from(from, (value, i) => Math.max(-80, Math.min(80, to[i]! - value)));
  return (x: number, y: number, c: number) => {
    const u = Math.max(0, x * side - 0.5), v = Math.max(0, y * side - 0.5);
    const i = Math.floor(u), j = Math.floor(v);
    const k = (j * side + i) * 3 + c;
    const right = i < side - 1 ? 3 : 0, down = j < side - 1 ? side * 3 : 0;
    return (delta[k]! * (1 - u + i) + delta[k + right]! * (u - i)) * (1 - v + j)
      + (delta[k + down]! * (1 - u + i) + delta[k + down + right]! * (u - i)) * (v - j);
  };
}

type Enlarge = (crop: Sharp, width: number, height: number, ratio: number) => Promise<Sharp | undefined>;

const luma = (rgb: Uint8Array | Uint8ClampedArray, index: number) =>
  0.213 * rgb[index]! + 0.715 * rgb[index + 1]! + 0.072 * rgb[index + 2]!;

// The source range separates sustained edges from grain. Compare the shape
// around each edge before borrowing contrast from the editor.
function edgeResponse(source: Buffer, guide: Buffer, p: number, neighbors: Int32Array) {
  let dot = 0, a = 0, b = 0;
  let low = source[p]!, high = low;
  for (let k = 0; k < neighbors.length; k++) {
    const q = neighbors[k]!;
    low = Math.min(low, source[q]!);
    high = Math.max(high, source[q]!);
    const x = source[q]! - source[p]!, y = guide[q]! - guide[p]!;
    dot += x * y;
    a += x * x;
    b += y * y;
  }
  const support = Math.min(1, Math.max(0, (high - low - 5) / 15));
  const agreement = a < 100 || b < 100 ? 0 : Math.min(1, Math.max(0, (dot / Math.sqrt(a * b) - 0.9) / 0.09));
  return { support, agreement };
}

// Work at the final output size, after any full-frame upscaling.
export async function protectFaces(original: Sharp, edited: Sharp, matches: Match[], extras: Enhancement[], enlarge: Enlarge) {
  const size = (await original.metadata()).autoOrient;
  const mono = extras.includes('mono');
  const strength = extras.includes('blurry') ? 1.6 : 1.1;
  const { data, info } = await edited.toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
  for (const { x, y, radius, dx, dy } of matches) {
    const rx = radius * 1.1, ry = radius * 1.26 * width / height;
    // Snap to original pixel boundaries first: rounding the output crop first
    // can shift facial detail by several pixels on a 4x enlargement.
    const sx = Math.ceil(Math.max(0, x - rx, -dx) * size.width);
    const sy = Math.ceil(Math.max(0, y - ry, -dy) * size.height);
    const endX = Math.floor(Math.min(1, x + rx, 1 - dx) * size.width);
    const endY = Math.floor(Math.min(1, y + ry, 1 - dy) * size.height);
    const sw = endX - sx, sh = endY - sy;
    const left = Math.round((sx / size.width + dx) * width);
    const top = Math.round((sy / size.height + dy) * height);
    const w = Math.round((endX / size.width + dx) * width) - left;
    const h = Math.round((endY / size.height + dy) * height) - top;
    const crop = original.clone().extract({ left: sx, top: sy, width: sw, height: sh }).removeAlpha().toColourspace('srgb');
    if (mono) crop.modulate({ saturation: 0 });
    const target = sharp(data, { raw: info }).extract({ left, top, width: w, height: h });
    const light = await lightingChange(crop.clone(), target.clone());
    const enlarged = await enlarge(crop, sw, sh, w / sw);
    const resize = { width: w, height: h, fit: 'fill' as const, kernel: 'lanczos3' as const };
    if (mono && enlarged) enlarged.modulate({ saturation: 0 });
    const reference = await crop.resize(resize).raw().toBuffer();
    const detail = enlarged ? await enlarged.resize(resize).raw().toBuffer() : reference;
    const sigma = Math.min(4.5, Math.max(1.5, w / 110, 1.25 * w / sw));
    const gain = strength * Math.min(1, sigma / 3);
    const local = sharp(detail, { raw: { width: w, height: h, channels: 3 } });
    const luminance = (image: Sharp) => image.removeAlpha().greyscale().blur(sigma).raw().toBuffer();
    const [smooth, broad, guide] = await Promise.all([
      local.clone().blur(Math.max(0.75, sigma / 2.8)).raw().toBuffer(),
      luminance(local),
      luminance(target),
    ]);
    const reach = Math.ceil(sigma);
    const shift = new Float32Array(3);
    const neighbors = new Int32Array(4);
    const rowsPerTurn = Math.max(1, Math.floor(200_000 / w));
    for (let j = 0; j < h; j++) {
      if (j && j % rowsPerTurn === 0) await setImmediate();
      const v = ((top + j + 0.5) / height - y - dy) / ry;
      for (let i = 0; i < w; i++) {
        const u = ((left + i + 0.5) / width - x - dx) / rx;
        const d = u * u + v * v;
        if (d >= 1) continue;
        const t = Math.min(1, (1 - d) / 0.5);
        const weight = t * t * (3 - 2 * t);
        const dest = ((top + j) * width + left + i) * channels;
        const p = j * w + i;
        const src = p * 3;
        neighbors[0] = p - Math.min(reach, i);
        neighbors[1] = p + Math.min(reach, w - 1 - i);
        neighbors[2] = p - Math.min(reach, j) * w;
        neighbors[3] = p + Math.min(reach, h - 1 - j) * w;
        const { support, agreement } = edgeResponse(broad, guide, p, neighbors);
        const edge = luma(smooth, src) - broad[p]!;
        const localHigh = luma(detail, src) - broad[p]!;
        const high = luma(pixels, dest) - guide[p]!;
        const boost = support * Math.max(-16, Math.min(16, gain * edge));
        const aligned = high * localHigh > 0 && Math.abs(high) > Math.abs(localHigh)
          ? agreement * Math.max(-48, Math.min(48, high - localHigh)) : 0;
        const contrast = Math.abs(aligned) > Math.abs(boost) ? aligned : boost;
        // Where the editor changed the feature, keep the original plus light.
        let disagreement = 0;
        for (let c = 0; c < 3; c++) {
          shift[c] = light((i + 0.5) / w, (j + 0.5) / h, c);
          disagreement = Math.max(disagreement, Math.abs(pixels[dest + c]! - reference[src + c]! - shift[c]!));
        }
        const trust = Math.min(1, Math.max(0, (80 - disagreement) / 45));
        for (let channel = 0; channel < 3; channel++) {
          const index = src + channel;
          const base = detail[index]! + (smooth[index]! - detail[index]!) * (1 - support) * 0.75;
          const lit = reference[index]! + trust * (base + contrast - reference[index]!) + shift[channel]!;
          pixels[dest + channel] = pixels[dest + channel]! * (1 - weight) + lit * weight;
        }
      }
    }
  }
  return sharp(data, { raw: info });
}
