import { useEffect, useRef, useState } from 'react';
import { ApiError, api, baseOf } from './api';
import { I } from './Icons';

export const basic = [
  ['family', 'Preserve faces', 'Protect identity and natural skin texture'],
  ['vacation', 'Enrich scenery', 'Bring out sky, scenery and natural light'],
  ['night', 'Lift shadows', 'Reveal dark details without losing the mood'],
  ['blurry', 'Reduce blur', 'Sharpen soft details without inventing features'],
  ['headshot', 'Relight portraits', 'Soften harsh light and flatter skin tones'],
  ['print', 'Fit 16 × 20 print', 'Fit at 300 dpi without cropping'],
  ['wow', 'Add cinematic light', 'Deepen contrast and grade colors'],
] as const;
const detailed = [
  ['damage', 'Repair scratches', 'Remove dust, stains and creases'],
  ['faded', 'Restore colors', 'Recover faded colors and correct casts'],
  ['noise', 'Reduce noise', 'Smooth grain and compression artifacts'],
  ['backlight', 'Brighten faces', 'Lift backlit subjects without washing out the sky'],
  ['glare', 'Fix glare & red-eye', 'Reduce reflections and flash artifacts'],
  ['straighten', 'Level horizons', 'Correct tilt and perspective'],
  ['cleanup', 'Tidy background', 'Remove small distractions behind the subject'],
  ['lettering', 'Protect text', 'Keep signs, handwriting and labels intact'],
  ['mono', 'Convert to B&W', 'Create natural black and white tones'],
] as const;

const builtIn = { id: 'local', label: 'Built in · Basic · Free', service: 'local', action: 'fix' } as const;
const sources = [
  { id: 'openai', label: 'OpenAI · Image editor', service: 'openai', action: 'restore' },
  { id: 'copilot', label: 'Copilot · Image editor', service: 'copilot', action: 'restore' },
  builtIn,
  { id: 'vision', label: 'Copilot · Guided basics', service: 'copilot', action: 'fix' },
  { id: 'claude', label: 'Claude · Guided basics', service: 'claude', action: 'fix' },
] as const;
type Source = typeof sources[number];
type Scale = 'auto' | 1 | 2 | 4;
type Quality = 'high' | 'max';
type Recipe = { source: Source; model?: string; extras: string[]; background: 'keep' | 'after' | 'only'; describe: boolean; faceRefs: boolean; profile?: string; upscale: Scale; quality: Quality };
type Profile = Pick<Recipe, 'extras' | 'background'> & { id: string; name: string; upscale?: Scale };
type Model = { id: string; name: string };
type Catalog = { models: Model[]; preferred?: string; error?: string };
export type Dimensions = { width: number; height: number };
/** A face the AI changed (or lost) compared with the original. Positions are 0..1 of the saved picture. */
export type FaceDrift = { x: number; y: number; radius: number; distance: number; kind: 'changed' | 'missing' | 'resized' };
export type SavedPhoto = Dimensions & {
  path: string; previous: string; original: Dimensions; localScale?: number; warnings: string[]; captionModel?: string;
  faces?: { checked: number; drifted: FaceDrift[] };
  faceHelp?: { people: number; shots: number; blurry: number; resized: number };
};
export type Row = {
  path: string; recipe: Recipe; instructions: string; dimensions?: Dimensions; saved?: SavedPhoto;
  error?: string; errorHint?: string; errorCode?: string; downloadId?: string; skipped?: boolean;
};
export type Work = { path: string; done: number; total: number; started: number; stopping?: boolean; stage?: string; repair?: boolean };
type JobPoll =
  | { status: 'running'; stage?: string }
  | { status: 'done'; result: SavedPhoto }
  | { status: 'error'; statusCode: number; error: string; code?: string; hint?: string; retryable?: boolean; downloadId?: string };

class PhotoJobError extends ApiError {
  readonly code?: string;
  readonly hint?: string;
  readonly downloadId?: string;
  constructor(status: number, message: string, code?: string, hint?: string, downloadId?: string) {
    super(status, message);
    this.code = code;
    this.hint = hint;
    this.downloadId = downloadId;
  }
}

const SMART_UPSCALE_THRESHOLD_PIXELS = 8_000_000;
const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const isTransientPollError = (err: unknown) =>
  !(err instanceof ApiError) || [502, 503, 504, 520, 521, 522, 523, 524].includes(err.status);

