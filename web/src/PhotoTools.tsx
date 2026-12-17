import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, api, baseOf } from './api';
import { downloadFile } from './actions';
import { extOf, pictureTitle } from './fileTypes';
import { I } from './Icons';
import { ImageDetails, ZoomFrame } from './ImageDetails';
import { PhotoPeople } from './People';
import { Modal } from './Modals';

const formats = [
  ['jpg', 'JPG', 'High quality · white background'],
  ['png', 'PNG', 'Lossless · keeps transparency'],
  ['webp', 'WebP', 'Smaller file · supports transparency'],
  ['current', 'Current file', 'Exactly as stored'],
  ['gif', 'GIF', 'Up to 256 colors per frame'],
  ['tiff', 'TIFF', 'Lossless · for print and editing'],
] as const;

export function PictureDownload({ path, onClose }: { path: string; onClose: () => void }) {
  const [format, setFormat] = useState('jpg');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = baseOf(path);
  const download = async () => {
    setBusy(true);
    setError('');
    try {
      if (format === 'current') downloadFile(path);
      else {
        const res = await fetch(`/api/download?path=${encodeURIComponent(path)}&format=${format}`);
        if (!res.ok) throw new Error((await res.json()).error ?? 'Could not download this picture');
        const a = document.createElement('a');
        a.download = `${pictureTitle(name)}.${format}`;
        a.href = URL.createObjectURL(await res.blob());
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      }
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={`Download · ${pictureTitle(name)}`} onClose={() => !busy && onClose()}>
      <div className="choice">
        {formats.map(([id, label, detail]) => (
          <label key={id}>
            <input type="radio" name="format" value={id} checked={format === id} disabled={busy} onChange={() => setFormat(id)} />
            <span><strong>{label}{id === 'current' && ` · ${extOf(name).toUpperCase()}`}</strong><small>{detail}</small></span>
          </label>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="modal-actions">
        <button className="ghost" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="primary" disabled={busy} onClick={() => void download()}><I.download size={18} />{busy ? 'Preparing…' : 'Download'}</button>
      </div>
    </Modal>
  );
}

const basic = [
  ['family', 'Preserve faces', 'Protect identity and natural skin texture'],
  ['vacation', 'Enrich scenery', 'Bring out sky, scenery and natural light'],
  ['night', 'Lift shadows', 'Reveal dark details without losing the mood'],
  ['blurry', 'Reduce blur', 'Sharpen soft details without inventing features'],
  ['headshot', 'Relight portraits', 'Soften harsh light and flatter skin tones'],
  ['print', 'Fit 16 × 20 print', 'Fit at 300 dpi without cropping'],
  ['wow', 'Add cinematic light', 'Deepen contrast and grade colors'],
] as const;
const detailed = [
  ['allowFaceEdits', 'Allow AI face edits', 'Turn off face protection and use the editor’s faces instead'],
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
type Recipe = { source: Source; model?: string; extras: string[]; background: 'keep' | 'after' | 'only'; describe: boolean; profile?: string; upscale: Scale; quality: Quality };
type Profile = Pick<Recipe, 'extras' | 'background'> & { id: string; name: string; upscale?: Scale };
type Model = { id: string; name: string };
type Catalog = { models: Model[]; preferred?: string; error?: string };
type Dimensions = { width: number; height: number };
type Draft = Dimensions & { id: string; name: string; original?: Dimensions; localScale?: number; protectedFaces?: number; warnings?: string[]; captionModel?: string };
type Row = {
  path: string; recipe: Recipe; instructions: string; draft?: Draft; previewKey?: string; dimensions?: Dimensions;
  saved?: { path: string; previous: string }; error?: string; errorHint?: string; errorCode?: string; skipped?: boolean;
};
type Props = { paths: string[]; onClose: () => void; onChanged: () => void };
type Work = { mode: 'processing' | 'saving'; path: string; done: number; total: number; started: number; stopping?: boolean; stage?: string };
type JobPoll =
  | { status: 'running'; stage?: string }
  | { status: 'done'; result: Draft }
  | { status: 'error'; statusCode: number; error: string; code?: string; hint?: string; retryable?: boolean };

class PhotoJobError extends ApiError {
  readonly code?: string;
  readonly hint?: string;
  constructor(status: number, message: string, code?: string, hint?: string) {
    super(status, message);
    this.code = code;
    this.hint = hint;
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
): Promise<Draft> {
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
      throw new PhotoJobError(poll.statusCode, poll.error, poll.code, poll.hint);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new ApiError(404, 'Processing stopped because the server restarted. Try again.');
      }
      if (!isTransientPollError(err) || ++failures > 20) throw err;
    }
  }
  throw new Error('Cancelled');
}

const actionFor = (r: Recipe) => r.background === 'only' ? 'transparent' : r.source.action;
const catalogKey = (r: Recipe) => `${r.source.service}:${actionFor(r)}`;
const imageUrl = (path: string, stamp: string | number) => `/api/image?path=${encodeURIComponent(path)}&v=${stamp}`;
const supportsMaxQuality = (service: string, model?: string) => service === 'openai' && !!model && /^gpt-image-2(?:\.[56]-|$|-\d)/.test(model);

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
    describe: source.service !== 'local' && row.recipe.describe,
  };
}

function Elapsed({ started }: { started: number }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [started]);
  return <span className="muted photo-time">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>;
}

