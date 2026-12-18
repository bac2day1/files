import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { blendFaces, blurRatio, canReframe, headSizeOff, levelOf, referenceGuidance, type FacePlan, type Shot } from '../src/faceRefs.js';

const noise = (size: number) => {
  const data = Buffer.alloc(size * size * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * 2654435761) >>> 24;
  return sharp(data, { raw: { width: size, height: size, channels: 3 } });
};

const shot = (face: string, level: Shot['level'] = 'sharp'): Shot =>
  ({ face, path: `${face}.jpg`, level, pinned: false, banned: false, px: 120, score: 2, jpeg: Buffer.from(face) });

describe('face reference shots', () => {
  it('tells crisp faces from blurred ones', async () => {
    const crisp = await blurRatio(noise(160));
    const small = await noise(160).resize(12, 12).raw().toBuffer();
    const smooth = await sharp(small, { raw: { width: 12, height: 12, channels: 3 } }).resize(160, 160, { kernel: 'cubic' }).png().toBuffer();
    const blurred = await blurRatio(sharp(smooth));
    expect(crisp).toBeGreaterThan(blurred);
    expect(levelOf(crisp, 120)).toBe('sharp');
    expect(levelOf(blurred, 120)).toBe('blurry');
    expect(levelOf(crisp, 20)).toBe('blurry');
  });

  it('writes neutral guidance and caps the pictures sent', () => {
    const plan: FacePlan = {
      faces: [
        { x: 0.2, y: 0.5, radius: 0.1, level: 'sharp', px: 100, person: 'a', name: 'Ash' },
        { x: 0.8, y: 0.5, radius: 0.1, level: 'blurry', px: 30 },
      ],
      people: [{ id: 'a', name: 'Ash', shots: [shot('1'), shot('2')], options: [] }, { id: 'b', name: 'Birch', shots: Array.from({ length: 9 }, (_, i) => shot(`b${i}`)), options: [] }],
      detections: [],
      size: { width: 100, height: 100 },
    };
    const { images, text, blurry, people } = referenceGuidance(plan);
    expect(images).toHaveLength(8);
    expect(people).toBe(2);
    expect(blurry).toBe(1);
    expect(text).toContain('images 2 to 3');
    expect(text).toContain('Leave it exactly as in image 1');
    expect(text).toContain('HEAD SIZE IS LOCKED');
    expect(text).toContain('head about 16% of the image width');
    expect(text).not.toContain('Ash');
    expect(text).not.toContain('Birch');
  });

  it('puts the untouched face back into a result with a soft edge and keeps size and format', async () => {
    const baseline = sharp({ create: { width: 200, height: 200, channels: 3, background: '#c03030' } });
    const result = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#3030c0' } }).jpeg().toBuffer();
    const face = { x: 0.5, y: 0.5, radius: 0.124 };
    const blended = await blendFaces(result, baseline, [{ from: face, to: face }], 'jpg');
    const meta = await sharp(blended).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 200, 200]);
    const { data } = await sharp(blended).raw().toBuffer({ resolveWithObject: true });
    const px = (x: number, y: number) => [data[(y * 200 + x) * 3]!, data[(y * 200 + x) * 3 + 2]!];
    expect(px(100, 100)[0]).toBeGreaterThan(px(100, 100)[1]!);
    expect(px(5, 5)[1]).toBeGreaterThan(px(5, 5)[0]!);
    expect(await blendFaces(result, baseline, [], 'jpg')).toBe(result);
  });

  it('puts a shrunken head back to its original size and leaves a close one alone', async () => {
    const disc = (r: number) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200" fill="#000"/><circle cx="100" cy="100" r="${r}" fill="#fff"/></svg>`);
    const result = await sharp(disc(16)).png().toBuffer();
    const target = { x: 0.5, y: 0.5, radius: 0.124 };
    const fixed = { target, current: { ...target, radius: 0.1 } };
    expect(headSizeOff(fixed)).toBe(true);
    expect(canReframe(fixed, { width: 200, height: 200 })).toBe(true);
    const out = await blendFaces(result, sharp(result), [], 'png', [fixed]);
    const red = async (buf: Buffer, x: number) => (await sharp(buf).extract({ left: x, top: 100, width: 1, height: 1 }).raw().toBuffer())[0]!;
    expect(await red(result, 100 + 18)).toBe(0);
    expect(await red(out, 100 + 18)).toBeGreaterThan(200);
    expect(await red(out, 100 + 26)).toBeLessThan(60);

    const near = { target, current: { ...target, radius: 0.12 } };
    expect(headSizeOff(near)).toBe(false);
    expect(canReframe({ target, current: { ...target, radius: 0.06 } }, { width: 200, height: 200 })).toBe(false);
  });
});
