import { describe, expect, it } from 'vitest';
import { compareFaces, faceShape, isDrifted, matchFaces, shapeChange } from '../src/faceCheck.js';

const desc = (distance: number) => Float32Array.from({ length: 128 }, (_, i) => (i === 0 ? distance : 0));

// A 68-point layout (units of image width) around a centre, with a tunable mouth width.
function marks(cx: number, cy: number, jaw = 0.2, mouth = 0.4) {
  const out = new Float32Array(136);
  const set = (i: number, x: number, y: number) => { out[2 * i] = cx + x * jaw; out[2 * i + 1] = cy + y * jaw; };
  for (let i = 0; i < 68; i++) set(i, 0, 0);
  set(0, -0.5, -0.1); set(16, 0.5, -0.1); set(8, 0, 0.6); set(27, 0, -0.2);
  for (let i = 36; i <= 41; i++) set(i, -0.25, -0.2);
  for (let i = 42; i <= 47; i++) set(i, 0.25, -0.2);
  set(37, -0.25, -0.22); set(41, -0.25, -0.18); set(38, -0.25, -0.22); set(40, -0.25, -0.18);
  set(43, 0.25, -0.22); set(47, 0.25, -0.18); set(44, 0.25, -0.22); set(46, 0.25, -0.18);
  set(33, 0, 0.1); set(51, 0, 0.25); set(62, 0, 0.3); set(66, 0, 0.32);
  set(48, -mouth / 2, 0.3); set(54, mouth / 2, 0.3);
  return out;
}

const face = (x: number, y: number, distanceFromOriginal = 0, radius = 0.1, landmarks?: Float32Array) =>
  ({ x, y, radius, descriptor: desc(distanceFromOriginal), landmarks });
const size = { width: 1000, height: 1000 };

describe('face drift classification', () => {
  it('keeps faithful faces and flags different-looking ones', () => {
    const before = [face(0.3, 0.4), face(0.7, 0.4)];
    const faithful = [face(0.3, 0.4, 0.15), face(0.7, 0.4, 0.3)];
    expect(compareFaces(before, faithful, size, size)).toEqual({ checked: 2, drifted: [] });
    const swapped = [face(0.3, 0.4, 0.15), face(0.7, 0.4, 0.7)];
    expect(compareFaces(before, swapped, size, size)).toEqual({
      checked: 2,
      drifted: [{ x: 0.7, y: 0.4, radius: 0.1, distance: 0.7, kind: 'changed' }],
    });
  });

  it('reports a face that has no counterpart as missing at its original position', () => {
    const report = compareFaces([face(0.3, 0.4), face(0.7, 0.4)], [face(0.3, 0.4)], size, size);
    expect(report.drifted).toEqual([{ x: 0.7, y: 0.4, radius: 0.1, distance: 0, kind: 'missing' }]);
  });

  it('matches faces through a crop and upscale using normalized positions', () => {
    // The result is a 10% centre crop, so faces move outward and grow by 1.25.
    const before = [face(0.4, 0.4, 0, 0.08)];
    const after = [face(0.375, 0.375, 0.1, 0.1)];
    const report = compareFaces(before, after, size, { width: 2000, height: 2000 });
    expect(report).toEqual({ checked: 1, drifted: [] });
    expect(matchFaces(before, [face(0.8, 0.8, 0, 0.1)], size, size).unmatched).toEqual([0]);
  });

  it('ignores faces too small to describe reliably', () => {
    const tiny = face(0.5, 0.5, 0, 0.01);
    expect(compareFaces([tiny], [], size, size)).toEqual({ checked: 0, drifted: [] });
  });

  it('uses a looser distance at the frame edge', () => {
    expect(isDrifted(0.45)).toBe(true);
    expect(isDrifted(0.45, undefined, true)).toBe(false);
    expect(isDrifted(0.6, undefined, true)).toBe(true);
  });

  it('flags changed landmark geometry only when descriptors have also moved', () => {
    const wide = marks(0.5, 0.5, 0.2, 0.6), normal = marks(0.5, 0.5, 0.2, 0.4);
    const change = shapeChange(normal, wide)!;
    expect(change).toBeGreaterThan(0.08);
    expect(shapeChange(normal, marks(0.5, 0.5, 0.2, 0.41))!).toBeLessThan(0.08);
    expect(isDrifted(0.2, change)).toBe(false);
    expect(isDrifted(0.33, change)).toBe(true);
    expect(isDrifted(0.33, 0.02)).toBe(false);
    const report = compareFaces([face(0.5, 0.5, 0, 0.1, normal)], [face(0.5, 0.5, 0.33, 0.1, wide)], size, size);
    expect(report.drifted.map((d) => d.kind)).toEqual(['changed']);
  });

  it('measures proportions relative to jaw width so scaling does not matter', () => {
    const small = faceShape(marks(0.5, 0.5, 0.1))!, large = faceShape(marks(0.5, 0.5, 0.3))!;
    for (const key of Object.keys(small) as (keyof typeof small)[]) expect(small[key]).toBeCloseTo(large[key], 4);
    expect(faceShape(new Float32Array(10))).toBeUndefined();
  });
});
