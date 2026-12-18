import type { Stats } from 'node:fs';
import sharp, { type OverlayOptions, type Sharp } from 'sharp';
import { compareFaces, matchFaces, type DriftedFace, type FaceReport } from './faceCheck.js';
import type { Detection } from './faceWorker.js';
import type { People } from './people.js';

export type Level = 'sharp' | 'soft' | 'blurry';
type Box = { x: number; y: number; radius: number };
type Size = { width: number; height: number };
type Detector = { inspect: (image: Sharp, size?: number) => Promise<Detection[]> };
type Source = { abs: string; stat: Stats; name: string };

export const faceQuality = {
  /** Re-blur ratio at or above this is crisp. Between the two limits the face is soft but usable. */
  sharp: 1.8,
  soft: 1.3,
  /** A face narrower than this many pixels cannot be improved, whatever its sharpness. */
  minPx: 40,
  /** A shot sent as a reference should be at least this wide. */
  referencePx: 72,
  /** Most shots of one person, and in total per photo. */
  perPerson: 3,
  total: 8,
  /** A head this much bigger or smaller than in the original is put back to size, within these limits (as result ÷ original). */
  headTolerance: 0.1,
  headMin: 0.7,
  headMax: 1.4,
};

export type Shot = { face: string; path: string; level: Level; pinned: boolean; banned: boolean; px: number; score: number; jpeg?: Buffer };
export type PlanFace = Box & { level: Level; px: number; person?: string; name?: string };
export type FacePlan = {
  faces: PlanFace[];
  people: { id: string; name: string; shots: Shot[]; options: Shot[] }[];
  detections: Detection[];
  size: Size;
};

const boxSide = (face: Box, width: number) => face.radius * width / 0.62;

async function orientedSize(image: Sharp): Promise<Size> {
  const meta = await image.metadata();
  const { width, height } = meta.autoOrient ?? meta;
  return { width, height };
}

/** Square crop around a face, `margin` times the face box. Clamped to the picture. */
function cropAround(image: Sharp, face: Box, size: Size, margin: number) {
  const side = boxSide(face, size.width) * margin;
  const left = Math.max(0, Math.round(face.x * size.width - side / 2));
  const top = Math.max(0, Math.round(face.y * size.height - side / 2));
  const width = Math.min(size.width - left, Math.round(side));
  const height = Math.min(size.height - top, Math.round(side));
  return width >= 8 && height >= 8 ? image.clone().extract({ left, top, width, height }) : undefined;
}

function energy(gray: Uint8Array, width: number, height: number) {
  let sum = 0;
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const i = y * width + x;
      const dx = gray[i + 1]! - gray[i]!, dy = gray[i + width]! - gray[i]!;
      sum += dx * dx + dy * dy;
    }
  }
  return sum;
}

/**
 * How much fine detail a face holds, as the ratio between its edge energy and that of a re-blurred copy.
 * A face that is already blurry barely changes when blurred again, so its ratio stays near 1.
 */
