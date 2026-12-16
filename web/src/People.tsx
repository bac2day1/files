import { useEffect, useState } from 'react';
import { api, baseOf, parentOf } from './api';
import { pictureTitle } from './fileTypes';
import { useOnLive } from './live';
import { navigate } from './route';

type Person = { id: string; name: string; photos: number; cover: string | null };
type Face = { id: string; path: string; person: string | null; suggested?: string; ignored: boolean };
type Results = {
  people: Person[]; faces: Face[]; more: boolean; counts: { unknown: number; ignored: number };
  scanning: boolean; remaining: number; failed: number; error: string; unreadable?: boolean; unsupported?: boolean;
};
type Change = { action: 'assign' | 'create' | 'reset' | 'ignore' | 'rename' | 'forget' | 'retry' | 'scan'; face?: string; person?: string; name?: string; path?: string };
const endpoint = '/api/photos/people';
const crop = (id: string) => `${endpoint}/${id}`;

function FaceCard({ face, people, inline, update }: { face: Face; people: Person[]; inline: boolean; update: (change: Change) => void }) {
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
          {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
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

export function People({ path }: { path?: string }) {
  const [filter, setFilter] = useState('unknown');
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<Results>();
  const [busy, setBusy] = useState(false);
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState('');
  const [manage, setManage] = useState<'rename' | 'forget'>();
  const [name, setName] = useState('');
  useOnLive(() => setRevision((n) => n + 1));
  const select = (next: string) => {
    if (next === filter && !offset) return;
    setFilter(next);
    setOffset(0);
    setManage(undefined);
    setError('');
    setData(undefined);
  };
  useEffect(() => {
    let live = true;
    let timer: number;
    const load = async () => {
      try {
        const params = new URLSearchParams({ filter, offset: String(offset), ...(path && { path }) });
        const result = await api<Results>('GET', `${endpoint}?${params}`);
        if (!live) return;
        if (!result.faces.length && offset) { setOffset(Math.max(0, offset - 60)); return; }
        setData(result);
        if (result.scanning) timer = window.setTimeout(load, 1800);
      } catch (err) {
        if (live) setError((err as Error).message);
      }
    };
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [filter, offset, path, revision]);
  const update = async (change: Change) => {
    setBusy(true);
    setError('');
    try {
      await api('POST', endpoint, change);
      if (change.action === 'scan') {
        setRequested(true);
        setData((before) => before && { ...before, scanning: true });
      }
      setManage(undefined);
      if (change.action === 'forget') select('unknown');
      setRevision((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const chosen = data?.people.find((p) => p.id === filter);
  return <section className="known">
    {!path && <><h1 className="page-title">Known people</h1>
      <p className="muted">Private to your login. Faces are matched on this server. Only you confirm names.</p></>}
    {error && <p className="error" role="alert">{error}</p>}
    {!data && !error && <p role="status">Loading people…</p>}
    {data && <fieldset disabled={busy}>
      {!data.unsupported && <div className="face-actions scan-actions">
        <button className="ghost small" disabled={data.scanning} onClick={() => update({ action: 'scan', path })}>
          {path ? 'Scan for people' : 'Rescan library'}
        </button>
        {requested && !data.scanning && !data.error && !(path ? data.unreadable : data.failed) && <small role="status">Scan complete</small>}
      </div>}
      {data.scanning && <p role="status" className="muted">Scanning photos locally… {data.remaining > 0 && `${data.remaining} left`}</p>}
      {(data.error || (path ? data.unreadable : data.failed > 0)) && <p className="error">
        {data.error || (path ? 'Could not scan this image.' : `${data.failed} images couldn’t be scanned.`)}{' '}
        <button className="ghost small" disabled={data.scanning} onClick={() => update(path ? { action: 'scan', path } : { action: 'retry' })}>Retry scan</button>
      </p>}
      {!path && <>
        <div className="people-tabs">
          <button aria-pressed={filter === 'unknown'} onClick={() => select('unknown')}>Review · {data.counts.unknown}</button>
          {data.people.map((p) => <button key={p.id} aria-pressed={filter === p.id} onClick={() => select(p.id)}>
            {p.cover && <img loading="lazy" src={crop(p.cover)} alt="" />} {p.name} · {p.photos}
          </button>)}
          <button aria-pressed={filter === 'ignored'} onClick={() => select('ignored')}>Ignored · {data.counts.ignored}</button>
        </div>
        {chosen && <div className="face-actions person-control">
          <strong>{chosen.name}</strong>
          {!manage ? <>
            <button className="ghost small" onClick={() => { setName(chosen.name); setManage('rename'); }}>Rename</button>
            <button className="ghost small" onClick={() => setManage('forget')}>Forget</button>
          </> : <>
            {manage === 'rename' ? <input aria-label="Person name" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
              : <span>Remove the name and return these faces to review? Photos stay intact.</span>}
            <button className={manage === 'forget' ? 'danger small' : 'primary small'} disabled={manage === 'rename' && !name.trim()}
              onClick={() => update({ action: manage, person: chosen.id, name })}>{manage === 'forget' ? 'Forget person' : 'Save name'}</button>
            <button className="ghost small" onClick={() => setManage(undefined)}>Cancel</button>
          </>}
        </div>}
      </>}
      <div className="face-grid">
        {data.faces.map((face) => <FaceCard key={`${face.id}:${face.person}:${face.ignored}`} face={face} people={data.people} inline={!!path} update={update} />)}
      </div>
      {!data.faces.length && !data.scanning && !data.unreadable && <p className="muted">{path ? data.unsupported ? 'Face scanning isn’t available for this format.' : 'No faces detected.'
        : chosen ? 'No linked photos yet.' : filter === 'ignored' ? 'No ignored faces.' : 'No faces waiting for review.'}</p>}
      {(offset > 0 || data.more) && <div className="face-actions">
        <button className="ghost" disabled={!offset} onClick={() => setOffset(offset - 60)}>Previous</button>
        <span>{offset + 1}–{offset + data.faces.length}</span>
        <button className="ghost" disabled={!data.more} onClick={() => setOffset(offset + 60)}>Next</button>
      </div>}
    </fieldset>}
  </section>;
}

export function PhotoPeople({ path, group }: { path: string; group?: string }) {
  const [open, setOpen] = useState(false);
  return <details className="image-info" name={group} onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>People in this photo</summary>
    {open && <People key={path} path={path} />}
  </details>;
}
