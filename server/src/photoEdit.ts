import fs from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import sharp, { type Sharp } from 'sharp';
import type { Config } from './config.js';
import { HttpError } from './paths.js';
import type { FaceDetector } from './people.js';
import { matchFaces, protectFaces } from './photoFaces.js';
import { generate, guidance, type Action, type EditorInput, type ProviderHooks, type Settings, type Upscale } from './photoProviders.js';

type Plan = Awaited<ReturnType<typeof guidance>> | undefined;

async function loadCutout() {
  const ort = await import('onnxruntime-web');
  ort.env.wasm.numThreads = 1;
  const weights = await fs.readFile(fileURLToPath(import.meta.resolve('@rmbg/model-u2netp/u2netp.onnx')));
  const session = await ort.InferenceSession.create(weights);
  return { session, Tensor: ort.Tensor };
}

let cutout: Awaited<ReturnType<typeof loadCutout>> | undefined;

async function removeBackground(image: Sharp, plan: Plan) {
  const { session, Tensor } = cutout ??= await loadCutout();
  const side = 320;
  const area = side * side;
  const rgb = await image.clone().resize(side, side, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer();
  const tensor = new Float32Array(area * 3);
  // U²-Net expects planar RGB, normalized per channel using ImageNet statistics.
  const mean = [0.485, 0.456, 0.406];
  const std = [0.229, 0.224, 0.225];
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < area; i++) tensor[c * area + i] = (rgb[3 * i + c]! / 255 - mean[c]!) / std[c]!;
  }
  const output = session.outputNames[0]!;
  const result = await session.run({ [session.inputNames[0]!]: new Tensor('float32', tensor, [1, 3, side, side]) }, [output]);
  const scores = result[output]!.data;
  if (!(scores instanceof Float32Array)) throw new HttpError(422, 'Could not identify the subject.');
  const threshold = plan?.('threshold', 0.2, 0.8) ?? 0.5;
  const softness = plan?.('softness', 0.05, 0.35) ?? 0.32;
  const mask = Buffer.alloc(area);
  for (let i = 0; i < area; i++) {
    const t = Math.max(0, Math.min(1, (scores[i]! - threshold) / (2 * softness) + 0.5));
    mask[i] = Math.round(255 * t * t * (3 - 2 * t));
  }
  if (!mask.some((v) => v > 128) || !mask.some((v) => v < 16)) throw new HttpError(422, 'No clear subject or background found. Try another model.');
  const { data, info } = await image.ensureAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const alpha = await sharp(mask, { raw: { width: side, height: side, channels: 1 } })
    .resize(info.width, info.height, { fit: 'fill' }).greyscale().raw().toBuffer();
  for (let i = 0; i < alpha.length; i++) data[i * 4 + 3] = Math.round(data[i * 4 + 3]! * alpha[i]! / 255);
  return sharp(data, { raw: info });
}

async function correct(image: Sharp, plan: Plan, { extras }: Settings) {
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const night = extras.includes('night');
  const portrait = extras.includes('headshot');
  const family = extras.includes('family');
  const wow = extras.includes('wow');
  const vacation = extras.includes('vacation');
  let light = 0, count = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    light += 0.213 * data[i]! + 0.715 * data[i + 1]! + 0.072 * data[i + 2]!;
    count++;
  }
  if (!count) throw new HttpError(422, 'No visible pixels to correct.');
  const brightness = plan?.('brightness', 0.7, 1.5) ?? Math.max(0.92, Math.min(1.2, 1 + ((night ? 82 : 128) - light / count) / 430));
  const saturation = plan?.('saturation', 0.7, 1.4) ?? (family ? 1.02 : vacation ? 1.13 : wow ? 1.09 : 1.045);
  const contrast = plan?.('contrast', 0.85, 1.25) ?? (wow ? 1.12 : portrait ? 1.02 : 1.05);
  const warmth = plan?.('warmth', -0.1, 0.1) ?? (portrait ? 0.025 : vacation ? 0.01 : 0);
  const shadows = plan?.('shadows', -0.15, 0.35) ?? (night ? 0.24 : portrait ? 0.12 : 0.06);
  const sharpen = plan?.('sharpen', 0, 2) ?? (extras.includes('blurry') ? 1.45 : family ? 0.5 : 0.8);
  // Anchor black and white. Lift shadows without washing out highlights or changing alpha.
  const curve = Float32Array.from({ length: 256 }, (_, i) => {
    const x = i / 255;
    return 255 * (x ** (1 / brightness) - x + x * (1 - x) * ((contrast - 1) * (2 * x - 1) * 2 + shadows * (1 - x) * 2));
  });
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
  for (let i = 0; i < pixels.length; i += 4) {
    const y = Math.round(0.213 * pixels[i]! + 0.715 * pixels[i + 1]! + 0.072 * pixels[i + 2]!);
    const bias = curve[y]! + y * (1 - saturation);
    pixels[i] = pixels[i]! * saturation + bias + y * warmth;
    pixels[i + 1] = pixels[i + 1]! * saturation + bias;
    pixels[i + 2] = pixels[i + 2]! * saturation + bias - y * warmth;
  }
  const adjusted = sharp(data, { raw: info });
  if (sharpen >= 0.3) adjusted.sharpen({ sigma: sharpen, m1: 0.35, m2: family ? 0.6 : 1.2 });
  return adjusted;
}