async function enhanceViaJob(
  body: Record<string, unknown>,
  onStage: (stage: string) => void,
  unmounted: { current: boolean },
): Promise<SavedPhoto> {
  const { id } = await api<{ id: string }>('POST', '/api/photos/jobs', body);
  let failures = 0;
  while (!unmounted.current) {
    await sleep(failures ? Math.min(4000, 1000 * failures) : 1500);
    if (unmounted.current) break;
    try {
      const poll = await api<JobPoll>('GET', `/api/photos/jobs/${id}`);
      failures = 0;
      if (poll.status === 'running') {
        if (poll.stage) onStage(poll.stage);
        continue;
      }
      if (poll.status === 'done') return poll.result;
      throw new PhotoJobError(poll.statusCode, poll.error, poll.code, poll.hint, poll.downloadId);
    } catch (err) {
      if (err instanceof PhotoJobError) throw err;
      if (err instanceof ApiError && err.status === 404) {
        throw new ApiError(404, 'Job status unavailable. Check History before trying again.');
      }
      if (!isTransientPollError(err) || ++failures > 20) throw err;
    }
  }
  throw new Error('Cancelled');
}

const actionFor = (r: Recipe) => r.background === 'only' ? 'transparent' : r.source.action;
const catalogKey = (r: Recipe) => `${r.source.service}:${actionFor(r)}`;
const supportsMaxQuality = (service: string, model?: string) => service === 'openai' && !!model && /^gpt-image-2(?:\.[56]-|$|-\d)/.test(model);
const clearError = { error: undefined, errorHint: undefined, errorCode: undefined, skipped: false } as const;

function modelName(model: Model) {
  return model.name.replace(/^gpt-image-(2\.[56])-(sunburst|flare)/, (_, version: string, family: string) =>
    `GPT Image ${version} ${family === 'sunburst' ? 'Sunburst' : 'Flare'}`);
}

async function loadCatalog(key: string): Promise<Catalog> {
  const [service, action] = key.split(':');
  const { models } = await api<{ models: Model[] }>('GET', `/api/photos/models?service=${service}&action=${action}`);
  if (!models.length) return { models, error: 'No compatible models. Choose another service.' };
  const last = localStorage.getItem(`photo-model:${key}`);
  const preferred = models.find((m) => m.id === last) ?? (service === 'openai'
    ? models.find((m) => m.id === 'gpt-image-2.6-sunburst') ?? models.find((m) => m.id === 'gpt-image-2.5-sunburst')
    : models[0]);
  return { models, preferred: preferred?.id };
}

function settings(row: Row, catalog?: Catalog) {
  const { source, model, extras, background, quality } = row.recipe;
  const action = actionFor(row.recipe);
  const chosenModel = model ?? catalog?.preferred;
  return {
    service: source.service, model: chosenModel, action,
    upscale: action === 'transparent' || extras.includes('print') ? 1 : row.recipe.upscale,
    ...(supportsMaxQuality(source.service, chosenModel) && !extras.includes('print') && action !== 'transparent' ? { quality } : {}),
    extras: action === 'transparent' ? [] : extras.filter((id) => action === 'restore' || basic.some(([key]) => id === key)).sort(),
    instructions: source.service === 'local' ? '' : row.instructions.trim(), cutout: background === 'after',
    describe: source.service !== 'local' && row.recipe.describe, faceRefs: row.recipe.faceRefs,
  };
}

export function Elapsed({ started }: { started: number }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [started]);
  return <span className="muted photo-time">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>;
}

export function DevelopingLight({ src }: { src: string }) {
  return <span className="photo-light" aria-hidden="true"><img src={src} alt="" /></span>;
}

interface EnhancerOptions {
  /** The photo on screen. */
  active: string;
  /** Photos "Enhance all" works through. */
  batch: string[];
  /** Nothing is fetched until the Enhance section has been opened once. */
  enabled: boolean;
  onChanged: () => void;
  /** A photo's file name changed (quick rename, or the editor changed its format). */
  onPath: (from: string, to: string) => void;
}

export type Enhancer = ReturnType<typeof useEnhancer>;