export async function blurRatio(face: Sharp) {
  const { data, info } = await face.clone().resize(192, 192, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha().extractChannel('green').raw().toBuffer({ resolveWithObject: true });
  const blurred = await sharp(data, { raw: { width: info.width, height: info.height, channels: 1 } }).blur(1.5).toColourspace('b-w').raw().toBuffer();
  const before = energy(data, info.width, info.height);
  const after = energy(blurred, info.width, info.height);
  return after > 0 ? before / after : 1;
}

export const levelOf = (ratio: number, px: number): Level =>
  px < faceQuality.minPx ? 'blurry' : ratio >= faceQuality.sharp ? 'sharp' : ratio >= faceQuality.soft ? 'soft' : 'blurry';

export async function measureFace(image: Sharp, face: Box, size: Size) {
  const px = Math.round(boxSide(face, size.width));
  const crop = cropAround(image, face, size, 1);
  const score = crop ? await blurRatio(crop) : 1;
  return { px, score, level: levelOf(score, px) };
}

const reference = new Map<string, Shot>();

async function cutShot(source: Source, face: Box & { id: string }, load: (source: Source) => Promise<Sharp>): Promise<Shot | undefined> {
  const key = `${face.id}:${source.stat.mtimeMs}:${source.stat.size}`;
  const cached = reference.get(key);
  if (cached) return { ...cached };
  const image = await load(source);
  const size = await orientedSize(image);
  const measured = await measureFace(image, face, size);
  const crop = cropAround(image, face, size, 1.6);
  if (!crop) return undefined;
  const jpeg = await crop.resize(512, 512, { fit: 'inside', withoutEnlargement: true }).removeAlpha().jpeg({ quality: 90 }).toBuffer();
  const shot: Shot = { face: face.id, path: '', level: measured.level, pinned: false, banned: false, px: measured.px, score: measured.score, jpeg };
  reference.set(key, shot);
  if (reference.size > 160) reference.delete(reference.keys().next().value!);
  return { ...shot };
}

const rank = { sharp: 2, soft: 1, blurry: 0 } as const;

/** The best untouched shots of one person from other photos. Pinned shots lead and banned ones are never chosen. */
async function shotsFor(
  people: People, person: string, except: string, sourceOf: (rel: string) => Promise<Source | undefined>, load: (source: Source) => Promise<Sharp>,
) {
  const seen = new Set<string>();
  const cut: Shot[] = [];
  for (const candidate of people.referenceCandidates(person, except)) {
    if (seen.has(candidate.path) && candidate.pref !== 'pin') continue;
    seen.add(candidate.path);
    try {
      const source = await sourceOf(candidate.path);
      const shot = source && await cutShot(source, candidate, load);
      if (shot) cut.push({ ...shot, path: candidate.path, pinned: candidate.pref === 'pin', banned: candidate.pref === 'ban' });
    } catch {
      // A missing or unreadable photo just isn't a candidate.
    }
  }
  const usable = (s: Shot) => !s.banned && (s.pinned || (s.level !== 'blurry' && s.px >= faceQuality.referencePx));
  const quality = (s: Shot) => s.score * Math.min(1, s.px / 160) + rank[s.level];
  const ordered = [...cut].filter(usable).sort((a, b) => Number(b.pinned) - Number(a.pinned) || quality(b) - quality(a));
  const shots = ordered.slice(0, Math.max(faceQuality.perPerson, ordered.filter((s) => s.pinned).length));
  const chosen = new Set(shots.map((s) => s.face));
  return { shots, options: cut.filter((s) => !chosen.has(s.face)) };
}

/**
 * Finds the faces in the untouched photo, how sharp each one is, who they are, and the best other photos of those people.
 * `baseline` is the first saved copy (or the current picture if it has no history).
 */
export async function planFaces(
  detector: Detector, people: People, rel: string, baseline: Sharp,
  sourceOf: (rel: string) => Promise<Source | undefined>, load: (source: Source) => Promise<Sharp>,
): Promise<FacePlan> {
  const size = await orientedSize(baseline);
  const detections = await detector.inspect(baseline);
  const tagged = people.facesIn(rel);
  const named = tagged.map((t) => ({ ...t, descriptor: new Float32Array() }));
  const { pairs } = matchFaces(detections, named, size, size);
  const who = new Map(pairs.map(([i, j]) => [i, tagged[j]!]));
  const faces: PlanFace[] = [];
  for (const [i, d] of detections.entries()) {
    const measured = await measureFace(baseline, d, size);
    const owner = who.get(i);
    faces.push({ x: d.x, y: d.y, radius: d.radius, level: measured.level, px: measured.px, person: owner?.person, name: owner?.name });
  }
  const order = [...new Map(faces.filter((f) => f.person).map((f) => [f.person!, f.name!])).entries()];
  const result: FacePlan['people'] = [];
  for (const [id, name] of order) {
    result.push({ id, name, ...await shotsFor(people, id, rel, sourceOf, load) });
  }
  return { faces, people: result, detections, size };
}

const word = (value: number, low: string, mid: string, high: string) => value < 0.34 ? low : value > 0.66 ? high : mid;
const where = (face: Box) => {
  const row = face.y < 0.34 ? 'upper' : face.y > 0.66 ? 'lower' : 'middle';
  const column = word(face.x, 'left', 'center', 'right');
  return row === 'middle' ? (column === 'center' ? 'center' : column) : column === 'center' ? row : `${row} ${column}`;
};

/** The extra reference pictures and the written guidance that goes with them. Names are never sent. */
export function referenceGuidance(plan: FacePlan) {
  const images: Buffer[] = [];
  const lines: string[] = [];
  const letters = 'ABCDEFGH';
  let label = 0;
  for (const person of plan.people) {
    const room = faceQuality.total - images.length;
    const shots = person.shots.filter((s) => s.jpeg).slice(0, Math.max(0, room));
    if (!shots.length) continue;
    const spots = plan.faces.filter((f) => f.person === person.id).map(where).join(' and ');
    const heads = plan.faces.filter((f) => f.person === person.id).map((f) => `${Math.round(f.radius / 0.62 * 100)}%`).join(' and ');
    const first = images.length + 2;
    images.push(...shots.map((s) => s.jpeg!));
    const range = shots.length === 1 ? `image ${first}` : `images ${first} to ${first + shots.length - 1}`;
    lines.push(`• Person ${letters[label++] ?? label}: ${range}. In the photo to enhance this person is at the ${spots}, with a head about ${heads} of the image width.`);
  }
  const blurry = plan.faces.filter((f) => f.level === 'blurry').map(where);
  const parts: string[] = [];
  if (lines.length) {
    parts.push(`REFERENCE PHOTOS. Image 1 is the photo to enhance. The other images are separate close-ups of people in it, shown at a different scale. Use them only to learn what each person's face really looks like, so the faces in image 1 are sharpened to match. Never paste a reference in, and keep every pose, expression and angle from image 1.\nHEAD SIZE IS LOCKED: every head must keep exactly the size, position and tilt it has in image 1, whatever size the face has in a close-up. Do not enlarge, shrink, crop or reframe anything; the composition must match image 1.\n${lines.join('\n')}`);
  }
  if (blurry.length) {
    parts.push(`Too blurry to improve: the face at the ${blurry.join(', the face at the ')}. Leave ${blurry.length === 1 ? 'it' : 'them'} exactly as in image 1. Do not redraw, sharpen, reshape or replace ${blurry.length === 1 ? 'it' : 'them'}.`);
  }
  return { images, text: parts.join('\n\n'), people: lines.length, blurry: blurry.length };
}

type Patch = { from: Box; to: Box };
/** `target` is where a head sits in the original, `current` where the model drew it. */
export type Fix = { target: Box; current: Box };

const REACH = 2.2;

/** Where a head would be rescaled in the result, and whether that fits inside the picture and the allowed range. */
function reframeSpan(fix: Fix, size: Size) {
  const ratio = fix.current.radius / fix.target.radius;
  const side = Math.round(boxSide(fix.target, size.width) * REACH);
  const from = Math.round(side * ratio);
  const corner = (c: number, extent: number, span: number) => Math.round(c * extent - span / 2);
  const dest = { left: corner(fix.target.x, size.width, side), top: corner(fix.target.y, size.height, side) };
  const src = { left: corner(fix.current.x, size.width, from), top: corner(fix.current.y, size.height, from) };
  const inside = (p: { left: number; top: number }, span: number) =>
    p.left >= 0 && p.top >= 0 && p.left + span <= size.width && p.top + span <= size.height;
  const ok = ratio >= faceQuality.headMin && ratio <= faceQuality.headMax && side >= 16 && from >= 8 && inside(dest, side) && inside(src, from);
  return { ratio, side, from, dest, src, ok };
}

/** The faces whose head size is off by more than the tolerance, and whether each can be put back. */
export const headSizeOff = (fix: Fix) => Math.abs(fix.current.radius / fix.target.radius - 1) > faceQuality.headTolerance;
export const canReframe = (fix: Fix, size: Size) => reframeSpan(fix, size).ok;

const feather = (width: number, height: number, cx: number, cy: number, radius: number) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs>
  <radialGradient id="g" gradientUnits="userSpaceOnUse" cx="${cx}" cy="${cy}" r="${radius}">
  <stop offset="0.7" stop-color="#fff" stop-opacity="1"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>
  <rect width="${width}" height="${height}" fill="url(#g)"/></svg>`);

/**
 * Puts heads the model resized back to the original size and place, and swaps blurry faces for cleaned-up patches
 * of the untouched photo. Edges are soft. Keeps the picture size and format.
 */
export async function blendFaces(result: Buffer, baseline: Sharp, patches: Patch[], ext: string, fixes: Fix[] = []) {
  if (!patches.length && !fixes.length) return result;
  const source = patches.length ? await orientedSize(baseline) : { width: 0, height: 0 };
  const out = sharp(result);
  const meta = await out.metadata();
  const target = { width: meta.width, height: meta.height };
  const overlays: OverlayOptions[] = [];
  for (const fix of fixes) {
    const span = reframeSpan(fix, target);
    if (!span.ok) continue;
    const piece = await sharp(result).extract({ ...span.src, width: span.from, height: span.from })
      .resize(span.side, span.side, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().png().toBuffer();
    const soft = await sharp(piece).ensureAlpha()
      .composite([{ input: feather(span.side, span.side, span.side / 2, span.side / 2, span.side / 2), blend: 'dest-in' }]).png().toBuffer();
    overlays.push({ input: soft, ...span.dest });
  }
  for (const { from, to } of patches) {
    const k = boxSide(to, target.width) / boxSide(from, source.width);
    const side = boxSide(from, source.width) * 1.5;
    const cx = from.x * source.width, cy = from.y * source.height;
    const x0 = Math.max(0, Math.round(cx - side / 2)), x1 = Math.min(source.width, Math.round(cx + side / 2));
    const y0 = Math.max(0, Math.round(cy - side / 2)), y1 = Math.min(source.height, Math.round(cy + side / 2));
    if (x1 - x0 < 8 || y1 - y0 < 8 || !(k > 0)) continue;
    const dw = Math.max(1, Math.round((x1 - x0) * k)), dh = Math.max(1, Math.round((y1 - y0) * k));
    const centre = [to.x * target.width, to.y * target.height] as const;
    const left = Math.round(centre[0] + (x0 - cx) * k), top = Math.round(centre[1] + (y0 - cy) * k);
    const keep = {
      left: Math.max(0, left), top: Math.max(0, top),
      right: Math.min(target.width, left + dw), bottom: Math.min(target.height, top + dh),
    };
    if (keep.right - keep.left < 8 || keep.bottom - keep.top < 8) continue;
    const region = { left: keep.left - left, top: keep.top - top, width: keep.right - keep.left, height: keep.bottom - keep.top };

    // Calm the noise and compression in the old patch, then match the new photo's brightness and colour.
    const patch = await baseline.clone().extract({ left: x0, top: y0, width: x1 - x0, height: y1 - y0 })
      .resize(dw, dh, { fit: 'fill', kernel: 'lanczos3' }).removeAlpha().median(3).sharpen({ sigma: 0.8, m1: 0.6, m2: 1 })
      .png().toBuffer();
    const near = await sharp(result).extract({ left: keep.left, top: keep.top, width: region.width, height: region.height }).removeAlpha().stats();
    const old = await sharp(patch).extract(region).stats();
    const gain = old.channels.slice(0, 3).map((c, i) => c.mean ? Math.min(1.15, Math.max(0.85, near.channels[i]!.mean / c.mean)) : 1);
    const matched = sharp(patch).linear(gain, [0, 0, 0]);

    const radius = side * k / 2;
    const mask = feather(dw, dh, (cx - x0) * k, (cy - y0) * k, radius);
    const feathered = await matched.ensureAlpha().composite([{ input: mask, blend: 'dest-in' }]).extract(region).png().toBuffer();
    overlays.push({ input: feathered, left: keep.left, top: keep.top });
  }
  if (!overlays.length) return result;
  const merged = out.composite(overlays);
  if (ext === 'jpg' || ext === 'jpeg') merged.jpeg({ quality: 96, chromaSubsampling: '4:4:4' });
  else if (ext === 'webp') merged.webp({ lossless: true });
  else if (ext === 'avif') merged.avif({ quality: 95 });
  else merged.png({ compressionLevel: 6 });
  return merged.toBuffer();
}

/**
 * Brings blurry faces back from the untouched photo, then checks the faces that the model was allowed to work on.
 * Falls back to the plain result when the result has no matching faces.
 */
export async function finishFaces(
  detector: Detector, plan: FacePlan, baseline: Sharp, data: Buffer, ext: string,
): Promise<{ data: Buffer; report: FaceReport; blended: number; resized: number }> {
  const after = await detector.inspect(sharp(data));
  const meta = await sharp(data).metadata();
  const to = { width: meta.width, height: meta.height };
  const scale = (size: Size) => { const k = Math.min(1, 1280 / Math.max(size.width, size.height)); return { width: size.width * k, height: size.height * k }; };
  const { pairs } = matchFaces(plan.detections, after, scale(plan.size), scale(to));
  const match = new Map(pairs);

  // Heads the model drew bigger or smaller than in the original are put back to their original size.
  const fixes: Fix[] = [];
  const fixed = new Set<number>();
  const stuck: DriftedFace[] = [];
  plan.detections.forEach((d, i) => {
    const hit = match.get(i);
    if (hit === undefined || d.radius * plan.size.width / 0.62 < faceQuality.minPx) return;
    const fix = { target: d, current: after[hit]! };
    if (!headSizeOff(fix)) return;
    if (canReframe(fix, to)) { fixes.push(fix); fixed.add(i); }
    else stuck.push({ x: fix.current.x, y: fix.current.y, radius: fix.current.radius, distance: 0, kind: 'resized' });
  });

  const patches: Patch[] = [];
  plan.detections.forEach((d, i) => {
    if (plan.faces[i]!.level !== 'blurry') return;
    const hit = match.get(i);
    patches.push({ from: d, to: hit === undefined || fixed.has(i) ? d : after[hit]! });
  });
  const blendedData = await blendFaces(data, baseline, patches, ext, fixes);
  const final = fixes.length || patches.length ? await detector.inspect(sharp(blendedData)) : after;
  const kept = plan.detections.filter((_, i) => plan.faces[i]!.level !== 'blurry');
  const report = compareFaces(kept, final, scale(plan.size), scale(to));
  report.drifted.push(...stuck);
  return { data: blendedData, report, blended: patches.length, resized: fixes.length };
}
