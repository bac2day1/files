import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import sharp, { type Sharp } from 'sharp';
import type { Config } from './config.js';
import { picture } from './convert.js';
import type { EnhancementProfile } from './db.js';
import { kindOf } from './kinds.js';
import { revOf, withExtension } from './library.js';
import { HttpError, extOf, mimeFor, resolveSafe } from './paths.js';
import { editPhoto } from './photoEdit.js';
import { checkFaces, type FaceReport } from './faceCheck.js';
import { faceQuality, finishFaces, planFaces, referenceGuidance, type FacePlan } from './faceRefs.js';
import { canTag, type PhotoMetadata } from './photoMetadata.js';
import {
  PhotoProviderError, describePhoto, enhancements, models,
  type Action, type Enhancement, type PhotoErrorCode, type Service, type Settings,
} from './photoProviders.js';
import { sendFile } from './sendFile.js';
import { currentTenant } from './tenants.js';
import { baseOf } from './tree.js';

type Draft = { owner: string; file: string; rel: string; rev: string; ext: string; note: string; saving: boolean; expires: number };
type DraftResult = {
  id: string; width: number; height: number; original: { width: number; height: number };
  localScale?: number; warnings: string[]; captionModel?: string; name: string; faces?: FaceReport;
  /** What the face helpers did: people with reference shots, shots sent, blurry faces kept from the original. */
  faceHelp?: { people: number; shots: number; blurry: number; resized: number };
};
type PhotoJob =
  | { owner: string; status: 'running'; stage: string; expires: number }
  | { owner: string; status: 'done'; result: DraftResult & { path: string; previous: string }; expires: number }
  | { owner: string; status: 'error'; statusCode: number; error: string; code?: PhotoErrorCode; hint?: string; retryable?: boolean; downloadId?: string; expires: number };
type PhotoBody = Partial<Settings> & { path?: string; describe?: boolean; repairFrom?: string; faceRefs?: boolean };

/** Added to the instructions when a photo is redone from its first version, where the faces are the source of truth. */
const faceLock = `FACES ARE LOCKED. This picture is the untouched original. Improve each face with the same exposure, color, noise and sharpening as the rest of the photo, but never replace, redraw or reshape it. Every person keeps the exact face, expression, eyes, gaze, teeth, smile, skin marks and age shown here. If detail is missing, leave it soft rather than inventing it.`;

function validExtras(extras: unknown): extras is string[] {
  return Array.isArray(extras) && extras.length <= Object.keys(enhancements).length && new Set(extras).size === extras.length &&
    extras.every((key) => typeof key === 'string' && Object.hasOwn(enhancements, key));
}

function checkUpscale(scale: unknown, extras: string[], only: boolean) {
  if (scale === undefined) return;
  if ((scale !== 'auto' && scale !== 1 && scale !== 2 && scale !== 4) || ((scale === 2 || scale === 4) && (only || extras.includes('print')))) {
    throw new HttpError(400, 'Choose Smart, 2×, 4×, or Off for upscaling.');
  }
}

function selection({ service, action }: Partial<Settings>) {
  if (service !== 'local' && service !== 'openai' && service !== 'copilot' && service !== 'claude') throw new HttpError(400, 'Choose a photo service');
  if (action !== 'restore' && action !== 'fix' && action !== 'transparent') throw new HttpError(400, 'Choose a photo tool');
  return { service, action };
}

