import type { Sharp } from 'sharp';
import type { Detection, FaceMark } from './faceWorker.js';

export type DriftedFace = FaceMark & { distance: number; kind: 'changed' | 'missing' | 'resized' };
export type FaceReport = { checked: number; drifted: DriftedFace[] };
type Image = { width: number; height: number };
type Pt = [number, number];
type Face = Pick<Detection, 'descriptor' | 'x' | 'y' | 'radius' | 'landmarks'>;

/** Calibrated on data\files portraits and sample photos; see the numbers in the task report. */
export const faceThresholds = {
  /** Faces whose box is narrower than this many pixels of the analysed preview give unreliable descriptors. */
  minFacePx: 36,
  /** Euclidean distance between face-api descriptors above which the face is considered a different-looking person. */
  distance: 0.4,
  /** The same limit for faces touching the frame edge, where a crop or clipping makes descriptors noisier. */
  edgeDistance: 0.55,
  /** Descriptor distance above which landmark geometry is consulted as well. */
  geometryAbove: 0.3,
  /** Largest tolerated change of a landmark proportion, in units of jaw width. */
  geometry: 0.08,
  /** A result face matches an original face when centres are within this fraction of the larger radius. */
  matchReach: 1.1,
  /** Largest tolerated ratio between matched face sizes. */
  sizeRatio: 1.9,
};

export function descriptorDistance(a: ArrayLike<number>, b: ArrayLike<number>) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i]! - b[i]!) ** 2;
  return Math.sqrt(sum);
}

const point = (marks: Float32Array, i: number): Pt => [marks[2 * i]!, marks[2 * i + 1]!];
const gap = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const middle = (marks: Float32Array, from: number, to: number): Pt => {
  let x = 0, y = 0;
  for (let i = from; i <= to; i++) { x += marks[2 * i]!; y += marks[2 * i + 1]!; }
  const n = to - from + 1;
  return [x / n, y / n];
};

/** Face proportions, each relative to the jaw width so they survive scaling. Undefined without a full 68-point set. */
export function faceShape(marks?: Float32Array) {
  if (!marks || marks.length < 136) return undefined;
  const jaw = gap(point(marks, 0), point(marks, 16));
  if (!(jaw > 0)) return undefined;
  const eyeHeight = (gap(point(marks, 37), point(marks, 41)) + gap(point(marks, 38), point(marks, 40))
    + gap(point(marks, 43), point(marks, 47)) + gap(point(marks, 44), point(marks, 46))) / 4;
  return {
    eyeSpacing: gap(middle(marks, 36, 41), middle(marks, 42, 47)) / jaw,
    eyeOpen: eyeHeight / jaw,
    mouthWidth: gap(point(marks, 48), point(marks, 54)) / jaw,
    mouthOpen: gap(point(marks, 62), point(marks, 66)) / jaw,
    faceLength: gap(point(marks, 8), point(marks, 27)) / jaw,
    noseMouth: gap(point(marks, 33), point(marks, 51)) / jaw,
  };
}

/** Largest absolute change in any proportion, in units of jaw width. Undefined if either face lacks landmarks. */
export function shapeChange(before?: Float32Array, after?: Float32Array) {
  const a = faceShape(before), b = faceShape(after);
  if (!a || !b) return undefined;
  return Math.max(...(Object.keys(a) as (keyof typeof a)[]).map((key) => Math.abs(a[key] - b[key])));
}

/** Pairs faces of the original and the result by where they sit, in units of image width so a slight crop or resize still lines up. */
export function matchFaces(before: Face[], after: Face[], from: Image, to: Image) {
  const down = (face: Face, size: Image): Pt => [face.x, face.y * size.height / size.width];
  const candidates: { i: number; j: number; score: number }[] = [];
  before.forEach((a, i) => after.forEach((b, j) => {
    const reach = Math.max(a.radius, b.radius);
    const ratio = Math.max(a.radius, b.radius) / Math.min(a.radius, b.radius);
    const offset = gap(down(a, from), down(b, to));
    if (offset <= reach * faceThresholds.matchReach && ratio <= faceThresholds.sizeRatio) candidates.push({ i, j, score: offset / reach });
  }));
  const usedBefore = new Set<number>(), usedAfter = new Set<number>(), pairs: [number, number][] = [];
  for (const { i, j } of candidates.sort((x, y) => x.score - y.score)) {
    if (usedBefore.has(i) || usedAfter.has(j)) continue;
    usedBefore.add(i);
    usedAfter.add(j);
    pairs.push([i, j]);
  }
  return { pairs, unmatched: before.map((_, i) => i).filter((i) => !usedBefore.has(i)) };
}

/** True when a matched pair looks like a different face, or the same face with visibly altered proportions. */
export function isDrifted(distance: number, change?: number, atEdge = false) {
  if (distance >= (atEdge ? faceThresholds.edgeDistance : faceThresholds.distance)) return true;
  return !atEdge && distance >= faceThresholds.geometryAbove && change !== undefined && change >= faceThresholds.geometry;
}

/** Whether the face box reaches the frame edge (within 1.5% of the width). */
export function touchesEdge(face: Face, size: Image) {
  const half = face.radius / 0.62 / 2, margin = 0.015;
  const height = size.height / size.width;
  const y = face.y * height;
  return face.x - half < margin || face.x + half > 1 - margin || y - half < margin || y + half > height - margin;
}

export function compareFaces(before: Face[], after: Face[], from: Image, to: Image): FaceReport {
  const wide = (face: Face, size: Image) => face.radius * size.width / 0.62 >= faceThresholds.minFacePx;
  const usable = before.filter((face) => wide(face, from));
  const { pairs, unmatched } = matchFaces(usable, after, from, to);
  const drifted: DriftedFace[] = [];
  for (const [i, j] of pairs) {
    const a = usable[i]!, b = after[j]!;
    if (!a.descriptor.length || !b.descriptor.length) continue;
    const distance = descriptorDistance(a.descriptor, b.descriptor);
    const atEdge = touchesEdge(a, from) || touchesEdge(b, to);
    if (isDrifted(distance, shapeChange(a.landmarks, b.landmarks), atEdge)) {
      drifted.push({ x: b.x, y: b.y, radius: b.radius, distance: round(distance), kind: 'changed' });
    }
  }
  for (const i of unmatched) {
    const a = usable[i]!;
    drifted.push({ x: a.x, y: a.y, radius: a.radius, distance: 0, kind: 'missing' });
  }
  return { checked: usable.length, drifted };
}

const round = (value: number) => Math.round(value * 1000) / 1000;

type Detector = { inspect: (image: Sharp, size?: number) => Promise<Detection[]> };

/** Compares faces in the untouched original with those in an enhancement result. Both images must already be oriented. */
export async function checkFaces(detector: Detector, original: Sharp, result: Sharp): Promise<FaceReport> {
  // Sizes as seen by the detector, so pixel thresholds apply to the downscaled preview.
  const dims = async (image: Sharp) => {
    const meta = await image.metadata();
    const { width, height } = meta.autoOrient ?? meta;
    const scale = Math.min(1, 1280 / Math.max(width, height));
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
  };
  const before = await detector.inspect(original);
  if (!before.length) return { checked: 0, drifted: [] };
  const after = await detector.inspect(result);
  return compareFaces(before, after, await dims(original), await dims(result));
}