export const MAX_OUTPUT_PIXELS = 64_000_000;
export const SMART_UPSCALE_THRESHOLD_PIXELS = 8_000_000;
export const ESRGAN_MIN_RATIO = 1.35;

const maxPixels = MAX_OUTPUT_PIXELS;
type Dimensions = { width: number; height: number };
export type EditHooks = ProviderHooks & { onEdited?: (previewJpeg: Buffer) => void };
let upscaleQueue = Promise.resolve();

function clampToMaxPixels(dim: Dimensions): Dimensions {
  const area = dim.width * dim.height;
  if (area <= maxPixels) return dim;
  const factor = Math.sqrt(maxPixels / area);
  return { width: Math.max(1, Math.floor(dim.width * factor)), height: Math.max(1, Math.floor(dim.height * factor)) };
}

export function resolveUpscaleTarget(original: Dimensions, upscale: Upscale | undefined, action: Action, print: boolean) {
  if (action === 'transparent' || print) {
    return { scale: 1 as const, target: clampToMaxPixels(original), keepLarger: true };
  }
  const choice: Upscale = upscale ?? (action === 'restore' ? 'auto' : 1);
  if (choice === 'auto') {
    const origPixels = original.width * original.height;
    const scale: 1 | 2 = origPixels < SMART_UPSCALE_THRESHOLD_PIXELS ? 2 : 1;
    const target = clampToMaxPixels({ width: original.width * scale, height: original.height * scale });
    return { scale, target, keepLarger: true };
  }
  const target = { width: original.width * choice, height: original.height * choice };
  if (target.width * target.height > maxPixels) {
    const suggest = choice === 4 && original.width * original.height <= maxPixels / 4
      ? 'Choose Smart or 2× instead.'
      : 'Choose Smart or turn off upscaling.';
    throw new HttpError(413, `This would exceed 64 megapixels. ${suggest}`);
  }
  return { scale: choice, target, keepLarger: choice === 1 };
}

async function prepareEditorInput(image: Sharp, settings: Settings, ext: string, print: boolean): Promise<EditorInput> {
  const meta = await image.metadata();
  const transparentAction = settings.action === 'transparent';
  let hasAlpha = transparentAction;
  if (!hasAlpha && ext !== 'jpg' && ext !== 'jpeg' && meta.hasAlpha) {
    hasAlpha = !(await image.clone().stats()).isOpaque;
  }
  const isV2 = /^gpt-image-2(?:\.[56]-|$|-\d)/.test(settings.model);
  const maxDetail = settings.quality === 'max' || print;
  const maxEdge = settings.service === 'copilot' ? 2048 : isV2 ? (maxDetail ? 3840 : 2560) : 2048;

  const prepared = image.clone().resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true });
  if (settings.service === 'openai' && !hasAlpha) {
    const { data, info } = await prepared.removeAlpha().jpeg({ quality: 94, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true });
    return { data, mime: 'image/jpeg', width: info.width, height: info.height };
  }
  if (!hasAlpha) prepared.removeAlpha();
  const { data, info } = await prepared.png({ compressionLevel: 6 }).toBuffer({ resolveWithObject: true });
  return { data, mime: 'image/png', width: info.width, height: info.height };
}

