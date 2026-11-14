import { useEffect, useState } from 'react';
import { ApiError, api, baseOf, formatSize, type SearchHit } from './api';
import { downloadFile, openPublic } from './actions';
import { FileTile, I } from './Icons';
import { QuickLook } from './Peek';

type Mode = 'smart' | 'exact';
const TYPES = [
  { id: 'all', label: 'Everything' },
  { id: 'text', label: 'Documents' },
  { id: 'image', label: 'Pictures' },
  { id: 'video', label: 'Videos' },
  { id: 'pdf', label: 'PDFs' },
  { id: 'folder', label: 'Folders' },
];

const VIA: Record<SearchHit['via'], string> = { name: 'Name match', words: 'Found inside', meaning: 'Similar meaning' };

export function SearchView({
  query,
  scopePath,
  onGoto,
  onExpired,
  onError,
}: {
  query: string;
  scopePath: string;
  onGoto: (dir: string) => void;
  onExpired: () => void;
  onError: (msg: string) => void;
}) {
  const [mode, setMode] = useState<Mode>('smart');
  const [type, setType] = useState('all');
  const [here, setHere] = useState(false);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [meaningUsed, setMeaningUsed] = useState(false);
  const [look, setLook] = useState<number | null>(null);
  const [status, setStatus] = useState<{ files: number; textFiles: number } | null>(null);

  useEffect(() => {
    let live = true;
    setHits(null);
    const t = window.setTimeout(async () => {
      try {
        const q = new URLSearchParams({ q: query, mode, type });
        if (here && scopePath) q.set('path', scopePath);
        const res = await api<{ hits: SearchHit[]; meaningUsed: boolean }>('GET', `/api/search?${q}`);
        if (live) {
          setHits(res.hits);
          setMeaningUsed(res.meaningUsed);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return onExpired();
        if (live) {
          setHits([]);
          onError((err as Error).message);
        }
      }
    }, 220);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [query, mode, type, here, scopePath, onExpired, onError]);

  useEffect(() => {
    api<{ files: number; textFiles: number }>('GET', '/api/search/status').then(setStatus, () => {});
  }, [hits]);

  const files = (hits ?? []).filter((h) => h.type === 'file');
  const inFolder = here && !!scopePath;
  const lookItems = files.map((h) => ({ path: h.path, name: h.name, isDir: false }));

  return (
    <>
      <div className="search-head">
        <h1 className="page-title">Results for “{query}”</h1>
        <div className="seg" role="group" aria-label="How to search">
          <button className={mode === 'smart' ? 'on' : ''} onClick={() => setMode('smart')} title="Also finds words with a similar meaning">
            Smart
          </button>
          <button className={mode === 'exact' ? 'on' : ''} onClick={() => setMode('exact')} title="Only the words you typed (and small typos)">
            Exact words
          </button>
        </div>
      </div>
      <div className="filters">
        <span className="filter-label">Show</span>
        {TYPES.map((t) => (
          <button key={t.id} className={`chip-btn${type === t.id ? ' on' : ''}`} onClick={() => setType(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="filters">
        <span className="filter-label">Where</span>
        <div className="seg" role="group" aria-label="Where to search">
          <button className={!inFolder ? 'on' : ''} onClick={() => setHere(false)}>
            Everywhere
          </button>
          <button
            className={inFolder ? 'on' : ''}
            disabled={!scopePath}
            onClick={() => setHere(true)}
            title={scopePath ? scopePath : 'Open a folder first, then search, to look only inside it'}
          >
            {scopePath ? `Only in “${baseOf(scopePath)}”` : 'Only in this folder'}
          </button>
        </div>
        {!scopePath && <span className="muted tiny">Open a folder, then search, to look only inside it.</span>}
      </div>

      <div className="panel list">
        {hits === null && <div className="empty muted">Searching…</div>}
        {hits?.length === 0 && (
          <div className="empty">
            <I.search size={32} />
            <strong>Nothing found</strong>
            <span className="muted">
              {mode === 'exact' ? 'Try Smart mode to include similar words.' : 'Try fewer or different words. Only file names and text inside text files are searched.'}
            </span>
          </div>
        )}
        {hits?.map((h) => {
          const isDir = h.type === 'dir';
          const idx = isDir ? -1 : files.indexOf(h);
          return (
            <div className="hit" key={h.path}>
              <FileTile name={h.name} isDir={isDir} size={44} />
              <div className="hit-main">
                <button className="hit-name" onClick={() => (isDir ? onGoto(h.path) : setLook(idx))}>
                  {h.name}
                </button>
                <div className="muted tiny hit-path">
                  {h.dir ? h.dir.split('/').join(' / ') : 'Home'}
                  {!isDir && ` · ${formatSize(h.size)}`}
                </div>
                {h.snippet && (
                  <div className="snippet">
                    {h.snippet.map((s, i) => (s.m ? <mark key={i}>{s.t}</mark> : <span key={i}>{s.t}</span>))}
                  </div>
                )}
              </div>
              <span className={`via via-${h.via}`}>{VIA[h.via]}</span>
              <span className="row-actions">
                {!isDir && (
                  <button className="act" aria-label={`Download ${h.name}`} title="Download" onClick={() => downloadFile(h.path)}>
                    <I.download />
                  </button>
                )}
                <button className="act" aria-label={`Show ${h.name} in its folder`} title="Show in folder" onClick={() => onGoto(isDir ? h.path : h.dir)}>
                  <I.folder />
                </button>
              </span>
            </div>
          );
        })}
      </div>
      <div className="tiny muted foot">
        {mode === 'smart' && meaningUsed ? 'Smart search runs on this server only; nothing is sent anywhere. ' : ''}
        {status ? `${status.files} files indexed, ${status.textFiles} readable as text.` : ''}
      </div>

      {look !== null && (
        <QuickLook
          items={lookItems}
          index={look}
          onIndex={setLook}
          onClose={() => setLook(null)}
          onOpenTab={(it) => void openPublic(it.path).catch((e: Error) => onError(e.message))}
          onDownload={(it) => downloadFile(it.path)}
        />
      )}
    </>
  );
}