function DevelopingLight({ src }: { src: string }) {
  return <span className="photo-light" aria-hidden="true"><img src={src} alt="" /></span>;
}

function PhotoStage({ before, after, name, processing, stage, onSize }: {
  before: string; after?: string; name: string; processing: boolean; stage?: string; onSize: (size: Dimensions) => void;
}) {
  const [split, setSplit] = useState(50);
  const [ratio, setRatio] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState('');
  const comparing = after && loaded && !processing;
  return (
    <div className="pf-bounds">
      <ZoomFrame className="pf-stage pf-frame checker" style={ratio ? { aspectRatio: ratio, width: `min(100%, ${ratio * 100}cqh)` } : { height: '100%' }}>
        <img src={before} alt={`Before: ${name}`} onLoad={({ currentTarget: img }) => {
          setRatio(img.naturalWidth / img.naturalHeight);
          onSize({ width: img.naturalWidth, height: img.naturalHeight });
        }}
          onError={() => setFailed('Original unavailable')} />
        {processing && <DevelopingLight src={before} />}
        {after && !processing && (
          <div className="pf-after checker" style={{ clipPath: `inset(0 0 0 ${comparing ? split : 100}%)` }}>
            <img src={after} alt={`After: ${name}`} onLoad={() => setLoaded(true)} onError={() => setFailed('Preview unavailable')} />
          </div>
        )}
        {comparing && (
          <>
            {split > 25 && <span className="pf-tag">Before</span>}
            {split < 75 && <span className="pf-tag right">After</span>}
            <input type="range" min="0" max="100" value={split} aria-label="Compare before and after"
              style={{ clipPath: `inset(0 calc(${100 - split}% - var(--grip)) 0 calc(${split}% - var(--grip)))` }}
              aria-valuetext={`${split}% before, ${100 - split}% after`} onChange={(e) => setSplit(e.currentTarget.valueAsNumber)} />
            <span className="pf-divider" style={{ left: `${split}%` }}><span><I.chevron size={16} /><I.chevron size={16} /></span></span>
          </>
        )}
        {processing && !failed && <span className="pf-tag pf-enhancing" aria-hidden="true"><I.magic size={16} />{stage ?? 'Enhancing…'}</span>}
        {failed && <span className="pf-tag" role="alert">{failed}</span>}
      </ZoomFrame>
    </div>
  );
}

function discardPreview(draft: Draft) {
  void api('DELETE', `/api/photos/${draft.id}`).catch((err) => console.error('Could not remove photo preview', err));
}