async function superResolve(image: Sharp, width: number, height: number, scale: 2 | 4) {
  // Each tile sees more than the network's ten-pixel receptive radius; split large photos into overlapping bands.
  const margin = 12;
  const tile = 256;
  const padded = await image.clone().toColourspace('srgb').removeAlpha()
    .extend({ top: margin, bottom: margin, left: margin, right: margin, extendWith: 'copy' })
    .raw().toBuffer();
  const stride = (width + 2 * margin) * 3;
  const maxWorkers = Math.min(6, Math.max(1, Math.floor(os.availableParallelism() / 2)));
  const count = width * height < 250_000 ? 1 : Math.min(maxWorkers, Math.max(1, Math.ceil(height / tile)));
  const script = new URL(import.meta.url.endsWith('.ts') ? './upscaleWorker.ts' : './upscaleWorker.js', import.meta.url);
  const workers: Worker[] = [];
  try {
    const bands = await Promise.all(Array.from({ length: count }, (_, index) => {
      const y0 = Math.floor((index * height) / count);
      const y1 = Math.floor(((index + 1) * height) / count);
      const bandHeight = y1 - y0;
      const band = Uint8Array.from(padded.subarray(y0 * stride, (y1 + 2 * margin) * stride));
      const worker = new Worker(script, {
        execArgv: [],
        workerData: { padded: band, width, height: bandHeight, scale, margin, tile },
        transferList: [band.buffer],
      });
      workers.push(worker);
      return new Promise<ArrayBuffer>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', () => reject(new Error('Local upscaler stopped without returning pixels')));
      });
    }));
    const raw = { width: width * scale, height: height * scale, channels: 3 as const };
    const buffer = bands.length === 1 ? Buffer.from(bands[0]!) : Buffer.concat(bands.map((b) => Buffer.from(b)));
    return sharp(buffer, { raw });
  } finally {
    await Promise.allSettled(workers.map((worker) => worker.terminate()));
  }
}

// Bound memory across logins and keep inference off the web server's event loop.
function upscale(image: Sharp, width: number, height: number, scale: 2 | 4) {
  const job = upscaleQueue.then(() => superResolve(image, width, height, scale));
  upscaleQueue = job.then(() => {}, () => {});
  return job;
}

async function enlargeFace(crop: Sharp, width: number, height: number, ratio: number) {
  // The full photo's upscale only sees the editor's face. Resolve small original
  // crops independently, without running another full-frame network pass.
  if (ratio <= ESRGAN_MIN_RATIO || width * height > 512 * 512) return;
  return upscale(crop, width, height, ratio > 2.01 ? 4 : 2);
}

async function sizePhoto(image: Sharp, target: Dimensions, keepLarger: boolean, onStage?: (stage: string) => void) {
  const { width, height, hasAlpha } = await image.metadata();
  const ratio = Math.max(target.width / width, target.height / height);
  if (ratio <= 1 && keepLarger) return { image };
  // Allow for the editor's rounded pixel grid without stretching a different composition.
  if (Math.abs((width * target.height) / (height * target.width) - 1) > 0.01) {
    target = clampToMaxPixels({ width: Math.round(width * ratio), height: Math.round(height * ratio) });
  }
  const resize = { ...target, fit: 'fill' as const, kernel: 'lanczos3' as const };
  // Skip slow neural ESRGAN for downscales or modest bumps (<= 1.35×) where Lanczos3 is indistinguishable and 100× faster.
  if (ratio <= ESRGAN_MIN_RATIO) return { image: image.resize(resize) };
  const scale = ratio > 2.01 && width * height * 16 <= maxPixels ? 4 : 2;
  if (width * height * scale ** 2 > maxPixels) return { image: image.resize(resize) };
  onStage?.(`Upscaling ${scale}×…`);
  const enlarged = (await upscale(image, width, height, scale)).resize(resize);
  if (hasAlpha) {
    const alpha = await image.clone().extractChannel('alpha').resize(resize).raw().toBuffer();
    enlarged.joinChannel(alpha, { raw: { ...target, channels: 1 } });
  }
  return { image: enlarged, localScale: scale };
}

