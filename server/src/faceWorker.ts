import { createRequire } from 'node:module';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import type { IRect } from '@vladmandic/face-api';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const wasm: typeof import('@tensorflow/tfjs-backend-wasm') = require('@tensorflow/tfjs-backend-wasm');
const api: typeof import('@vladmandic/face-api') = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
const tf: typeof import('@tensorflow/tfjs') = require('@tensorflow/tfjs');
wasm.setThreadsCount(1);
if (!await tf.setBackend('wasm')) throw new Error('Cannot start face recognition');
const dir = path.resolve(path.dirname(require.resolve('@vladmandic/face-api')), '..', 'model');
await Promise.all([api.nets.ssdMobilenetv1, api.nets.faceLandmark68Net, api.nets.faceRecognitionNet].map((net) => net.loadFromDisk(dir)));

const confidence = 0.6;
const search = new api.SsdMobilenetv1Options({ minConfidence: 0.25, maxResults: 50 });
const confirm = new api.SsdMobilenetv1Options({ minConfidence: confidence, maxResults: 50 });

function square(box: IRect, width: number, height: number, scale: number) {
  const size = Math.min(width, height, Math.ceil(Math.max(box.width, box.height) * scale));
  const left = Math.max(0, Math.min(width - size, Math.round(box.x + (box.width - size) / 2)));
  const top = Math.max(0, Math.min(height - size, Math.round(box.y + (box.height - size) / 2)));
  return { left, top, size };
}

async function findFaces(input: ReturnType<typeof api.tf.tensor3d>) {
  const [height, width] = input.shape;
  const candidates = await api.detectAllFaces(input, search);
  const faces = candidates.filter((face) => face.score >= confidence);
  // A tall or wide frame can shrink faces below the detector's useful scale.
  // Recheck uncertain regions locally, limiting extra work on crowded photos.
  let remaining = 6;
  for (const { score, box } of candidates) {
    if (score >= confidence) continue;
    const close = square(box, width, height, 3);
    const wide = square(box, width, height, 8);
    for (const { left, top, size } of close.size === wide.size ? [close] : [close, wide]) {
      if (!remaining) return faces;
      if (size === height && size === width) continue;
      remaining--;
      const region = api.tf.slice3d(input, [top, left, 0], [size, size, 3]);
      try {
        const detections = await api.detectAllFaces(region, confirm);
        const match = detections.find((d) => api.iou(box, d.box.shift(left, top)) >= 0.35);
        if (!match) continue;
        const found = match.box.shift(left, top);
        if (!faces.some((face) => api.iou(face.box, found) >= 0.35)) {
          const relative = new api.Rect(found.x / width, found.y / height, found.width / width, found.height / height);
          faces.push(new api.FaceDetection(match.score, relative, { width, height }));
        }
        break;
      } finally {
        region.dispose();
      }
    }
  }
  return faces;
}

// With `measure`, skip the cover crops and report the score and the 68 landmarks as x,y pairs in units of the image width.
async function detect(data: Uint8Array, width: number, height: number, measure = false) {
  const input = api.tf.tensor3d(data, [height, width, 3], 'int32');
  try {
    const verified = await findFaces(input);
    const locations = verified.map((detection) => ({ detection }));
    const detections = await new api.DetectAllFaceLandmarksTask(Promise.resolve(locations), input, false).withFaceDescriptors();
    const faces = [];
    for (const { detection: { box, score }, landmarks, descriptor } of detections) {
      const crop = measure ? Buffer.alloc(0) : await (() => {
        const { left, top, size } = square(box, width, height, 1.55);
        return sharp(data, { raw: { width, height, channels: 3 } })
          .extract({ left, top, width: size, height: size }).resize(144).webp().toBuffer();
      })();
      // Relative to the oriented photo, not the padded (and sometimes edge-clamped) cover crop.
      const x = (box.x + box.width / 2) / width;
      const y = (box.y + box.height / 2) / height;
      const radius = Math.max(box.width, box.height) * 0.62 / width;
      faces.push({
        descriptor, crop, x, y, radius,
        ...(measure && { score, landmarks: Float32Array.from(landmarks.positions.flatMap((p) => [p.x / width, p.y / width])) }),
      });
    }
    return faces;
  } finally {
    input.dispose();
  }
}

export type Detection = Omit<Awaited<ReturnType<typeof detect>>[number], 'score' | 'landmarks'> & {
  aspect?: number;
  score?: number;
  landmarks?: Float32Array;
};
export type FaceMark = { x: number; y: number; radius: number };

async function markedFace(data: Uint8Array, width: number, height: number, mark: FaceMark) {
  const x = mark.x * width, y = mark.y * height, r = mark.radius * width;
  const box = { x: x - r, y: y - r, width: r * 2, height: r * 2 };
  const region = (scale: number) => {
    const { left, top, size } = square(box, width, height, scale);
    const image = sharp(data, { raw: { width, height, channels: 3 } })
      .extract({ left, top, width: size, height: size });
    return { image, left, top, size };
  };
  const crop = await region(1.12).image.resize(144).webp().toBuffer();
  const { image, left, top, size } = region(2.5);
  // Keep the tag even if the circle is too small, ambiguous, or not a recognizable face.
  const found = size < 32 ? [] : await detect(await image.raw().toBuffer(), size, size);
  const inside = found.filter((f) => Math.hypot(left + f.x * size - x, top + f.y * size - y) < r);
  const face = inside.length === 1 ? inside[0] : undefined;
  const reliable = face && Math.hypot(left + face.x * size - x, top + face.y * size - y) < r * 0.55
    && face.radius * size >= Math.max(10, r * 0.45) && face.radius * size <= r * 1.5;
  return { ...mark, crop, aspect: width / height, descriptor: reliable ? face.descriptor : new Float32Array(0) };
}

parentPort!.on('message', async ({ data, width, height, mark, measure }) => {
  try {
    parentPort!.postMessage({ faces: mark ? [await markedFace(data, width, height, mark)] : await detect(data, width, height, measure) });
  } catch (err) {
    parentPort!.postMessage({ error: String(err) });
  }
});
