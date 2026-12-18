import { useDeferredValue, useEffect, useState, ViewTransition, type CSSProperties } from 'react';
import { api, baseOf, parentOf } from './api';
import { FacePicker, PersonOptions } from './FacePicker';
import { pictureTitle } from './fileTypes';
import { I } from './Icons';
import { useFold, type Fold } from './ImageDetails';
import { useOnLive } from './live';
import { Modal } from './Modals';
import { navigate } from './route';

type Person = { id: string; name: string; photos: number; together?: number; cover: string | null };
type Face = { id: string; path: string; person: string | null; suggested?: string; ignored: boolean };
type Photo = {
  path: string; rev: string; people: string[];
  positions: { person: string; x: number; y: number; radius: number }[];
};
type Selection = { id: string; color: string };
const palette = ['#3695ff', '#ff9635', '#15c49a', '#f15caa', '#a884ff', '#e2be23', '#00bedb', '#ff6258'];
const circlesKey = 'people-circle-faces';

function nextColor(selected: Selection[]) {
  const used = new Set(selected.map((p) => p.color));
  for (let i = 0; ; i++) {
    const color = palette[i] ?? `hsl(${(i * 137.508) % 360} 80% 63%)`;
    if (!used.has(color)) return color;
  }
}
type Results = {
  rev?: string;
  people: Person[]; recent: string[]; faces: Face[]; photos?: Photo[]; total?: number; more: boolean; counts: { unknown: number; ignored: number; photos: number };
  scanning: boolean; remaining: number; failed: number; error: string; unreadable?: boolean; unsupported?: boolean;
};
type Manage = 'rename' | 'forget' | 'merge';
type Change = { action: 'assign' | 'create' | 'reset' | 'ignore' | 'retry' | 'scan' | Manage; face?: string; person?: string; name?: string; path?: string; target?: string; disposition?: 'review' | 'ignore' };
const endpoint = '/api/photos/people';
const crop = (id: string) => `${endpoint}/${id}`;

/** In one photo: known people first, then likely matches, then unknown faces, then ignored ones. Otherwise as given. */
const faceRank = (face: Face) => face.person ? 0 : face.ignored ? 3 : face.suggested ? 1 : 2;
const faceOrder = (faces: Face[], inPhoto: boolean) => inPhoto ? [...faces].sort((a, b) => faceRank(a) - faceRank(b)) : faces;