/** All enhancement choices and the work queue. Lives above the picture so it keeps going while you flip between photos. */
export function useEnhancer({ active: activePath, batch, enabled, onChanged, onPath }: EnhancerOptions) {
  const [firstSource] = useState<Source>(() => {
    const last = localStorage.getItem('photo-source') ?? localStorage.getItem('photo-service:restore');
    return sources.find((s) => s.id === last) ?? sources[0];
  });
  const blank = (path: string): Row => ({
    path, instructions: '', recipe: { source: firstSource, extras: [], background: 'keep', describe: true, faceRefs: true, upscale: 'auto', quality: 'high' },
  });
  const [store, setStore] = useState<Record<string, Row>>({});
  const rowOf = (path: string) => store[path] ?? blank(path);
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  const [work, setWork] = useState<Work | null>(null);
  const [applied, setApplied] = useState<'all' | 'failed' | false>(false);
  const [profiles, setProfiles] = useState<Profile[]>();
  const [profileName, setProfileName] = useState('');
  const [profileMode, setProfileMode] = useState<'add' | 'delete'>();
  const [profileError, setProfileError] = useState('');
  const [renameError, setRenameError] = useState('');
  const [editing, setEditing] = useState(false);
  const stop = useRef(false);
  const unmounted = useRef(false);

  const rows = batch.map(rowOf);
  const active = rowOf(activePath);
  const { recipe, saved } = active;
  const profile = profiles?.find((p) => p.id === recipe.profile);
  const key = catalogKey(recipe);
  const catalog = catalogs[key];
  const only = recipe.background === 'only';
  const restoring = actionFor(recipe) === 'restore';
  const local = recipe.source.service === 'local';
  const options = restoring ? [...basic.filter(([id]) => id !== 'family'), ...detailed] : basic;
  const input = (row: Row) => settings(row, catalogs[catalogKey(row.recipe)]);
  const dimensions = (row: Row) => row.saved?.original ?? row.dimensions;
  const original = dimensions(active);
  const tooLarge = (row: Row) => {
    const size = dimensions(row);
    const scale = input(row).upscale;
    return size && typeof scale === 'number' && scale > 1 && size.width * size.height * scale ** 2 > 64_000_000;
  };
  const pending = rows.filter((r) => !r.saved && !r.error);
  const failedRows = rows.filter((r) => !r.saved && r.error);
  const complete = rows.filter((r) => r.saved).length;
  const running = activePath === work?.path;
  const valid = (row: Row) => {
    const model = input(row).model;
    return !tooLarge(row) && !!catalogs[catalogKey(row.recipe)]?.models.some((m) => m.id === model);
  };
  const locked = !!work || editing;

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api<{ profiles: Profile[] }>('GET', '/api/photos/profiles').then(
      (result) => { if (live) setProfiles(result.profiles); },
      (err: Error) => { if (live) setProfileError(err.message); },
    );
    return () => { live = false; };
  }, [enabled]);
  useEffect(() => {
    if (!enabled || catalog) return;
    const keep = (value: Catalog) => setCatalogs((prev) => ({ ...prev, [key]: value }));
    loadCatalog(key).then(keep, (err: Error) => keep({ models: [], error: err.message }));
  }, [enabled, key, catalog]);
  useEffect(() => {
    unmounted.current = false;
    return () => { stop.current = true; unmounted.current = true; };
  }, []);
  // Switching photos clears per-photo notices.
  useEffect(() => { setApplied(false); setProfileMode(undefined); setRenameError(''); }, [activePath]);

  const update = (path: string, changes: Partial<Row>) =>
    setStore((prev) => ({ ...prev, [path]: { ...(prev[path] ?? blank(path)), ...changes } }));
  const move = (from: string, to: string) => {
    if (from === to) return;
    setStore((prev) => {
      const { [from]: row, ...rest } = prev;
      return row ? { ...rest, [to]: { ...row, path: to } } : prev;
    });
    setWork((w) => w && w.path === from ? { ...w, path: to } : w);
    onPath(from, to);
  };
  const change = (changes: Partial<Recipe>) => {
    setApplied(false);
    const reset = changes.extras || changes.background || changes.source || changes.upscale || changes.quality;
    if (reset && profileMode === 'delete') setProfileMode(undefined);
    update(activePath, { recipe: { ...recipe, ...(reset && { profile: undefined }), ...changes }, ...clearError });
  };
  const switchSource = (sourceId: Source['id']) => {
    const next = sources.find((s) => s.id === sourceId);
    if (next) change({ source: next, model: undefined });
  };
  const setBackground = (mode: Recipe['background'], selected?: Profile) => {
    const source = mode === 'only' && recipe.source.id === 'copilot' ? builtIn : recipe.source;
    const model = source === builtIn && (mode === 'only' || only) ? undefined : input(active).model;
    change({ background: mode, source, model, ...(selected && { profile: selected.id, extras: selected.extras, upscale: selected.upscale ?? 'auto' }) });
  };
  const manageProfile = async () => {
    setEditing(true);
    setProfileError('');
    try {
      if (profileMode === 'delete' && profile) {
        const result = await api<{ profiles: Profile[] }>('DELETE', `/api/photos/profiles/${profile.id}`);
        setProfiles(result.profiles);
      } else if (profileMode === 'add') {
        const result = await api<{ profiles: Profile[]; id: string }>('POST', '/api/photos/profiles', {
          name: profileName.trim(), extras: input(active).extras, background: recipe.background, upscale: input(active).upscale,
        });
        setProfiles(result.profiles);
        update(activePath, { recipe: { ...recipe, profile: result.id } });
      }
      setProfileMode(undefined);
    } catch (err) {
      setProfileError((err as Error).message);
    } finally {
      setEditing(false);
    }
  };
  const rename = async () => {
    setEditing(true);
    setRenameError('');
    try {
      const result = await api<{ path: string }>('POST', '/api/rename', { path: activePath, quickPhoto: true });
      if (saved) update(activePath, { saved: { ...saved, path: result.path } });
      move(activePath, result.path);
      onChanged();
    } catch (err) {
      setRenameError((err as Error).message);
    } finally {
      setEditing(false);
    }
  };
  const applyTo = (scope: 'all' | 'failed') => {
    const { model, extras } = input(active);
    const copy = { ...recipe, model, extras };
    setStore((prev) => {
      const next = { ...prev };
      for (const path of batch) {
        const r = prev[path] ?? blank(path);
        if (r.saved) continue;
        if (scope === 'failed' && !r.error && path !== activePath) continue;
        next[path] = { ...r, recipe: copy, ...clearError };
      }
      return next;
    });
    setApplied(scope);
  };

  /** Runs the selection one photo at a time. `repairFrom` instead redoes the enhancement starting from that earlier version, with faces locked. */
  const run = async (selection: Row[], repairFrom?: string) => {
    stop.current = false;
    setApplied(false);
    setProfileMode(undefined);
    setRenameError('');
    localStorage.setItem('photo-source', selection[0]!.recipe.source.id);
    for (const row of selection) localStorage.setItem(`photo-model:${catalogKey(row.recipe)}`, input(row).model!);
    for (const [i, row] of selection.entries()) {
      if (stop.current) {
        const skipped = new Set(selection.slice(i).map((r) => r.path));
        setStore((prev) => {
          const next = { ...prev };
          for (const path of skipped) next[path] = { ...(prev[path] ?? blank(path)), skipped: true };
          return next;
        });
        break;
      }
      setWork({ path: row.path, done: i, total: selection.length, started: Date.now(), repair: !!repairFrom });
      update(row.path, { ...clearError, saved: undefined });
      const body = repairFrom ? { path: row.path, ...input(row), repairFrom } : { path: row.path, ...input(row) };
      try {
        const result = await enhanceViaJob(
          body,
          (stage) => setWork((current) => current && current.path === row.path ? { ...current, stage } : current),
          unmounted,
        );
        if (unmounted.current) return;
        update(row.path, { saved: result, downloadId: undefined, dimensions: { width: result.width, height: result.height } });
        move(row.path, result.path);
        onChanged();
      } catch (err) {
        if (unmounted.current) return;
        const errorHint = err instanceof PhotoJobError ? err.hint : undefined;
        const errorCode = err instanceof PhotoJobError ? err.code : undefined;
        update(row.path, {
          error: (err as Error).message,
          errorHint,
          errorCode,
          ...(err instanceof PhotoJobError && err.downloadId && { downloadId: err.downloadId }),
        });
        // Stop the batch if the session expired or another job already owns the per-user lock.
        if (err instanceof ApiError && (err.status === 401 || (err.status === 409 && !(err instanceof PhotoJobError)))) {
          stop.current = true;
        }
      }
    }
    setWork(null);
  };
  const status = (row: Row) => {
    if (work?.path === row.path) return 'Processing';
    if (row.saved) return 'Saved';
    if (row.error) return row.downloadId ? 'Save failed' : 'Failed';
    if (row.skipped) return 'Skipped';
    if (tooLarge(row)) return 'Reduce size';
    if (catalogs[catalogKey(row.recipe)] && !valid(row)) return 'Choose model';
    return 'Queued';
  };

  return {
    store, rows, active, activePath, recipe, saved, profile, profiles, catalog, only, restoring, local, options, original,
    pending, failedRows, complete, running, locked, editing, work, applied, profileMode, profileName, profileError, renameError,
    input, valid, tooLarge, status, update, change, switchSource, setBackground, manageProfile, rename, applyTo, run,
    setProfileMode, setProfileName, setProfileError, move, setEditing,
    /** Busy with a job or a file change that should not be interrupted. */
    busy: !!work || editing,
    stop: () => { stop.current = true; setWork((w) => w && { ...w, stopping: true }); },
  };
}