export async function editPhoto(config: Config, image: Sharp, settings: Settings, ext: string, detector: FaceDetector, hooks?: EditHooks) {
  const onStage = hooks?.onStage;
  const transparent = settings.action === 'transparent';
  const imageEditor = settings.action === 'restore' || settings.service === 'openai';
  const print = settings.extras.includes('print');
  const original = (await image.metadata()).autoOrient;
  const { scale, target, keepLarger } = resolveUpscaleTarget(original, settings.upscale, settings.action, print);
  let edited: Sharp;
  let faces: Awaited<ReturnType<typeof matchFaces>> | undefined;
  let localScale: number | undefined;
  let inputBytes = 0;
  const providerStart = Date.now();
  if (imageEditor) {
    onStage?.(settings.service === 'openai' ? 'Enhancing with OpenAI…' : 'Enhancing with Copilot…');
    const editorInput = await prepareEditorInput(image, settings, ext, print);
    inputBytes = editorInput.data.length;
    const bytes = await generate(config, settings, editorInput, hooks);
    edited = sharp(bytes, { limitInputPixels: maxPixels });
    if (transparent) {
      const stats = await edited.stats();
      if (stats.isOpaque || !stats.channels.at(-1)?.max) throw new HttpError(422, 'No usable transparency was returned. Try the local cutout.');
    }
  } else {
    onStage?.(transparent ? 'Removing background…' : settings.service === 'local' ? 'Adjusting photo…' : 'Analyzing photo…');
    const plan = settings.service === 'local' ? undefined :
      await guidance(config, settings, await image.clone().resize(1536, 1536, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 90 }).toBuffer(), hooks);
    edited = transparent ? await removeBackground(image, plan) : await correct(image, plan, settings);
  }
  const providerMs = Date.now() - providerStart;
  if (imageEditor && !transparent && !settings.extras.includes('allowFaceEdits')) {
    onStage?.('Matching faces to the original…');
    faces = await matchFaces(detector, image, edited);
  }
  if (settings.cutout) {
    onStage?.('Removing background…');
    edited = await removeBackground(edited, undefined);
  }
  // For protected faces the route captions the finished file, never the redrawn faces.
  if (hooks?.onEdited && !faces?.matches.length) {
    const previewJpeg = await edited.clone().resize(1280, 1280, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
    hooks.onEdited(previewJpeg);
  }
  const upscaleStart = Date.now();
  if (print) {
    const { width, height } = await edited.metadata();
    const landscape = width > height;
    edited.resize(landscape ? 6000 : 4800, landscape ? 4800 : 6000, { fit: 'inside', kernel: 'lanczos3' });
  } else if (!transparent && (settings.action === 'restore' || scale > 1)) {
    const result = await sizePhoto(edited, target, keepLarger, onStage);
    edited = result.image;
    localScale = result.localScale;
  }
  if (faces?.matches.length) {
    onStage?.('Sharpening and relighting original faces…');
    edited = await protectFaces(image, edited, faces.matches, settings.extras, enlargeFace);
  }
  if (print) edited.withMetadata({ density: 300 });
  const upscaleMs = Date.now() - upscaleStart;
  const encodeStart = Date.now();
  if (!transparent && !settings.cutout && (ext === 'jpg' || ext === 'jpeg' || ext === 'heic' || ext === 'heif')) {
    ext = 'jpg';
    edited.jpeg({ quality: 96, chromaSubsampling: '4:4:4' });
  } else if (ext === 'webp') edited.webp({ lossless: true });
  else if (ext === 'avif') edited.avif({ quality: 95 });
  else {
    ext = 'png';
    edited.png({ compressionLevel: 6 });
  }
  const { data, info } = await edited.toBuffer({ resolveWithObject: true });
  const encodeMs = Date.now() - encodeStart;
  return {
    data, ext, width: info.width, height: info.height, original, localScale,
    protectedFaces: faces?.matches.length, missedFaces: faces?.missed,
    timings: { providerMs, upscaleMs, encodeMs, inputBytes },
  };
}