export function PhotoTools({ paths, onClose, onChanged }: Props) {
  const group = useId();
  const [stamp] = useState(Date.now);
  const [rows, setRows] = useState<Row[]>(() => {
    const last = localStorage.getItem('photo-source') ?? localStorage.getItem('photo-service:restore');
    const source = sources.find((s) => s.id === last) ?? sources[0];
    return paths.map((path) => ({ path, instructions: '', recipe: { source, extras: [], background: 'keep', describe: true, upscale: 'auto', quality: 'high' } }));
  });
  const [focus, setFocus] = useState<string | null>(null);
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  const [work, setWork] = useState<Work | null>(null);
  const [discard, setDiscard] = useState(false);
  const [applied, setApplied] = useState<'all' | 'failed' | false>(false);
  const [profiles, setProfiles] = useState<Profile[]>();
  const [profileName, setProfileName] = useState('');
  const [profileMode, setProfileMode] = useState<'add' | 'delete'>();
  const [profileError, setProfileError] = useState('');
  const [renameError, setRenameError] = useState('');
  const [editing, setEditing] = useState(false);
  const stop = useRef(false);
  const unmounted = useRef(false);
  const list = useRef<HTMLUListElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const processing = work?.mode === 'processing';
  const active = rows.find((row) => row.path === (focus ?? work?.path)) ?? rows[0]!;
  const { recipe, draft, saved } = active;
  const file = saved?.path ?? active.path;
  const profile = profiles?.find((p) => p.id === recipe.profile);
  const key = catalogKey(recipe);
  const catalog = catalogs[key];
  const only = recipe.background === 'only';
  const restoring = actionFor(recipe) === 'restore';
  const local = recipe.source.service === 'local';
  const options = restoring ? [...basic.filter(([id]) => id !== 'family'), ...detailed] : basic;
  const input = (row: Row) => settings(row, catalogs[catalogKey(row.recipe)]);
  const dimensions = (row: Row) => row.draft?.original ?? row.dimensions;
  const original = dimensions(active);
  const tooLarge = (row: Row) => {
    const size = dimensions(row);
    const scale = input(row).upscale;
    return size && typeof scale === 'number' && scale > 1 && size.width * size.height * scale ** 2 > 64_000_000;
  };
  const current = (row: Row) => row.draft && row.previewKey === JSON.stringify(input(row));
  const ready = rows.filter((r) => !r.saved && current(r));
  const pending = rows.filter((r) => !r.saved && !current(r) && !r.error);
  const failedRows = rows.filter((r) => !r.saved && r.error && !current(r));
  const failed = failedRows.length;
  const complete = rows.filter((r) => r.saved).length;
  const paid = pending.filter((r) => r.recipe.source.service !== 'local').length;
  const running = processing && active.path === work.path;
  const before = saved ? `/api/image?path=${encodeURIComponent(saved.path)}&version=${saved.previous}` : imageUrl(active.path, stamp);
  const after = saved ? imageUrl(saved.path, draft!.id) : draft ? `/api/photos/${draft.id}` : undefined;
  const valid = (row: Row) => {
    const model = input(row).model;
    return !tooLarge(row) && !!catalogs[catalogKey(row.recipe)]?.models.some((m) => m.id === model);
  };
  const locked = !!work || !!saved || discard || editing;

  useEffect(() => {
    let live = true;
    api<{ profiles: Profile[] }>('GET', '/api/photos/profiles').then(
      (result) => { if (live) setProfiles(result.profiles); },
      (err: Error) => { if (live) setProfileError(err.message); },
    );
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (catalog) return;
    const store = (value: Catalog) => setCatalogs((prev) => ({ ...prev, [key]: value }));
    loadCatalog(key).then(store, (err: Error) => store({ models: [], error: err.message }));
  }, [key, catalog]);
  useEffect(() => () => { stop.current = true; unmounted.current = true; }, []);
  useEffect(() => {
    const selected = list.current?.querySelector('[aria-pressed="true"]');
    if (list.current && selected) {
      const box = list.current.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      list.current.scrollTop += Math.min(item.top - box.top, 0) + Math.max(item.bottom - box.bottom, 0);
    }
  }, [active.path]);

  const update = (path: string, changes: Partial<Row>) =>
    setRows((prev) => prev.map((row) => row.path === path ? { ...row, ...changes } : row));
  const change = (changes: Partial<Recipe>) => {
    setApplied(false);
    const reset = changes.extras || changes.background || changes.source || changes.upscale || changes.quality;
    if (reset && profileMode === 'delete') setProfileMode(undefined);
    update(active.path, { recipe: { ...recipe, ...(reset && { profile: undefined }), ...changes }, error: undefined, errorHint: undefined, errorCode: undefined, skipped: false });
  };
  const background = (mode: Recipe['background'], selected?: Profile) => {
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
        update(active.path, { recipe: { ...recipe, profile: result.id } });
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
      const result = await api<{ path: string }>('POST', '/api/rename', {
        path: file, quickPhoto: true, draft: !saved && current(active) ? draft?.id : undefined,
      });
      update(active.path, { path: result.path, saved: saved && { ...saved, path: result.path } });
      setFocus(result.path);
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
    setRows((prev) => prev.map((r) => {
      if (r.saved) return r;
      if (scope === 'failed' && !(r.error && !current(r)) && r.path !== active.path) return r;
      return { ...r, recipe: copy, error: undefined, errorHint: undefined, errorCode: undefined, skipped: false };
    }));
    setApplied(scope);
  };
  const jumpToFailed = () => {
    if (!failedRows.length) return;
    const idx = failedRows.findIndex((r) => r.path === active.path);
    const next = failedRows[(idx + 1) % failedRows.length]!;
    setFocus(next.path);
  };
  const switchSource = (sourceId: Source['id']) => {
    const next = sources.find((s) => s.id === sourceId);
    if (next) change({ source: next, model: undefined });
  };
  const run = async (selection: Row[], mode: Work['mode']) => {
    stop.current = false;
    setApplied(false);
    setProfileMode(undefined);
    setRenameError('');
    setFocus(null);
    workspace.current?.scrollTo({ top: 0 });
    if (mode === 'processing') {
      localStorage.setItem('photo-source', selection[0]!.recipe.source.id);
      for (const row of selection) localStorage.setItem(`photo-model:${catalogKey(row.recipe)}`, input(row).model!);
    }
    for (const [i, row] of selection.entries()) {
      if (stop.current) {
        const skipped = new Set(selection.slice(i).map((r) => r.path));
        setRows((prev) => prev.map((r) => skipped.has(r.path) ? { ...r, skipped: true } : r));
        break;
      }
      setWork({ mode, path: row.path, done: i, total: selection.length, started: Date.now() });
      update(row.path, { error: undefined, errorHint: undefined, errorCode: undefined, skipped: false });
      try {
        if (mode === 'processing') {
          const params = input(row);
          const next = await enhanceViaJob(
            { path: row.path, ...params },
            (stage) => setWork((current) => current && current.path === row.path ? { ...current, stage } : current),
            unmounted,
          );
          if (unmounted.current) return;
          update(row.path, { draft: next, previewKey: JSON.stringify(params) });
          if (row.draft) discardPreview(row.draft);
        } else if (row.draft) {
          const result = await api<{ path: string; previous: string }>('POST', `/api/photos/${row.draft.id}/save`);
          update(row.path, { saved: result });
          onChanged();
        }
      } catch (err) {
        if (unmounted.current) return;
        const expired = mode === 'saving' && err instanceof ApiError && err.status === 404;
        const errorHint = err instanceof PhotoJobError ? err.hint : undefined;
        const errorCode = err instanceof PhotoJobError ? err.code : undefined;
        update(row.path, {
          error: (err as Error).message,
          errorHint,
          errorCode,
          ...(expired && { draft: undefined, previewKey: undefined }),
        });
        // Stop the batch if the session expired or another job already owns the per-user lock.
        if (mode === 'processing' && err instanceof ApiError && (err.status === 401 || err.status === 409)) {
          stop.current = true;
        }
      }
    }
    setFocus((p) => p ?? selection[0]!.path);
    setWork(null);
  };
  const close = (confirmed = false) => {
    if (work || editing) return;
    if (discard && !confirmed) return setDiscard(false);
    const unsaved = rows.filter((r) => r.draft && !r.saved);
    if (unsaved.length && !confirmed) return setDiscard(true);
    for (const row of unsaved) discardPreview(row.draft!);
    onClose();
  };
  const status = (row: Row) => {
    if (work?.path === row.path) return processing ? 'Processing' : 'Saving';
    if (row.saved) return 'Saved';
    if (row.error) return current(row) ? 'Save failed' : 'Failed';
    if (current(row)) return 'Ready';
    if (row.skipped) return 'Skipped';
    if (row.draft) return 'Changes pending';
    if (tooLarge(row)) return 'Reduce size';
    if (catalogs[catalogKey(row.recipe)] && !valid(row)) return 'Choose model';
    return 'Queued';
  };

  return (
    <Modal title={`Image Enhancement · ${rows.length} ${rows.length === 1 ? 'photo' : 'photos'}`} onClose={() => close()} wide="xl">
      <div className="pf-progress" role="status">
        {work && <>
          <I.magic size={18} />
          <strong>{processing ? 'Processing' : 'Saving'} {work.done + 1} of {work.total}</strong>
          <span className="pf-running">{baseOf(work.path)}</span>
          {work.stage && <span className="muted">{work.stage}</span>}
          <Elapsed key={work.started} started={work.started} />
          {focus && <button className="ghost small" onClick={() => setFocus(null)}>Follow</button>}
        </>}
        <span>{ready.length} ready</span>
        {!work && pending.length > 0 && <span>{pending.length} pending</span>}
        {complete > 0 && <span>{complete} saved</span>}
        {failed > 0 && <button type="button" className="pf-fail-pill" title="Jump to next failed photo" onClick={jumpToFailed}>{failed} failed</button>}
      </div>
      <progress className="pf-bar" aria-label="Batch progress" aria-busy={processing} max={rows.length} value={ready.length + complete + failed} />
      <div className="pf-workspace" ref={workspace}>
        {rows.length > 1 && <ul className="pf-list" aria-label="Photos" ref={list}>
          {rows.map((row) => {
            const thumb = `${imageUrl(row.saved?.path ?? row.path, row.saved ? row.draft!.id : stamp)}&thumb=1`;
            const label = status(row);
            const extras = input(row).extras.length + Number(row.recipe.background !== 'keep');
            return (
              <li key={row.path}>
                <button aria-pressed={row === active} title={row.path} disabled={editing} onClick={() => {
                  setFocus(row.path); setApplied(false); setProfileMode(undefined); setRenameError(''); if (profiles) setProfileError('');
                }}>
                  <span className="pf-thumb">
                    <img src={thumb} loading="lazy" alt="" />
                    {processing && row.path === work.path && <DevelopingLight src={thumb} />}
                  </span>
                  <span className="pf-item">
                    <strong>{pictureTitle(baseOf(row.path))}</strong>
                    <small className={row.error ? 'error' : row.saved || current(row) ? 'pf-success' : 'muted'}>{label}{extras > 0 && ` · +${extras}`}{row.instructions.trim() && ' · Note'}</small>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>}
        <section className="pf-review" aria-label="Review photo">
          <div className="pf-line pf-name">
            <strong title={file}>{pictureTitle(baseOf(file))}</strong>
            <button className="ghost icon-only" aria-label="Quick rename" title="Quick rename: YYYY.MM.DD - City - Short description" disabled={!!work || discard || editing}
              onClick={() => void rename()}><I.sparkleEdit size={18} /></button>
            <small className="muted">{status(active)}</small>
          </div>
          {renameError && <small className="error" role="alert">{renameError}</small>}
          <PhotoStage key={`${before}:${after}`} before={before} after={after} name={baseOf(active.path)} processing={running} stage={work?.stage}
            onSize={(dimensions) => update(active.path, { dimensions })} />
          <div className="pf-line tiny">
            <a href={before} target="_blank" rel="noreferrer">Original{original && ` · ${original.width} × ${original.height}`}</a>
            {draft && after && !running && <a href={after} target="_blank" rel="noreferrer">{saved ? 'Saved' : current(active) ? 'Preview' : 'Last preview'} · {draft.width} × {draft.height}</a>}
          </div>
          {draft && !saved && !running && <div className="pf-line tiny">
            <a className="btn ghost small" href={`/api/photos/${draft.id}?download=1`}><I.download size={16} />Download</a>
            <span className="muted">{current(active) ? 'Preview lasts 1 hour' : 'Settings changed · preview again'}</span>
          </div>}
          {draft?.original && draft.width * draft.height < draft.original.width * draft.original.height && <small>Fewer pixels than the original. Check details before saving.</small>}
          {active.error && <div className="pf-error-box" role="alert">
            <strong>{active.error}</strong>
            {active.errorHint && <small>{active.errorHint}</small>}
            {!locked && <div className="pf-error-actions">
              {active.errorCode === 'size_limit' && recipe.upscale !== 'auto' && (
                <button type="button" className="ghost small" onClick={() => change({ upscale: 'auto' })}>Use Smart upscale</button>
              )}
              {recipe.source.service === 'openai' && recipe.quality === 'max' && (
                <button type="button" className="ghost small" onClick={() => change({ quality: 'high' })}>Use Balanced quality</button>
              )}
              {recipe.source.service === 'openai' && !only && (
                <button type="button" className="ghost small" onClick={() => switchSource('copilot')}>Switch to Copilot</button>
              )}
              {recipe.source.service === 'copilot' && (
                <button type="button" className="ghost small" onClick={() => switchSource('openai')}>Switch to OpenAI</button>
              )}
              {recipe.source.service !== 'local' && (
                <button type="button" className="ghost small" onClick={() => switchSource('local')}>Use Built in</button>
              )}
              {valid(active) && (
                <button type="button" className="ghost small" onClick={() => void run([active], 'processing')}>Retry photo</button>
              )}
            </div>}
          </div>}
          {draft?.warnings?.map((warning) => <small className="error" role="alert" key={warning}>{warning}</small>)}
          {draft?.protectedFaces !== undefined && <small className="muted">
            {draft.protectedFaces ? `${draft.protectedFaces} ${draft.protectedFaces === 1 ? 'face' : 'faces'} protected · Original detail with enhanced lighting`
              : 'No faces protected · Check any faces before saving'}
          </small>}
          {draft?.captionModel && <small className="muted">Description by {draft.captionModel} · See image details</small>}
          {draft?.localScale && <small className="muted">Enhanced detail with local AI upscaling</small>}
        </section>
        <aside className="pf-settings">
          <ImageDetails group={group} path={file} draft={saved ? undefined : draft?.id} previous={saved?.previous}
            disabled={!!work || discard || editing} onBusy={setEditing} />
          <PhotoPeople group={group} path={file} />
          <details className="image-info" name={group} open>
          <summary>Enhancements</summary>
          <fieldset aria-label="Enhancements" disabled={locked}>
          {rows.length > 1 && <div className="pf-line pf-apply-row">
            <strong>For this photo</strong>
            <div className="pf-apply-btns">
              {failed > 0 && <button type="button" className="ghost small" disabled={!valid(active)}
                title="Copy the service, model and enhancements to failed photos so you can retry them together" onClick={() => applyTo('failed')}>
                {applied === 'failed' ? <><I.check size={15} />Applied</> : `Apply to failed (${failed})`}
              </button>}
              <button type="button" className="ghost small" disabled={!valid(active)}
                title="Copy the service, model and enhancements, not written instructions" onClick={() => applyTo('all')}>
                {applied === 'all' ? <><I.check size={15} />Applied</> : 'Apply to all'}
              </button>
            </div>
          </div>}
          <div className="pf-pair">
            <label className="field"><span>Service</span>
              <select value={recipe.source.id} onChange={(e) => change({ source: sources.find((s) => s.id === e.target.value)!, model: undefined })}>
                {sources.filter((s) => !only || s.id !== 'copilot').map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
            <label className="field"><span>Model</span>
              <select value={input(active).model ?? ''} disabled={!catalog?.models.length} onChange={(e) => change({ model: e.target.value })}>
                {!input(active).model && <option value="">{catalog ? catalog.error ? 'Unavailable' : 'Choose model' : 'Loading…'}</option>}
                {catalog?.models.map((m) => <option key={m.id} value={m.id}>{modelName(m)}</option>)}
              </select>
            </label>
          </div>
          {catalog?.error && <span className="error" role="alert">{catalog.error}</span>}
          {catalog && !catalog.error && !tooLarge(active) && !valid(active) && <span className="error" role="alert">Choose an available model.</span>}
          <div className="pf-defaults">
            <strong>{only ? 'Background only' : 'Included by default'}</strong>
            <span>{only ? 'Keep the subject. Remove the background.' : restoring
              ? `Balance light & color · Recover detail · Reduce noise · Repair damage${recipe.extras.includes('allowFaceEdits') ? '' : ' · Protect detected faces'}`
              : 'Exposure · Color · Contrast · Sharpening'}</span>
          </div>
          <label className="field pf-note">
            <span>Instructions · this photo only</span>
            <textarea rows={2} maxLength={1200} value={active.instructions} disabled={local} placeholder={local ? 'Choose a cloud service for instructions' : 'e.g. Keep the warm sunset glow'}
              onChange={(e) => update(active.path, { instructions: e.target.value, error: undefined, skipped: false })} />
          </label>
          {!local && <label className="caption-choice">
            <input type="checkbox" checked={recipe.describe} onChange={(e) => change({ describe: e.target.checked })} />
            <span>Add a photo description<small className="muted">Sends preview to Copilot · GPT Luna · Extra credits</small></span>
          </label>}
          <div className="pf-profiles">
            <strong>Enhancements</strong>
            <select aria-label="Enhancement profile" value={profile?.id ?? ''} disabled={!profiles} onChange={(e) => {
              const selected = profiles?.find((p) => p.id === e.target.value);
              setProfileMode(undefined);
              setProfileError('');
              if (selected) background(selected.background, selected);
              else change({ profile: undefined });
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
              disabled={!profiles} onClick={() => { setProfileName(''); setProfileError(''); setProfileMode(profile ? 'delete' : 'add'); }}>
              {profile ? <I.trash size={16} /> : <I.plus size={16} />}
            </button>
          </div>
          {profileMode && <form className="pf-profile-edit" onSubmit={(e) => { e.preventDefault(); void manageProfile(); }}>
            {profileMode === 'add'
              ? <input autoFocus aria-label="Profile name" maxLength={60} placeholder="Profile name" value={profileName} onChange={(e) => setProfileName(e.target.value)} />
              : <span>Delete “{profile?.name}”? Current choices stay.</span>}
            <button className={`${profileMode === 'add' ? 'primary' : 'danger'} small`} disabled={profileMode === 'add' && !profileName.trim()}>
              {profileMode === 'add' ? 'Save' : 'Delete'}
            </button>
            <button className="ghost small" type="button" onClick={() => { setProfileMode(undefined); setProfileError(''); }}>Cancel</button>
          </form>}
          {profileError && <small className="error" role="alert">{profileError}</small>}
          {supportsMaxQuality(recipe.source.service, input(active).model) && !only && !recipe.extras.includes('print') && <div className="pf-scale">
            <span className="pf-scale-label">Quality</span>
            <div role="group" aria-label="OpenAI rendering quality">
              <button type="button" aria-pressed={recipe.quality === 'high'} onClick={() => change({ quality: 'high' })}>Balanced</button>
              <button type="button" aria-pressed={recipe.quality === 'max'} onClick={() => change({ quality: 'max' })}>Max · 4K</button>
            </div>
            <small className="muted">{recipe.quality === 'max' ? 'Slower · uses more quota' : 'Faster · reliable · 2.5K'}</small>
          </div>}
          {!only && !recipe.extras.includes('print') && <div className="pf-scale">
            <span className="pf-scale-label">Upscale</span>
            <div role="group" aria-label="Upscale mode">
              {([['auto', 'Smart'], [1, 'Off'], [2, '2×'], [4, '4×']] as const).map(([scale, label]) => (
                <button type="button" key={String(scale)} aria-pressed={recipe.upscale === scale}
                  onClick={() => change({ upscale: scale })}>{label}</button>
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
            {tooLarge(active) && <small className="error" role="alert">Over 64 MP. {recipe.upscale === 4 && original && original.width * original.height <= 16_000_000 ? 'Choose Smart or 2×.' : 'Choose Smart or Off.'}</small>}
          </div>}
          <div className="pf-options">
            <label title="Keep the subject on a transparent background"><input type="checkbox" checked={recipe.background !== 'keep'} onChange={(e) => background(e.target.checked ? 'after' : 'keep')} />Remove background</label>
            {recipe.background !== 'keep' && (
              <select aria-label="Background removal" value={recipe.background} onChange={(e) => background(e.target.value === 'only' ? 'only' : 'after')}>
                <option value="after">Enhance first</option>
                <option value="only">Remove only</option>
              </select>
            )}
            {!only && options.filter(([id]) => id !== 'print' || recipe.extras.includes(id)).map(([id, title, hint]) => (
              <label key={id} title={hint}>
                <input type="checkbox" checked={recipe.extras.includes(id)}
                  onChange={(e) => change({ extras: e.target.checked
                    ? [...recipe.extras.filter((x) => id !== 'allowFaceEdits' || x !== 'family'), id]
                    : recipe.extras.filter((x) => x !== id) })} />
                {title}
              </label>
            ))}
          </div>
          <small className="muted">{local ? 'On this server · Free · No written instructions' :
            `${restoring || recipe.source.id === 'openai' ? 'Full photo' : 'Small photo'} + instructions sent to ${recipe.source.service === 'openai' ? 'OpenAI' : recipe.source.service === 'claude' ? 'Claude' : 'Copilot'}`}</small>
          </fieldset>
          </details>
        </aside>
      </div>
      <div className="pf-footer" inert={editing}>
        {work ? <>
          <span className="muted tiny">{work.stopping ? 'Stopping after this photo…' : `${work.done} of ${work.total} finished`}</span>
          {processing && work.done + 1 < work.total && <button className="ghost" disabled={work.stopping} onClick={() => { stop.current = true; setWork({ ...work, stopping: true }); }}>Stop after this photo</button>}
        </> : discard ? <>
          <strong role="alert">Discard unsaved previews?</strong>
          <button className="ghost" onClick={() => setDiscard(false)}>Keep reviewing</button>
          <button className="danger" onClick={() => close(true)}>Discard previews</button>
        </> : <>
          <button className="ghost" onClick={() => close()}>Close</button>
          {paid > 0 ? <span className="pf-credit">{paid} cloud {paid === 1 ? 'preview' : 'previews'} · Shared credits</span>
            : ready.length > 0 && <span className="muted tiny">Saves a new version</span>}
          {!saved && current(active) && <button className="primary" onClick={() => void run([active], 'saving')}>Save version</button>}
          {ready.length > (current(active) && !saved ? 1 : 0) && <button className="ghost" onClick={() => void run(ready, 'saving')}>Save all {ready.length}</button>}
          {failed > 0 && (failed > 1 || active.path !== failedRows[0]!.path) && (
            <button className={pending.length === 0 ? 'primary' : 'ghost'} disabled={!failedRows.every(valid)} onClick={() => void run(failedRows, 'processing')}>
              Retry failed {failed}
            </button>
          )}
          {!saved && !current(active) && <button className={pending.length > 1 || (failed > 1 && pending.length === 0) ? 'ghost' : 'primary'} disabled={!valid(active)} onClick={() => void run([active], 'processing')}>
            {active.error ? 'Retry photo' : draft ? 'Update preview' : 'Enhance image'}
          </button>}
          {pending.length > (pending.includes(active) ? 1 : 0) && <button className="primary" disabled={!pending.every(valid)} onClick={() => void run(pending, 'processing')}>
            <I.magic size={17} />Preview {pending.length === rows.length ? 'all' : 'remaining'} {pending.length}
          </button>}
        </>}
      </div>
    </Modal>
  );
}