export function EnhanceStatus({ e, onFollow, onGo, following }: { e: Enhancer; onFollow: () => void; onGo: (path: string) => void; following: boolean }) {
  const { work, pending, complete, failedRows, rows } = e;
  const multi = rows.length > 1;
  if (!work && !complete && !failedRows.length && !(multi && pending.length)) return null;
  const jump = () => {
    const idx = failedRows.findIndex((r) => r.path === e.activePath);
    onGo(failedRows[(idx + 1) % failedRows.length]!.path);
  };
  return <>
    <div className="pf-progress" role="status">
      {work && <>
        <I.magic size={18} />
        <strong>{work.repair ? 'Fixing faces' : `Processing ${work.done + 1} of ${work.total}`}</strong>
        <span className="pf-running">{baseOf(work.path)}</span>
        {work.stage && <span className="muted">{work.stage}</span>}
        <Elapsed key={work.started} started={work.started} />
        {!following && <button className="ghost small" onClick={onFollow}>Follow</button>}
      </>}
      {!work && multi && pending.length > 0 && <span>{pending.length} pending</span>}
      {complete > 0 && <span>{complete} saved</span>}
      {failedRows.length > 0 && <button type="button" className="pf-fail-pill" title="Jump to next failed photo" onClick={jump}>{failedRows.length} failed</button>}
    </div>
    {multi && <progress className="pf-bar" aria-label="Batch progress" aria-busy={!!work} max={rows.length} value={complete + failedRows.length} />}
  </>;
}

