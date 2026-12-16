import fs from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const wasm: typeof import('@tensorflow/tfjs-backend-wasm') = require('@tensorflow/tfjs-backend-wasm');
const tf: typeof import('@tensorflow/tfjs') = require('@tensorflow/tfjs');
wasm.setThreadsCount(1);
if (!await tf.setBackend('wasm')) throw new Error('Cannot start local upscaling');

const { rgb, width, height, scale }: { rgb: Uint8Array; width: number; height: number; scale: 2 | 4 } = workerData;
// Load only the packaged network and weights. No remote model requests or user files.
const dir = new URL(`../../../../../models/x${scale}/`, import.meta.resolve('@upscalerjs/esrgan-slim'));
const definition = JSON.parse(await fs.readFile(new URL('model.json', dir), 'utf8'));
const weights = await fs.readFile(new URL('group1-shard1of1.bin', dir));
const model = await tf.loadLayersModel(tf.io.fromMemory({
  modelTopology: definition.modelTopology, weightSpecs: definition.weightsManifest[0].weights,
  weightData: Uint8Array.from(weights).buffer,
}));

// Each tile sees more than the network's ten-pixel receptive radius. Keep only its center.
const margin = 12;
const tile = 160;
const padded = await sharp(rgb, { raw: { width, height, channels: 3 } })
  .extend({ top: margin, bottom: margin, left: margin, right: margin, extendWith: 'copy' }).raw().toBuffer();
const stride = (width + 2 * margin) * 3;
const pixels = new Uint8ClampedArray(width * height * scale * scale * 3);
for (let y = 0; y < height; y += tile) {
  for (let x = 0; x < width; x += tile) {
    const w = Math.min(tile, width - x), h = Math.min(tile, height - y);
    const cols = w + 2 * margin, rows = h + 2 * margin;
    const patch = new Uint8Array(rows * cols * 3);
    for (let i = 0; i < rows; i++) {
      const offset = (y + i) * stride + x * 3;
      patch.set(padded.subarray(offset, offset + cols * 3), i * cols * 3);
    }
    tf.tidy(() => {
      const result = model.predict(tf.tensor4d(patch, [1, rows, cols, 3], 'float32'));
      if (Array.isArray(result)) throw new Error('Unexpected upscaler output');
      const data = result.dataSync();
      for (let i = 0; i < h * scale; i++) {
        const offset = ((i + margin * scale) * cols + margin) * scale * 3;
        pixels.set(data.subarray(offset, offset + w * scale * 3), ((y * scale + i) * width + x) * scale * 3);
      }
    });
  }
}
parentPort!.postMessage(pixels.buffer, [pixels.buffer]);