function FaceCard({ face, people, recent, inline, update }: { face: Face; people: Person[]; recent: string[]; inline: boolean; update: (change: Change) => void }) {
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState('');
  const [name, setName] = useState('');
  const person = people.find((p) => p.id === face.person);
  const suggestion = people.find((p) => p.id === face.suggested);
  const id = face.id;
  return <article className="face-card">
    <img src={crop(id)} alt="" loading="lazy" />
    <div>
      <strong>{person?.name ?? (face.ignored ? 'Ignored' : suggestion ? `Maybe ${suggestion.name}` : 'Unknown')}</strong>
      {!inline && <button className="face-link" title={face.path} onClick={() => navigate({ page: 'files', path: parentOf(face.path), view: face.path })}>
        {pictureTitle(baseOf(face.path))}
      </button>}
      {editing ? <form onSubmit={(e) => {
        e.preventDefault();
        update(choice ? { action: 'assign', face: id, person: choice } : { action: 'create', face: id, name });
      }}>
        {people.length > 0 && <select aria-label="Assign to person" value={choice} onChange={(e) => setChoice(e.target.value)}>
          <option value="">New person</option>
          <PersonOptions people={people} recent={recent} skip={face.person} />
        </select>}
        {!choice && <input aria-label="New person's name" placeholder="Name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} required />}
        <div className="face-actions">
          <button className="primary small" disabled={!choice && !name.trim()}>{choice ? 'Assign' : 'Create'}</button>
          <button className="ghost small" type="button" onClick={() => setEditing(false)}>Cancel</button>
        </div>
      </form> : <div className="face-actions">
        {suggestion && <button className="primary small" onClick={() => update({ action: 'assign', face: id, person: suggestion.id })}>Confirm</button>}
        {!face.ignored && <button className="ghost small" onClick={() => setEditing(true)}>{person ? 'Change' : suggestion ? 'Other' : 'Identify'}</button>}
        {person || face.ignored
          ? <button className="ghost small" onClick={() => update({ action: 'reset', face: id })}>{person ? 'Unlink' : 'Restore'}</button>
          : <button className="ghost small" onClick={() => update({ action: 'ignore', face: id })}>Ignore</button>}
      </div>}
    </div>
  </article>;
}

function PersonDialog({ person, mode, people, busy, error, update, close }: {
  person: Person; mode: Manage; people: Person[]; busy: boolean; error: string; update: (change: Change) => void; close: () => void;
}) {
  const [name, setName] = useState(person.name);
  const [face, setFace] = useState<string>();
  const [target, setTarget] = useState('');
  const [disposition, setDisposition] = useState<'review' | 'ignore'>('review');
  const [offset, setOffset] = useState(0);
  const [covers, setCovers] = useState<Results>();
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    if (mode !== 'rename' || !person.photos) return;
    let live = true;
    setCovers(undefined);
    setLoadError('');
    api<Results>('GET', `${endpoint}?filter=${person.id}&offset=${offset}`).then(
      (result) => { if (live) setCovers(result); },
      (err: Error) => { if (live) setLoadError(err.message); },
    );
    return () => { live = false; };
  }, [mode, person.id, person.photos, offset]);
  const destination = people.find((p) => p.id === target);
  const title = mode === 'rename' ? 'Edit' : mode === 'merge' ? 'Merge' : 'Remove';
  return <Modal title={`${title} ${person.name}`} onClose={close}>
    <form className="person-editor" onSubmit={(e) => {
      e.preventDefault();
      if (busy) return;
      if (mode === 'rename') update({ action: mode, person: person.id, name, face });
      else if (mode === 'merge') update({ action: mode, person: person.id, target });
      else update({ action: mode, person: person.id, disposition });
    }}>
      <fieldset disabled={busy}>
        {mode === 'rename' ? <>
          <label>Name<input autoFocus required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></label>
          {!!person.photos && <>
            <h3>Cover face</h3>
            {!covers && !loadError && <p role="status">Loading faces…</p>}
            {loadError && <p role="alert" className="error">{loadError}</p>}
            <div className="cover-picker">
              {covers?.faces.map((f, i) => <button type="button" key={f.id} title={f.path}
                aria-label={`Cover ${offset + i + 1} · ${f.path}`} aria-pressed={f.id === (face ?? person.cover)} onClick={() => setFace(f.id)}>
                <img alt="" src={crop(f.id)} loading="lazy" />
                {f.id === (face ?? person.cover) && <I.check size={18} />}
              </button>)}
            </div>
            {(offset > 0 || covers?.more) && <div className="face-actions">
              <button type="button" className="ghost small" disabled={!offset} onClick={() => setOffset(offset - 60)}>Previous</button>
              <button type="button" className="ghost small" disabled={!covers?.more} onClick={() => setOffset(offset + 60)}>Next</button>
            </div>}
          </>}
        </> : mode === 'merge' ? <>
          <label>Keep this person<select autoFocus required value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Choose a person</option>
            {people.filter((p) => p.id !== person.id).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
          {destination && <p>Move all of {person.name}’s faces to <strong>{destination.name}</strong> and remove the duplicate profile. This can’t be undone.</p>}
        </> : <>
          <p>Remove this name from your library. <strong>No photos will be deleted.</strong></p>
          <label><input autoFocus type="radio" name="disposition" checked={disposition === 'review'} onChange={() => setDisposition('review')} /> Return faces to Review</label>
          <label><input type="radio" name="disposition" checked={disposition === 'ignore'} onChange={() => setDisposition('ignore')} /> Move faces to Ignored</label>
        </>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="modal-actions">
          <button className="ghost" type="button" onClick={close}>Cancel</button>
          <button className={mode === 'forget' ? 'danger' : 'primary'}
            disabled={mode === 'rename' ? !name.trim() : mode === 'merge' && !destination}>
            {mode === 'rename' ? 'Save changes' : mode === 'merge' ? 'Merge people' : 'Remove person'}
          </button>
        </div>
      </fieldset>
    </form>
  </Modal>;
}

function GalleryPhoto({ photo, names, colors, preview }: {
  photo: Photo; names: string; colors?: Map<string, string>; preview: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [aspect, setAspect] = useState(0);
  const title = pictureTitle(baseOf(photo.path));
  return <article className="people-photo">
    <button className="people-preview" aria-label={`View ${photo.path}`} title={photo.path} onClick={preview}>
      {failed ? <span>Preview unavailable</span> :
        <img loading="lazy" alt="" src={`/api/image?thumb=gallery&path=${encodeURIComponent(photo.path)}&v=${encodeURIComponent(photo.rev)}`}
          onLoad={({ currentTarget }) => setAspect(currentTarget.naturalWidth / currentTarget.naturalHeight)} onError={() => setFailed(true)} />}
      {!failed && aspect > 0 && colors && <svg className="face-circles" viewBox={`0 0 ${aspect} 1`} aria-hidden="true">
        {photo.positions.map(({ person, x, y, radius }, i) => <circle key={i}
          cx={x * aspect} cy={y} r={radius * aspect} stroke={colors.get(person)} vectorEffect="non-scaling-stroke" />)}
      </svg>}
    </button>
    <div className="people-caption">
      <div><strong title={photo.path}>{title}</strong><span className="muted" title={names}>{names}</span></div>
      <button className="icon-btn" title="Open containing folder" aria-label={`Open folder for ${photo.path}`}
        onClick={() => navigate({ page: 'files', path: parentOf(photo.path) })}><I.folder size={18} /></button>
    </div>
    <PhotoPeople path={photo.path} />
  </article>;
}

type PeopleProps = { path: string; onPreview?: never } | { path?: never; onPreview: (paths: string[], index: number) => void };

export function People({ path, onPreview }: PeopleProps) {
  const [view, setView] = useState(path ? 'unknown' : 'photos');
  const [selected, setSelected] = useState<Selection[]>([]);
  const filter = view === 'photos' && !selected.length ? 'overview' : view;
  const [circles, setCircles] = useState(() => !path && localStorage.getItem(circlesKey) !== '0');
  const [loading, setLoading] = useState(false);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<Results>();
  const [busy, setBusy] = useState(false);
  const [requested, setRequested] = useState(false);
  const [marking, setMarking] = useState<string>();
  const [marked, setMarked] = useState('');
  const [error, setError] = useState('');
  const [manage, setManage] = useState<{ id: string; mode: Manage }>();
  useOnLive(() => setRevision((n) => n + 1));
  const select = (next: string, selection: Selection[] = []) => {
    if (next === view && !offset && !selection.length && !selected.length) return;
    setLoading(true);
    setView(next);
    setSelected(selection);
    setOffset(0);
    setManage(undefined);
    setError('');
  };
  useEffect(() => {
    let live = true;
    let timer: number;
    const load = async () => {
      try {
        const params = new URLSearchParams({ filter, offset: String(offset), ...(path && { path }), ...(selected.length && { people: selected.map((p) => p.id).join() }) });
        const result = await api<Results>('GET', `${endpoint}?${params}`);
        if (!live) return;
        const remaining = selected.filter(({ id }) => result.people.some((p) => p.id === id));
        if (remaining.length !== selected.length) { setSelected(remaining); setOffset(0); return; }
        if (!(result.photos ?? result.faces).length && offset) { setOffset(Math.max(0, offset - 60)); return; }
        setData(result);
        setLoading(false);
        if (result.scanning) timer = window.setTimeout(load, 1800);
      } catch (err) {
        if (live) setError((err as Error).message);
      }
    };
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [filter, selected, offset, path, revision]);
  const update = async (change: Change) => {
    setBusy(true);
    setError('');
    setMarked('');
    try {
      await api('POST', endpoint, change);
      if (change.action === 'scan') {
        setRequested(true);
        setData((before) => before && { ...before, scanning: true });
      }
      setManage(undefined);
      if (change.action === 'forget') select(change.disposition === 'ignore' ? 'ignored' : 'unknown');
      if (change.action === 'merge' && change.target) {
        const color = selected.find((p) => p.id === change.target)?.color ?? nextColor([]);
        select('photos', [{ id: change.target, color }]);
      }
      setRevision((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const chosen = data?.people.find((p) => p.id === manage?.id);
  const colors = new Map(selected.map((p) => [p.id, p.color]));
  const names = new Map(data?.people.map((p) => [p.id, p.name]));
  const people = useDeferredValue(view === 'photos' ? data?.people : undefined);
  const cards = people?.filter((p) => colors.has(p.id) || p.together !== 0) ?? [];
  const photos = data?.photos ?? [];
  return <section className="known">
    {!path && <div className="known-heading">
      <div><h2>Known people</h2><p className="muted">Private to your login. Only you confirm names.</p></div>
      {data && <button className="ghost small" disabled={busy || data.scanning} onClick={() => update({ action: 'scan' })}>Rescan library</button>}
    </div>}
    {error && !chosen && <p className="error" role="alert">{error}{(!data || loading) && <button className="ghost small" onClick={() => {
      setError('');
      setRevision((n) => n + 1);
    }}>Retry</button>}</p>}
    {!data && !error && <p role="status">Loading people…</p>}
    {data && <fieldset disabled={busy}>
      {path && !data.unsupported && <div className="face-actions scan-actions">
        <button className="primary small" disabled={!data.rev} onClick={() => { setMarked(''); setMarking(data.rev); }}>
          <I.plus size={16} /> Add person
        </button>
        <button className="ghost small" disabled={data.scanning} onClick={() => update({ action: 'scan', path })}>Scan for people</button>
      </div>}
      {marked && <p className="muted" role="status">{marked}</p>}
      {requested && !data.scanning && !data.error && !(path ? data.unreadable : data.failed) && <p className="muted" role="status">Scan complete</p>}
      {data.scanning && <p role="status" className="muted">Scanning photos locally… {data.remaining > 0 && `${data.remaining} left`}</p>}
      {(data.error || (path ? data.unreadable : data.failed > 0)) && <p className="error">
        {data.error || (path ? 'Could not scan this image.' : `${data.failed} images couldn’t be scanned.`)}{' '}
        <button className="ghost small" disabled={data.scanning} onClick={() => update(path ? { action: 'scan', path } : { action: 'retry' })}>Retry scan</button>
      </p>}
      {!path && <>
        <div className="people-tabs" role="group" aria-label="People views">
          <button aria-pressed={filter === 'unknown'} onClick={() => select(filter === 'unknown' ? 'photos' : 'unknown')}>Review · {data.counts.unknown}</button>
          <button aria-pressed={filter === 'ignored'} onClick={() => select(filter === 'ignored' ? 'photos' : 'ignored')}>Ignored · {data.counts.ignored}</button>
          {filter !== 'overview' && <button className="ghost small" aria-label="Clear selection" onClick={() => select('photos')}>
            <span>Clear<span className="lbl"> selection</span></span>
          </button>}
        </div>
        {!!cards.length && <>
          <div className="people-filter">
            <span className="muted">{selected.length
              ? 'Showing your selection and everyone who appears with them.'
              : 'Select a person to see their photos and who appears with them.'}</span>
            <label><input type="checkbox" role="switch" checked={circles} onChange={(e) => {
              setCircles(e.target.checked);
              localStorage.setItem(circlesKey, e.target.checked ? '1' : '0');
            }} /> Circle selected faces</label>
          </div>
          <div className="people-cards">
            {cards.map((p) => {
              const active = colors.has(p.id);
              const count = selected.length ? p.together ?? p.photos : p.photos;
              const style: CSSProperties & { '--person-color'?: string } = { '--person-color': circles ? colors.get(p.id) : undefined };
              return <ViewTransition key={p.id} enter="person-in" exit="person-out" update="person-move">
                <article className="person-card" style={style}>
                  <button className="person-select" aria-pressed={active} onClick={() =>
                    select('photos', active ? selected.filter(({ id }) => id !== p.id) : [...selected, { id: p.id, color: nextColor(selected) }])}>
                    {p.cover ? <img loading="lazy" src={crop(p.cover)} alt="" /> : <I.users size={32} />}
                    <span><strong>{p.name}</strong><small>{count} {count === 1 ? 'photo' : 'photos'}</small></span>
                    {active && <I.check size={18} />}
                  </button>
                  <div className="person-controls">
                    <button aria-label={`Edit ${p.name}`} onClick={() => { setError(''); setManage({ id: p.id, mode: 'rename' }); }}>Edit</button>
                    {data.people.length > 1 && <button aria-label={`Merge ${p.name}`} onClick={() => { setError(''); setManage({ id: p.id, mode: 'merge' }); }}>Merge</button>}
                    <button aria-label={`Remove ${p.name}`} onClick={() => { setError(''); setManage({ id: p.id, mode: 'forget' }); }}>Remove</button>
                  </div>
                </article>
              </ViewTransition>;
            })}
          </div>
        </>}
        {filter === 'overview' && !data.people.length && !data.scanning && <p className="muted">Confirm a face in Review to start your gallery.</p>}
        {filter === 'ignored' && data.counts.ignored > 25 && <p className="muted">Showing the 25 most recently ignored faces.</p>}
      </>}
      {filter === 'overview' ? null : loading ? !error && <p role="status">Loading…</p> : filter === 'photos' && onPreview ? <>
        <div className="gallery-heading">
          <h3>{selected.map(({ id, color }, i) => <span key={id}>
            {i > 0 && ' + '}{circles && <i className="person-dot" style={{ backgroundColor: color }} />}{names.get(id)}
          </span>)} · {data.total}</h3>
        </div>
        <div className="people-gallery">
          {photos.map((photo, index) => <GalleryPhoto key={`${photo.path}:${photo.rev}`} photo={photo} colors={circles && colors.size ? colors : undefined}
            names={photo.people.map((id) => names.get(id)).join(', ')} preview={() => onPreview(photos.map((p) => p.path), index)} />)}
        </div>
        {!photos.length && !data.scanning && <p className="muted">{selected.length > 1 ? 'No photos with everyone selected.' : 'No linked photos yet.'}</p>}
      </> : <div className="face-grid">
        {faceOrder(data.faces, !!path).map((face) => <FaceCard key={`${face.id}:${face.person}:${face.ignored}`} face={face} people={data.people} recent={data.recent} inline={!!path} update={update} />)}
      </div>}
      {!loading && view !== 'photos' && !data.faces.length && !data.scanning && !data.unreadable && <p className="muted">{path ? data.unsupported ? 'Face scanning isn’t available for this format.' : 'No faces detected.'
        : filter === 'ignored' ? 'No ignored faces.' : 'No faces waiting for review.'}</p>}
      {!loading && (offset > 0 || data.more) && <div className="face-actions people-pages">
        <button className="ghost" disabled={!offset} onClick={() => { setLoading(true); setOffset(offset - 60); }}>Previous</button>
        <span>{offset + 1}–{offset + (data.photos ?? data.faces).length}</span>
        <button className="ghost" disabled={!data.more} onClick={() => { setLoading(true); setOffset(offset + 60); }}>Next</button>
      </div>}
    </fieldset>}
    {path && data && marking && <FacePicker path={path} rev={marking} people={data.people} recent={data.recent} close={() => setMarking(undefined)}
      saved={(message, more) => {
        if (!more) setMarking(undefined);
        setMarked(message);
        setRevision((n) => n + 1);
      }} />}
    {data && manage && chosen && <PersonDialog person={chosen} people={data.people} mode={manage.mode} busy={busy}
      update={update} error={error} close={() => { if (!busy) { setManage(undefined); setError(''); } }} />}
  </section>;
}

export function PhotoPeople({ path, group, ...fold }: { path: string; group?: string } & Fold) {
  const { shown: open, toggle } = useFold(fold);
  return <details className="image-info" name={group} open={fold.open} onToggle={(e) => toggle(e.currentTarget.open)}>
    <summary>People in this photo</summary>
    {open && <People key={path} path={path} />}
  </details>;
}