type PlanShot = { face: string; path: string; level: 'sharp' | 'soft' | 'blurry'; pinned: boolean; banned: boolean; px: number };
type PlanInfo = { faces: { level: PlanShot['level'] }[]; people: { id: string; name: string; shots: PlanShot[]; options: PlanShot[] }[] };
const levelWord = { sharp: 'Sharp', soft: 'Soft', blurry: 'Blurry' } as const;

/** Which other photos of each tagged person will guide the faces, with a way to pick or skip them. */
function FaceShots({ path, refresh, locked }: { path: string; refresh?: string; locked: boolean }) {
  const [plan, setPlan] = useState<PlanInfo>();
  const [error, setError] = useState('');
  const [more, setMore] = useState<string>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    setPlan(undefined);
    setError('');
    api<PlanInfo>('GET', `/api/photos/face-plan?path=${encodeURIComponent(path)}`)
      .then((next) => { if (live) setPlan(next); })
      .catch((err: Error) => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [path, refresh, version]);
  const choose = async (face: string, pref: 'auto' | 'pin' | 'ban') => {
    try {
      await api('POST', '/api/photos/face-ref', { face, pref });
      setVersion((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  if (error) return <small className="error" role="alert">{error}</small>;
  if (!plan) return <small className="muted">Looking for faces…</small>;
  const blurry = plan.faces.filter((f) => f.level === 'blurry').length;
  const tile = (shot: PlanShot, used: boolean) => (
    <figure className={`pf-shot${used ? '' : ' off'}`} key={shot.face}>
      <img src={`/api/photos/people/${shot.face}`} alt="" loading="lazy" />
      <figcaption>
        <span className={`pf-level ${shot.level}`}>{levelWord[shot.level]}</span>
        {shot.pinned || shot.banned
          ? <button type="button" className="ghost small" disabled={locked} onClick={() => void choose(shot.face, 'auto')}>{shot.pinned ? 'Pinned' : 'Skipped'} · Undo</button>
          : used
            ? <button type="button" className="ghost small" disabled={locked} onClick={() => void choose(shot.face, 'ban')}>Skip</button>
            : <button type="button" className="ghost small" disabled={locked} onClick={() => void choose(shot.face, 'pin')}>Use</button>}
      </figcaption>
    </figure>
  );
  return <>
    {plan.people.length === 0 && <small className="muted">Tag the people in this photo, with clear pictures of them elsewhere, to guide the faces.</small>}
    {plan.people.map((person) => <div className="pf-person" key={person.id}>
      <div className="pf-line">
        <strong>{person.name}</strong>
        <small className="muted">{person.shots.length ? `Using ${person.shots.length} ${person.shots.length === 1 ? 'photo' : 'photos'}` : 'No clear photos yet'}</small>
      </div>
      {person.shots.length > 0 && <div className="pf-shots">{person.shots.map((s) => tile(s, true))}</div>}
      {person.options.length > 0 && <>
        <button type="button" className="ghost small" onClick={() => setMore(more === person.id ? undefined : person.id)}>
          {more === person.id ? 'Hide other photos' : `Other photos (${person.options.length})`}
        </button>
        {more === person.id && <div className="pf-shots">{person.options.map((s) => tile(s, false))}</div>}
      </>}
    </div>)}
    {blurry > 0 && <small className="muted">{blurry === 1 ? '1 face is' : `${blurry} faces are`} too blurry to improve and will be blended back from the original.</small>}
  </>;
}

/** The "Enhance" accordion section. `reference` is the oldest saved copy: the source of truth for faces. */
export function EnhanceSection({ e, reference }: { e: Enhancer; reference?: string }) {
  const { active, recipe, saved, catalog, only, restoring, local, options, original, profile, profiles, work, locked } = e;
  const multi = e.rows.length > 1;
  const failed = e.failedRows.length;
  const aiEditor = recipe.source.service === 'openai' || recipe.source.service === 'copilot';
  const drifted = saved?.faces?.drifted.length ?? 0;
  const first = e.failedRows[0];
  // What every edit already does, shown as locked choices at the top of Enhancements.
  const fixed = only ? [] : restoring
    ? ['Balance light & color', 'Recover detail', 'Reduce noise', 'Repair damage', 'Preserve faces & expressions']
    : ['Exposure', 'Color', 'Contrast', 'Sharpening'];
  return <>
    {active.error && <div className="pf-error-box" role="alert">
      <strong>{active.error}</strong>
      {active.errorHint && <small>{active.errorHint}</small>}
      {!locked && <div className="pf-error-actions">
        {active.errorCode === 'size_limit' && recipe.upscale !== 'auto' && (
          <button type="button" className="ghost small" onClick={() => e.change({ upscale: 'auto' })}>Use Smart upscale</button>
        )}
        {recipe.source.service === 'openai' && recipe.quality === 'max' && (
          <button type="button" className="ghost small" onClick={() => e.change({ quality: 'high' })}>Use Balanced quality</button>
        )}
        {recipe.source.service === 'openai' && !only && (
          <button type="button" className="ghost small" onClick={() => e.switchSource('copilot')}>Switch to Copilot</button>
        )}
        {recipe.source.service === 'copilot' && (
          <button type="button" className="ghost small" onClick={() => e.switchSource('openai')}>Switch to OpenAI</button>
        )}
        {recipe.source.service !== 'local' && (
          <button type="button" className="ghost small" onClick={() => e.switchSource('local')}>Use Built in</button>
        )}
        {e.valid(active) && <button type="button" className="ghost small" onClick={() => void e.run([active])}>Retry photo</button>}
      </div>}
    </div>}
    {active.downloadId && <div className="pf-line tiny">
      <a className="btn ghost small" href={`/api/photos/${active.downloadId}?download=1`}><I.download size={16} />Download unsaved enhancement</a>
      <span>Available for 1 hour</span>
    </div>}
    {saved && <div className="pf-result">
      <strong><I.check size={15} /> Saved as a new version</strong>
      <small className="muted">Restore any earlier one from Versions.</small>
      {saved.width * saved.height < saved.original.width * saved.original.height && <small>Fewer pixels than the original. Zoom in to check details.</small>}
      {saved.warnings.map((warning) => <small className="error" role="alert" key={warning}>{warning}</small>)}
      {saved.captionModel && <small className="muted">Description by {saved.captionModel} · See image details</small>}
      {saved.localScale && <small className="muted">Enhanced detail with local AI upscaling</small>}
      {saved.faces && saved.faces.checked > 0 && (drifted
        ? <small className="pf-face-warn" role="alert">
          {drifted === 1 ? '1 face looks different from the original.' : `${drifted} faces look different from the original.`} Marked on the picture.
        </small>
        : <small className="pf-success"><I.check size={14} /> {saved.faces.checked === 1 ? 'The face matches' : `All ${saved.faces.checked} faces match`} the original.</small>)}
      {saved.faceHelp && saved.faceHelp.shots > 0 && <small className="muted">Used {saved.faceHelp.shots} other {saved.faceHelp.shots === 1 ? 'photo' : 'photos'} to guide the faces.</small>}
      {saved.faceHelp && saved.faceHelp.resized > 0 && <small className="muted">
        {saved.faceHelp.resized === 1 ? '1 head came back a different size, so it was resized to match the original.' : `${saved.faceHelp.resized} heads came back a different size, so they were resized to match the original.`}
      </small>}
      {saved.faceHelp && saved.faceHelp.blurry > 0 && <small className="muted">
        {saved.faceHelp.blurry === 1 ? '1 face was too blurry to improve, so it was blended back from the original.' : `${saved.faceHelp.blurry} faces were too blurry to improve, so they were blended back from the original.`}
      </small>}
    </div>}
    {!only && aiEditor && <div className="pf-faces-box">
      <strong>Faces</strong>
      <label className="caption-choice">
        <input type="checkbox" checked={recipe.faceRefs} disabled={locked} onChange={(ev) => e.change({ faceRefs: ev.target.checked })} />
        <span>Use other photos of the people<small className="muted">Sends close-ups of tagged people to {recipe.source.service === 'copilot' ? 'Copilot' : 'OpenAI'}. Names are never sent.</small></span>
      </label>
      {recipe.faceRefs && <FaceShots path={active.path} refresh={saved?.previous} locked={locked} />}
      {reference && <>
        <small className="muted">Redoes the enhancement from the first version, so faces are improved but never replaced.</small>
        <button type="button" className={drifted ? 'primary small' : 'ghost small'} disabled={locked || !e.valid(active)}
          onClick={() => void e.run([active], reference)}>
          <I.users size={16} />Fix faces from the original
        </button>
      </>}
    </div>}
    {reference && !only && !aiEditor && <div className="pf-faces-box">
      <strong>Faces</strong>
      <small className="muted">Redoes the enhancement from the first version, so faces are improved but never replaced.</small>
      <button type="button" className="ghost small" disabled={locked} onClick={() => e.switchSource('openai')}>
        <I.users size={16} />Use OpenAI to fix faces
      </button>
    </div>}
    <fieldset aria-label="Enhancements" disabled={locked}>
      {multi && <div className="pf-line pf-apply-row">
        <strong>For this photo</strong>
        <div className="pf-apply-btns">
          {failed > 0 && <button type="button" className="ghost small" disabled={!e.valid(active)}
            title="Copy the service, model and enhancements to failed photos so you can retry them together" onClick={() => e.applyTo('failed')}>
            {e.applied === 'failed' ? <><I.check size={15} />Applied</> : `Apply to failed (${failed})`}
          </button>}
          <button type="button" className="ghost small" disabled={!e.valid(active)}
            title="Copy the service, model and enhancements, not written instructions" onClick={() => e.applyTo('all')}>
            {e.applied === 'all' ? <><I.check size={15} />Applied</> : 'Apply to all'}
          </button>
        </div>
      </div>}
      <div className="pf-pair">
        <label className="field"><span>Service</span>
          <select value={recipe.source.id} onChange={(ev) => e.change({ source: sources.find((s) => s.id === ev.target.value)!, model: undefined })}>
            {sources.filter((s) => !only || s.id !== 'copilot').map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
          </select>
        </label>
        <label className="field"><span>Model</span>
          <select value={e.input(active).model ?? ''} disabled={!catalog?.models.length} onChange={(ev) => e.change({ model: ev.target.value })}>
            {!e.input(active).model && <option value="">{catalog ? catalog.error ? 'Unavailable' : 'Choose model' : 'Loading…'}</option>}
            {catalog?.models.map((m) => <option key={m.id} value={m.id}>{modelName(m)}</option>)}
          </select>
        </label>
      </div>
      {catalog?.error && <span className="error" role="alert">{catalog.error}</span>}
      {catalog && !catalog.error && !e.tooLarge(active) && !e.valid(active) && <span className="error" role="alert">Choose an available model.</span>}
      <div className="pf-profiles">
        <strong>Enhancements</strong>
        <select aria-label="Enhancement profile" value={profile?.id ?? ''} disabled={!profiles} onChange={(ev) => {
          const selected = profiles?.find((p) => p.id === ev.target.value);
          e.setProfileMode(undefined);
          e.setProfileError('');
          if (selected) e.setBackground(selected.background, selected);
          else e.change({ profile: undefined });
        }}>
          <option value="">Custom</option>
          {profiles?.map((p) => {
            const incompatible = recipe.source.action !== 'restore' && p.extras.some((id) => !basic.some(([key]) => key === id));
            const needsCutout = recipe.source.id === 'copilot' && p.background === 'only';
            return <option value={p.id} key={p.id} disabled={incompatible || needsCutout}>
              {p.name}{incompatible ? ' · Needs image editor' : needsCutout ? ' · Choose another service' : ''}
            </option>;
          })}
        </select>
        <button className="ghost small icon-only" aria-label={profile ? 'Delete profile' : 'Add profile'} title={profile ? 'Delete profile' : 'Add profile'}
          disabled={!profiles} onClick={() => { e.setProfileName(''); e.setProfileError(''); e.setProfileMode(profile ? 'delete' : 'add'); }}>
          {profile ? <I.trash size={16} /> : <I.plus size={16} />}
        </button>
      </div>
      {e.profileMode && <form className="pf-profile-edit" onSubmit={(ev) => { ev.preventDefault(); void e.manageProfile(); }}>
        {e.profileMode === 'add'
          ? <input autoFocus aria-label="Profile name" maxLength={60} placeholder="Profile name" value={e.profileName} onChange={(ev) => e.setProfileName(ev.target.value)} />
          : <span>Delete “{profile?.name}”? Current choices stay.</span>}
        <button className={`${e.profileMode === 'add' ? 'primary' : 'danger'} small`} disabled={e.profileMode === 'add' && !e.profileName.trim()}>
          {e.profileMode === 'add' ? 'Save' : 'Delete'}
        </button>
        <button className="ghost small" type="button" onClick={() => { e.setProfileMode(undefined); e.setProfileError(''); }}>Cancel</button>
      </form>}
      {e.profileError && <small className="error" role="alert">{e.profileError}</small>}
      <div className="pf-options">
        {fixed.map((title) => (
          <label key={title} className="fixed" title="Always included">
            <input type="checkbox" checked disabled readOnly />{title}
          </label>
        ))}
        <label title="Keep the subject on a transparent background"><input type="checkbox" checked={recipe.background !== 'keep'} onChange={(ev) => e.setBackground(ev.target.checked ? 'after' : 'keep')} />Remove background</label>
        {recipe.background !== 'keep' && (
          <select aria-label="Background removal" value={recipe.background} onChange={(ev) => e.setBackground(ev.target.value === 'only' ? 'only' : 'after')}>
            <option value="after">Enhance first</option>
            <option value="only">Remove only</option>
          </select>
        )}
        {!only && options.filter(([id]) => (id !== 'print' || recipe.extras.includes(id)) && !(restoring && (id === 'noise' || id === 'damage'))).map(([id, title, hint]) => (
          <label key={id} title={hint}>
            <input type="checkbox" checked={recipe.extras.includes(id)}
              onChange={(ev) => e.change({ extras: ev.target.checked ? [...recipe.extras, id] : recipe.extras.filter((x) => x !== id) })} />
            {title}
          </label>
        ))}
      </div>
      {supportsMaxQuality(recipe.source.service, e.input(active).model) && !only && !recipe.extras.includes('print') && <div className="pf-scale">
        <span className="pf-scale-label">Quality</span>
        <div role="group" aria-label="OpenAI rendering quality">
          <button type="button" aria-pressed={recipe.quality === 'high'} onClick={() => e.change({ quality: 'high' })}>Balanced</button>
          <button type="button" aria-pressed={recipe.quality === 'max'} onClick={() => e.change({ quality: 'max' })}>Max · 4K</button>
        </div>
        <small className="muted">{recipe.quality === 'max' ? 'Slower · uses more quota' : 'Faster · reliable · 2.5K'}</small>
      </div>}
      {!only && !recipe.extras.includes('print') && <div className="pf-scale">
        <span className="pf-scale-label">Upscale</span>
        <div role="group" aria-label="Upscale mode">
          {([['auto', 'Smart'], [1, 'Off'], [2, '2×'], [4, '4×']] as const).map(([scale, label]) => (
            <button type="button" key={String(scale)} aria-pressed={recipe.upscale === scale}
              onClick={() => e.change({ upscale: scale })}>{label}</button>
          ))}
        </div>
        <small className="muted">{
          recipe.upscale === 'auto'
            ? original
              ? original.width * original.height < SMART_UPSCALE_THRESHOLD_PIXELS
                ? `2× → ${original.width * 2} × ${original.height * 2} px`
                : `Keeps ${original.width} × ${original.height} px (≥ 8 MP)`
              : '2× under 8 MP · keeps 8 MP+'
            : recipe.upscale === 1
              ? original ? `Keeps ${original.width} × ${original.height} px` : 'Original size'
              : original ? `${original.width * recipe.upscale} × ${original.height * recipe.upscale} px` : 'Width × height'
        }</small>
        {e.tooLarge(active) && <small className="error" role="alert">Over 64 MP. {recipe.upscale === 4 && original && original.width * original.height <= 16_000_000 ? 'Choose Smart or 2×.' : 'Choose Smart or Off.'}</small>}
      </div>}
      <label className="field pf-note">
        <span>Instructions · this photo only</span>
        <textarea rows={2} maxLength={1200} value={active.instructions} disabled={local} placeholder={local ? 'Choose a cloud service for instructions' : 'e.g. Keep the warm sunset glow'}
          onChange={(ev) => e.update(active.path, { instructions: ev.target.value, error: undefined, skipped: false })} />
      </label>
      {!local && <label className="caption-choice">
        <input type="checkbox" checked={recipe.describe} onChange={(ev) => e.change({ describe: ev.target.checked })} />
        <span>Add a photo description<small className="muted">Sends preview to Copilot · GPT Luna · Extra credits</small></span>
      </label>}
    </fieldset>
    <div className="pf-footer" inert={e.editing}>
      {work ? <>
        <span className="muted tiny">{work.stopping ? 'Stopping after this photo…' : `${work.done} of ${work.total} finished`}</span>
        {work.done + 1 < work.total && <button className="ghost small" disabled={work.stopping} onClick={e.stop}>Stop after this photo</button>}
      </> : <>
        {failed > 0 && (failed > 1 || (first && active.path !== first.path)) && (
          <button className={`${e.pending.length === 0 ? 'primary' : 'ghost'} pf-wide`} disabled={!e.failedRows.every(e.valid)} onClick={() => void e.run(e.failedRows)}>
            Retry failed {failed}
          </button>
        )}
        <button className={`${e.pending.length > 1 || (failed > 1 && e.pending.length === 0) ? 'ghost' : 'primary'} pf-wide`} disabled={!e.valid(active)} onClick={() => void e.run([active])}>
          <I.magic size={17} />{active.error ? 'Retry photo' : saved ? 'Enhance again' : 'Enhance image'}
        </button>
        {e.pending.length > (e.pending.includes(active) ? 1 : 0) && <button className="primary pf-wide" disabled={!e.pending.every(e.valid)} onClick={() => void e.run(e.pending)}>
          Enhance {e.pending.length === e.rows.length ? 'all' : 'remaining'} {e.pending.length}
        </button>}
        <button className="ghost icon-btn" aria-label="Quick rename" disabled={e.busy} title="Quick rename: YYYY.MM.DD - City - Short description" onClick={() => void e.rename()}>
          <I.sparkleEdit size={20} />
        </button>
      </>}
    </div>
    {e.renameError && <small className="error" role="alert">{e.renameError}</small>}
  </>;
}