export function registerPhotoRoutes(api: FastifyInstance) {
  const drafts = new Map<string, Draft>();
  const jobs = new Map<string, PhotoJob>();
  const busy = new Set<string>();
  const lists = new Map<string, { until: number; items: Awaited<ReturnType<typeof models>> }>();
  async function available(service: Service, action: Action, config: Config = currentTenant().config) {
    const key = `${service}:${action}`;
    const cached = lists.get(key);
    if (cached && cached.until > Date.now()) return cached.items;
    const items = await models(config, service, action);
    lists.set(key, { until: Date.now() + 300_000, items });
    return items;
  }

  async function drop(id: string, draft: Draft) {
    await fs.rm(draft.file, { force: true });
    drafts.delete(id);
  }
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [id, draft] of drafts) {
      if (!draft.saving && draft.expires < now) void drop(id, draft).catch((err) => api.log.error(err));
    }
    for (const [id, job] of jobs) {
      if (job.status !== 'running' && job.expires < now) jobs.delete(id);
    }
  }, 60_000);
  timer.unref();
  api.addHook('onClose', async () => {
    clearInterval(timer);
    jobs.clear();
    await Promise.all([...drafts].map(([id, draft]) => drop(id, draft)));
  });
  function get(id: string) {
    const draft = drafts.get(id);
    if (!draft || draft.owner !== currentTenant().id || draft.expires < Date.now()) throw new HttpError(404, 'This preview expired. Make a new preview.');
    if (draft.saving) throw new HttpError(409, 'Already saving this photo');
    return draft;
  }

  function matchingDraft(id: string, rel: string, rev: string) {
    const draft = get(id);
    if (draft.rel !== rel || draft.rev !== rev) throw new HttpError(409, 'The original has changed. Reopen the photo.');
    return draft;
  }

  api.get('/api/photos/profiles', async (_req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return { profiles: currentTenant().store.data.enhancementProfiles };
  });
  api.post<{ Body: Partial<EnhancementProfile> }>('/api/photos/profiles', async (req) => {
    const { store } = currentTenant();
    const profiles = store.data.enhancementProfiles;
    const { name, extras, background, upscale } = req.body ?? {};
    if (typeof name !== 'string' || !name.trim() || name.length > 60 || /[\x00-\x1f]/.test(name)) throw new HttpError(400, 'Use a profile name of 1 to 60 characters.');
    if (!validExtras(extras) || !background || !['keep', 'after', 'only'].includes(background) || (background === 'only' && extras.length)) {
      throw new HttpError(400, 'Invalid enhancement profile.');
    }
    if (profiles.some((p) => p.name.toLowerCase() === name.trim().toLowerCase())) throw new HttpError(409, 'That profile name is already in use.');
    checkUpscale(upscale, extras, background === 'only');
    const profile = { id: crypto.randomUUID(), name: name.trim(), extras, background, upscale };
    profiles.push(profile);
    await store.save();
    return { profiles, id: profile.id };
  });
  api.delete<{ Params: { id: string } }>('/api/photos/profiles/:id', async (req) => {
    const { store } = currentTenant();
    const profiles = store.data.enhancementProfiles;
    const index = profiles.findIndex((p) => p.id === req.params.id);
    if (index < 0) throw new HttpError(404, 'Profile not found.');
    profiles.splice(index, 1);
    await store.save();
    return { profiles };
  });

  async function tagTarget(name?: string) {
    const target = await resolveSafe(currentTenant().config.filesDir, name);
    const rel = target.segments.join('/');
    if (!target.stat?.isFile()) throw new HttpError(404, 'Picture not found.');
    if (!canTag(rel)) throw new HttpError(415, 'This format does not support embedded tags.');
    return { rel, abs: target.abs, rev: revOf(target.stat), size: target.stat.size };
  }
  api.get<{ Querystring: { path?: string } }>('/api/photos/tags', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { abs, rev } = await tagTarget(req.query.path);
    return { tags: await currentTenant().metadata.tags(abs), rev };
  });
  api.put<{ Body: { path?: string; tags?: string[]; rev?: string; draft?: string } }>('/api/photos/tags', async (req) => {
    const { id, metadata, people, config, library } = currentTenant();
    const { tags, draft: draftId } = req.body ?? {};
    if (!Array.isArray(tags) || tags.length > 100 || tags.some((s) => typeof s !== 'string' || !s.trim() || s.length > 80 || /[\x00-\x1f]/.test(s))) {
      throw new HttpError(400, 'Use up to 100 tags, each 1 to 80 characters.');
    }
    const clean = [...new Set(tags.map((s) => s.trim()))];
    const { abs, rel, rev, size } = await tagTarget(req.body.path);
    if (rev !== req.body.rev) throw new HttpError(409, 'The image changed. Reopen its details before editing tags.');
    if (busy.has(id)) throw new HttpError(409, 'Finish the current photo first.');
    const draft = draftId ? matchingDraft(draftId, rel, rev) : undefined;
    const tmp = path.join(config.tmpDir, `${crypto.randomUUID()}.${extOf(rel)}`);
    const staged = draft && path.join(config.tmpDir, `${crypto.randomUUID()}.${draft.ext}`);
    busy.add(id);
    if (draft) draft.saving = true;
    try {
      const space = await fs.statfs(config.tmpDir);
      const draftSize = draft ? (await fs.stat(draft.file)).size : 0;
      if (space.bavail * space.bsize < config.minFreeBytes + 2 * (size + draftSize)) throw new HttpError(413, 'Not enough free space to save tags.');
      await fs.copyFile(abs, tmp, fs.constants.COPYFILE_EXCL);
      await metadata.writeTags(tmp, clean);
      if (draft && staged) {
        await fs.copyFile(draft.file, staged, fs.constants.COPYFILE_EXCL);
        await metadata.writeTags(staged, clean);
      }
      const saved = await library.savePhoto(rel, tmp, rev, extOf(rel), 'Updated image tags');
      const next = saved.rev!;
      people.followEnhancement(rel, rev, rel, next);
      if (draft && staged) {
        const old = draft.file;
        draft.file = staged;
        draft.rev = next;
        await fs.rm(old, { force: true });
      }
      return { tags: clean, rev: next };
    } finally {
      busy.delete(id);
      if (draft) draft.saving = false;
      await fs.rm(tmp, { force: true });
      if (staged && draft?.file !== staged) await fs.rm(staged, { force: true });
    }
  });

  api.get<{ Querystring: Partial<Settings> }>('/api/photos/models', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { service, action } = selection(req.query);
    return { models: await available(service, action) };
  });

  api.get<{ Querystring: { path?: string; version?: string; draft?: string } }>('/api/photos/metadata', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { config, metadata, library } = currentTenant();
    const target = await resolveSafe(config.filesDir, req.query.path);
    const rel = target.segments.join('/');
    if (!target.stat?.isFile() || kindOf(rel) !== 'image') throw new HttpError(404, 'Picture not found');
    let file = target.abs, name = rel;
    if (req.query.version) {
      const archived = await library.versionPath(rel, req.query.version);
      file = archived.abs;
      if (archived.record.photoExt) name = withExtension(rel, archived.record.photoExt);
    } else if (req.query.draft) {
      const draft = get(req.query.draft);
      if (draft.rel !== rel) throw new HttpError(404, 'Preview not found');
      file = name = draft.file;
    }
    try {
      return await metadata.read(file, name);
    } catch (err) {
      req.log.error(err);
      throw new HttpError(422, 'Unable to read image details.');
    }
  });

  async function preparePhoto(body: PhotoBody | undefined) {
    const { id: owner, config, metadata, library, detector, people } = currentTenant();
    const { service, action } = selection(body ?? {});
    const faceRefs = body?.faceRefs ?? true;
    if (typeof faceRefs !== 'boolean') throw new HttpError(400, 'Invalid photo options');
    const repairFrom = body?.repairFrom;
    const repairing = repairFrom !== undefined;
    if (repairing && (typeof repairFrom !== 'string' || !repairFrom)) throw new HttpError(400, 'Choose the original version to repair faces from.');
    if (repairing && ((service !== 'openai' && service !== 'copilot') || action !== 'restore')) {
      throw new HttpError(400, 'Face repair needs Image Enhancement with OpenAI or Copilot.');
    }
    const { model, extras = [], instructions = '', describe = false, quality } = body ?? {};
    const { cutout = false, upscale } = body ?? {};
    if (typeof describe !== 'boolean' || (describe && service === 'local')) throw new HttpError(400, 'Choose a cloud service for descriptions.');
    if (!validExtras(extras) || typeof cutout !== 'boolean' ||
      (action === 'transparent' && (extras.length || cutout))) throw new HttpError(400, 'Invalid photo options');
    checkUpscale(upscale, extras, action === 'transparent');
    if (quality !== undefined && quality !== 'high' && quality !== 'max') throw new HttpError(400, 'Choose balanced or max quality.');
    if (typeof instructions !== 'string' || instructions.length > 1200) throw new HttpError(400, 'Use up to 1,200 characters for photo instructions.');
    if (service === 'local' && instructions.trim()) throw new HttpError(400, 'Choose a model to use written instructions.');
    const target = await resolveSafe(config.filesDir, body?.path);
    if (!target.stat?.isFile()) throw new HttpError(404, 'Picture not found');
    const rel = target.segments.join('/');
    if (busy.has(owner)) throw new HttpError(409, 'Finish the current photo first.');
    const versionFile = async (id: string) => {
      const archived = await library.versionPath(rel, id);
      return {
        abs: archived.abs, stat: await fs.stat(archived.abs),
        name: archived.record.photoExt ? withExtension(rel, archived.record.photoExt) : rel,
      };
    };
    // Faces are judged against the oldest saved copy (v1), not the current picture, which may already have swapped faces.
    // A face repair also starts the edit from that copy instead of the current picture.
    let faceBase: Awaited<ReturnType<typeof versionFile>> | undefined;
    if (repairing) faceBase = await versionFile(repairFrom);
    else if (action !== 'transparent' && (action === 'restore' || service === 'openai')) {
      const oldest = library.versionsFor(rel).at(-1);
      // If the first copy is gone, the face check falls back to the current picture.
      if (oldest) faceBase = await versionFile(oldest.id).catch(() => undefined);
    }
    return {
      owner, config, metadata, detector, people, faceBase, restart: repairing, target: { abs: target.abs, stat: target.stat }, rel,
      faceRefs: faceRefs && action !== 'transparent' && (action === 'restore' || service === 'openai') && service !== 'local',
      sourceOf: (path: string) => firstCopy(library, config.filesDir, path),
      options: { service, action, model, extras: extras as Enhancement[], instructions: instructions.trim(), cutout, describe, upscale, quality },
    };
  }

  async function firstCopy(library: ReturnType<typeof currentTenant>['library'], root: string, rel: string) {
    const oldest = library.versionsFor(rel).at(-1);
    if (oldest) {
      const archived = await library.versionPath(rel, oldest.id);
      return { abs: archived.abs, stat: await fs.stat(archived.abs), name: archived.record.photoExt ? withExtension(rel, archived.record.photoExt) : rel };
    }
    const current = await resolveSafe(root, rel);
    return current.stat?.isFile() ? { abs: current.abs, stat: current.stat, name: rel } : undefined;
  }

  async function processPhoto(
    prepared: Awaited<ReturnType<typeof preparePhoto>>,
    log: FastifyBaseLogger,
    onStage?: (stage: string) => void,
  ): Promise<DraftResult> {
    const { owner, config, metadata, detector, people, faceBase, restart, faceRefs, sourceOf, target, rel, options } = prepared;
    const { service, action, model, extras, cutout, describe, upscale, quality } = options;
    let instructions = restart ? `${options.instructions}\n\n${faceLock}`.trim() : options.instructions;
    const startedAt = Date.now();
    let captionTask: Promise<{ caption?: { description: string; model: string }; err?: unknown; durationMs: number }> | undefined;
    try {
      if (!model || !(await available(service, action, config)).some((m) => m.id === model)) throw new HttpError(400, 'Choose an available model');
      const rev = revOf(target.stat);
      let result;
      let source: Sharp;
      let baseline: Sharp | undefined;
      let plan: FacePlan | undefined;
      let references: Buffer[] = [];
      try {
        baseline = faceBase && await picture(faceBase.abs, faceBase.stat, faceBase.name);
        source = restart && baseline ? baseline : await picture(target.abs, target.stat, rel);
        if (faceRefs) {
          onStage?.('Finding the best photos of the people…');
          try {
            plan = await planFaces(detector, people, rel, baseline ?? source, sourceOf, (s) => picture(s.abs, s.stat, s.name));
            const help = referenceGuidance(plan);
            references = help.images;
            if (help.text) instructions = `${instructions}\n\n${help.text}`.trim();
          } catch (err) {
            plan = undefined;
            log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Photo face planning failed');
          }
        }
        result = await editPhoto(
          config,
          source,
          { service, action, model, extras, instructions, cutout, upscale, quality },
          extOf(rel),
          {
            onStage,
            log,
            references,
            onEdited: describe ? (previewJpeg) => {
              const descStart = Date.now();
              captionTask = describePhoto(config, previewJpeg, { log }).then(
                (caption) => ({ caption, durationMs: Date.now() - descStart }),
                (err) => ({ err, durationMs: Date.now() - descStart }),
              );
            } : undefined,
          },
        );
      } catch (error) {
        if (error instanceof HttpError) throw error;
        log.error(error);
        throw new HttpError(422, 'Unable to process this image. Check its size and format or try another model.');
      }
      let data: Buffer = result.data;
      const { ext, width, height } = result;
      // Only generative edits can swap faces. A failed check never fails the enhancement.
      let faces: FaceReport | undefined;
      let faceHelp: DraftResult['faceHelp'];
      if (action !== 'transparent' && (action === 'restore' || service === 'openai')) {
        onStage?.('Checking faces…');
        const checkStart = Date.now();
        try {
          if (plan) {
            const finished = await finishFaces(detector, plan, baseline ?? source, data, ext);
            data = finished.data;
            faces = finished.report;
            faceHelp = { people: plan.people.filter((p) => p.shots.length).length, shots: references.length, blurry: finished.blended, resized: finished.resized };
          } else faces = await checkFaces(detector, baseline ?? source, sharp(data));
          log.info({ checked: faces.checked, drifted: faces.drifted.length, shots: references.length, ms: Date.now() - checkStart }, 'Photo face check completed');
        } catch (err) {
          log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Photo face check failed');
        }
      }
      const space = await fs.statfs(config.tmpDir);
      if (space.bavail * space.bsize < config.minFreeBytes + data.length * 3) throw new HttpError(413, 'Not enough free space for this edit');
      const id = crypto.randomUUID();
      const file = path.join(config.tmpDir, `${id}.${ext}`);
      const ai = service !== 'local' || action === 'transparent' || cutout;
      const tool = restart ? 'Face repair' : action === 'transparent' ? 'Make transparent' : action === 'restore' || service === 'openai' ? 'Image Enhancement' : 'Quick adjustments';
      const note = `${ai || result.localScale ? 'AI · ' : ''}${tool}${cutout ? ' + transparent' : ''} · ${service} / ${model}${result.localScale ? ' · Local AI upscale' : ''} · ${width} × ${height}`;
      await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 });
      const warnings: string[] = [];
      let caption: { description: string; model: string } | undefined;
      let describeMs = 0;
      if (describe) {
        onStage?.('Writing description…');
        if (!captionTask) {
          const descStart = Date.now();
          const jpeg = await sharp(data).resize(1280, 1280, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
          captionTask = describePhoto(config, jpeg, { log }).then(
            (value) => ({ caption: value, durationMs: Date.now() - descStart }),
            (err) => ({ err, durationMs: Date.now() - descStart }),
          );
        }
        const described = await captionTask;
        describeMs = described.durationMs;
        if (described.caption) caption = described.caption;
        else if (described.err) {
          log.warn({ service, model, err: described.err instanceof Error ? described.err.message : String(described.err) }, 'Photo description failed');
          warnings.push(described.err instanceof HttpError ? described.err.message : 'No GPT Luna description was added.');
        }
      }
      const metaStart = Date.now();
      onStage?.('Copying details…');
      try {
        const now = await resolveSafe(config.filesDir, rel);
        if (!now.stat?.isFile() || revOf(now.stat) !== rev) throw new HttpError(409, 'Original changed during processing.');
        await metadata.copy(now.abs, file, caption?.description);
      } catch (err) {
        log.error(err);
        warnings.push('Some original details or the description may be missing. Check image details.');
      }
      const metaMs = Date.now() - metaStart;
      drafts.set(id, { owner, file, rel, rev, ext, note, saving: false, expires: Date.now() + 3600_000 });
      log.info({
        service, model, action, upscale: upscale ?? 'auto', quality: quality ?? 'high',
        ext, width, height, outputBytes: data.length, localScale: result.localScale,
        ...result.timings, describeMs, metaMs, totalMs: Date.now() - startedAt,
      }, 'Photo enhancement completed');
      return { id, width, height, original: result.original, localScale: result.localScale,
        warnings, captionModel: caption?.model, ...(faces && { faces }), ...(faceHelp && { faceHelp }),
        name: ext === extOf(rel) ? baseOf(rel) : withExtension(baseOf(rel), ext) };
    } catch (error) {
      const statusCode = error instanceof HttpError ? error.status : 500;
      const meta = {
        service, model, action, upscale: upscale ?? 'auto', quality: quality ?? 'high',
        statusCode,
        code: error instanceof PhotoProviderError ? error.code : undefined,
        upstreamStatus: error instanceof PhotoProviderError ? error.upstreamStatus : undefined,
        detail: error instanceof PhotoProviderError ? error.detail : undefined,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
      };
      if (statusCode >= 500) log.error(meta, 'Photo enhancement failed');
      else log.warn(meta, 'Photo enhancement failed');
      throw error;
    }
  }

  async function saveVersion(id: string, draft: Draft) {
    const { library, stats, people } = currentTenant();
    draft.saving = true;
    try {
      const saved = await library.savePhoto(draft.rel, draft.file, draft.rev, draft.ext, draft.note);
      if (saved.rev) people.followEnhancement(draft.rel, draft.rev, saved.path, saved.rev);
      if (saved.path !== draft.rel) stats.followMove(draft.rel, saved.path);
      await drop(id, draft).catch((err) => api.log.error(err, 'Could not remove saved photo temporary file'));
      return { path: saved.path, previous: saved.previous };
    } finally {
      draft.saving = false;
    }
  }

  // Keep the explicit draft API separate from the editor's auto-saving jobs.
  api.post<{ Body: PhotoBody }>('/api/photos', async (req) => {
    const prepared = await preparePhoto(req.body);
    busy.add(prepared.owner);
    try {
      return await processPhoto(prepared, req.log);
    } finally {
      busy.delete(prepared.owner);
    }
  });

  async function runJob(id: string, prepared: Awaited<ReturnType<typeof preparePhoto>>) {
    const { owner } = prepared;
    const onStage = (stage: string) => {
      const current = jobs.get(id);
      if (current?.status === 'running') current.stage = stage;
    };
    let downloadId: string | undefined;
    try {
      const result = await processPhoto(prepared, api.log, onStage);
      onStage('Saving version…');
      const draft = get(result.id);
      downloadId = result.id;
      const saved = await saveVersion(result.id, draft);
      downloadId = undefined;
      const { live, search, people } = currentTenant();
      live.ping();
      search.markDirty();
      people.schedule();
      jobs.set(id, { owner, status: 'done', result: { ...result, ...saved }, expires: Date.now() + 900_000 });
    } catch (error) {
      if (downloadId) api.log.error(error, 'Could not save enhanced photo');
      jobs.set(id, {
        owner, status: 'error', downloadId,
        statusCode: error instanceof HttpError ? error.status : 500,
        error: error instanceof HttpError ? error.message : downloadId ? 'Could not save the enhanced photo.' : 'Something went wrong',
        code: error instanceof PhotoProviderError ? error.code : undefined,
        hint: error instanceof PhotoProviderError ? error.hint : undefined,
        retryable: error instanceof PhotoProviderError ? error.retryable : undefined,
        expires: Date.now() + 900_000,
      });
    } finally {
      busy.delete(owner);
    }
  }

  // Finish saving even when the browser disconnects or never polls.
  api.post<{ Body: PhotoBody }>('/api/photos/jobs', async (req, reply) => {
    const prepared = await preparePhoto(req.body);
    const id = crypto.randomUUID();
    jobs.set(id, { owner: prepared.owner, status: 'running', stage: 'Preparing…', expires: Date.now() + 3600_000 });
    busy.add(prepared.owner);
    void runJob(id, prepared);
    return reply.code(202).header('Cache-Control', 'private, no-store').send({ id });
  });

  api.get<{ Params: { id: string } }>('/api/photos/jobs/:id', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const job = jobs.get(req.params.id);
    if (!job || job.owner !== currentTenant().id) throw new HttpError(404, 'Photo job not found.');
    if (job.status === 'running') return { status: 'running', stage: job.stage };
    if (job.status === 'done') return { status: 'done', result: job.result };
    return {
      status: 'error',
      statusCode: job.statusCode,
      error: job.error,
      ...(job.downloadId && { downloadId: job.downloadId }),
      ...(job.code && { code: job.code }),
      ...(job.hint && { hint: job.hint }),
      ...(job.retryable !== undefined && { retryable: job.retryable }),
    };
  });

  // Who is in a photo, how sharp each face is, and which other photos of them would be sent as references.
  api.get<{ Querystring: { path?: string } }>('/api/photos/face-plan', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { config, library, people, detector } = currentTenant();
    const target = await resolveSafe(config.filesDir, req.query.path);
    if (!target.stat?.isFile() || kindOf(target.segments.at(-1)!) !== 'image') throw new HttpError(404, 'Picture not found');
    const rel = target.segments.join('/');
    const first = await firstCopy(library, config.filesDir, rel);
    if (!first) throw new HttpError(404, 'Picture not found');
    const plan = await planFaces(detector, people, rel, await picture(first.abs, first.stat, first.name), (p) => firstCopy(library, config.filesDir, p), (s) => picture(s.abs, s.stat, s.name));
    const strip = ({ jpeg: _jpeg, ...shot }: FacePlan['people'][number]['shots'][number]) => shot;
    return {
      faces: plan.faces,
      people: plan.people.map((p) => ({ id: p.id, name: p.name, shots: p.shots.map(strip), options: p.options.map(strip) })),
      limits: { perPerson: faceQuality.perPerson },
    };
  });
  api.post<{ Body: { face?: string; pref?: string } }>('/api/photos/face-ref', async (req) => {
    currentTenant().people.setReferencePref(req.body?.face, req.body?.pref);
    return { ok: true };
  });

  api.get<{ Params: { id: string }; Querystring: { download?: string } }>('/api/photos/:id', async (req, reply) => {
    const { file, rel, ext } = get(req.params.id);
    return sendFile(req, reply, file, await fs.stat(file), {
      fileName: withExtension(baseOf(rel), ext), mime: mimeFor(file)!, download: req.query.download !== undefined,
      headers: { 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" },
    });
  });

  api.post<{ Params: { id: string } }>('/api/photos/:id/save', async (req) => {
    const draft = get(req.params.id);
    if (busy.has(draft.owner)) throw new HttpError(409, 'Finish the current photo first.');
    busy.add(draft.owner);
    try {
      return await saveVersion(req.params.id, draft);
    } finally {
      busy.delete(draft.owner);
    }
  });

  api.delete<{ Params: { id: string } }>('/api/photos/:id', async (req) => {
    await drop(req.params.id, get(req.params.id));
    return { ok: true };
  });

  return {
    async quickName(rel: string, file: string, stat: import('node:fs').Stats, draftId?: string) {
      const { id, metadata } = currentTenant();
      if (busy.has(id)) throw new HttpError(409, 'Finish the current photo first.');
      if (kindOf(rel) !== 'image') throw new HttpError(415, 'Choose a picture.');
      const draft = draftId ? matchingDraft(draftId, rel, revOf(stat)) : undefined;
      return metadata.quickName(file, stat.mtime, draft?.file);
    },
    renamed(from: string, to: string, rev: string) {
      const { id, people } = currentTenant();
      people.followEnhancement(from, rev, to, rev);
      for (const draft of drafts.values()) {
        if (draft.owner === id && draft.rel === from && draft.rev === rev) draft.rel = to;
      }
    },
  };
}
