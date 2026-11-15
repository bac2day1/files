import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, api, baseOf, formatAgo, formatSize, formatWhen } from './api';
import { changeCounts, collapse, sideBySide, type Piece } from './diff';
import { I } from './Icons';
import { useOnLive } from './live';
import { Modal } from './Modals';
import { ConfirmModal } from './Dialogs';

interface Version {
  id: string;
  savedAt: number;
  replacedAt: number;
  size: number;
  reason?: 'edit' | 'upload' | 'restore';
}

interface History {
  versions: Version[];
  current: { size: number; mtime: number };
  textual: boolean;
}

const CURRENT = 'current';

const REASONS: Record<string, string> = {
  edit: 'Edited',
  upload: 'Replaced by an upload',
  restore: 'Replaced by a restore',
};

function Pieces({ pieces, text }: { pieces?: Piece[]; text: string }) {
  if (!pieces) return <>{text || ' '}</>;
  return (
    <>
      {pieces.map((p, i) => (p.hot ? <mark key={i}>{p.text}</mark> : <Fragment key={i}>{p.text}</Fragment>))}
    </>
  );
}

function DiffView({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => sideBySide(before, after), [before, after]);
  const items = useMemo(() => collapse(rows), [rows]);
  const counts = useMemo(() => changeCounts(rows), [rows]);
  if (counts.added === 0 && counts.removed === 0) return <p className="muted">This copy is identical to the current file.</p>;
  return (
    <>
      <p className="diff-sum">
        <span className="plus">+{counts.added} added</span> <span className="minus">−{counts.removed} removed</span> <span className="muted">going from this copy to the current file</span>
      </p>
      <div className="diff" role="table" aria-label="Differences">
        <div className="diff-row diff-head" role="row">
          <span className="diff-n" />
          <span className="diff-cell" role="columnheader">
            This copy
          </span>
          <span className="diff-n" />
          <span className="diff-cell" role="columnheader">
            Current file
          </span>
        </div>
        {items.map((it, i) => {
          if (it.kind === 'skip') {
            return (
              <div className="diff-row diff-skip" role="row" key={i}>
                <span className="diff-gap">⋯ {it.count} unchanged {it.count === 1 ? 'line' : 'lines'}</span>
              </div>
            );
          }
          const left = it.kind === 'add' ? null : it.left;
          const right = it.kind === 'del' ? null : it.right;
          return (
            <div className={`diff-row ${it.kind}`} role="row" key={i}>
              <span className="diff-n">{left?.n ?? ''}</span>
              <span className={`diff-cell l${left ? '' : ' empty'}`}>{left && <Pieces pieces={left.pieces} text={left.text} />}</span>
              <span className="diff-n">{right?.n ?? ''}</span>
              <span className={`diff-cell r${right ? '' : ' empty'}`}>{right && <Pieces pieces={right.pieces} text={right.text} />}</span>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function HistoryModal({ path, onClose, onChanged }: { path: string; onClose: () => void; onChanged: () => void }) {
  const [data, setData] = useState<History | null>(null);
  const [picked, setPicked] = useState(CURRENT);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [before, setBefore] = useState<string | null>(null);
  const [after, setAfter] = useState<string | null>(null);
  const [diffNote, setDiffNote] = useState('');
  const [askDelete, setAskDelete] = useState<Version | null>(null);
  const q = encodeURIComponent(path);

  const load = useCallback(async () => {
    try {
      const d = await api<History>('GET', `/api/versions?path=${q}`);
      setData(d);
      setPicked((p) => (p === CURRENT || d.versions.some((v) => v.id === p) ? p : CURRENT));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [q]);

  useEffect(() => {
    void load();
  }, [load]);
  useOnLive(load);

  const textual = data?.textual === true;

  useEffect(() => {
    setBefore(null);
    setAfter(null);
    setDiffNote('');
    if (!textual || picked === CURRENT) return;
    let live = true;
    (async () => {
      try {
        const [old, now] = await Promise.all([api<{ text: string }>('GET', `/api/versions/text?path=${q}&id=${picked}`), api<{ text: string }>('GET', `/api/text?path=${q}`)]);
        if (live) {
          setBefore(old.text);
          setAfter(now.text);
        }
      } catch (err) {
        if (live) setDiffNote(err instanceof ApiError && (err.status === 413 || err.status === 415) ? 'This file is too large to compare here.' : (err as Error).message);
      }
    })();
    return () => {
      live = false;
    };
  }, [picked, textual, q, data?.current.mtime]);

  const versions = data?.versions ?? [];
  const chosen = versions.find((v) => v.id === picked);
  const oldestId = versions.at(-1)?.id;

  const restore = async (v: Version) => {
    setBusy(true);
    try {
      await api('POST', '/api/versions/restore', { path, id: v.id });
      onChanged();
      setPicked(CURRENT);
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (v: Version) => {
    setAskDelete(null);
    try {
      await api('DELETE', `/api/versions?path=${q}&id=${v.id}`);
      await load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const label = (v: Version) => (v.id === oldestId && textual ? 'Original' : v.reason ? REASONS[v.reason] ?? 'Earlier copy' : 'Earlier copy');
  // Oldest copy is v1 and the current file is the newest number, matching the chip in the file list.
  const numberOf = (v: Version) => versions.length - versions.indexOf(v);

  return (
    <Modal title={`History · ${baseOf(path)}`} onClose={onClose} wide="xl">
      {error && <div className="error">{error}</div>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && (
        <div className="hist">
          <div className="hist-list" role="listbox" aria-label="Versions">
            <button className={`hist-item${picked === CURRENT ? ' on' : ''}`} role="option" aria-selected={picked === CURRENT} onClick={() => setPicked(CURRENT)}>
              <span className="hist-no">v{versions.length + 1}</span>
              <span className="hist-text">
                <strong>Current</strong>
                <small className="muted">
                  {formatSize(data.current.size)} · {formatAgo(data.current.mtime)}
                </small>
              </span>
            </button>
            {versions.map((v) => (
              <button key={v.id} className={`hist-item${picked === v.id ? ' on' : ''}`} role="option" aria-selected={picked === v.id} onClick={() => setPicked(v.id)}>
                <span className="hist-no">v{numberOf(v)}</span>
                <span className="hist-text">
                  <strong>{label(v)}</strong>
                  <small className="muted">
                    {formatSize(v.size)} · {formatWhen(v.savedAt)}
                  </small>
                </span>
              </button>
            ))}
            {versions.length === 0 && <p className="muted tiny pad">No earlier copies yet. Every edit you save, and every file you replace by uploading, is kept here.</p>}
          </div>
          <div className="hist-main">
            {picked === CURRENT && (
              <p className="muted">
                {versions.length === 0
                  ? 'This is the only copy so far.'
                  : textual
                    ? 'Pick an earlier copy on the left to see exactly what changed, side by side. The oldest one is the file as first saved.'
                    : 'Pick an earlier copy on the left to download or bring it back.'}
              </p>
            )}
            {chosen && (
              <>
                <div className="hist-actions">
                  <span>
                    <strong>v{numberOf(chosen)} · {label(chosen)}</strong>
                    <small className="muted"> · this copy stopped being current {formatAgo(chosen.replacedAt)}</small>
                  </span>
                  <span className="row-actions">
                    <a className="btn ghost small" href={`/api/versions/download?path=${q}&id=${chosen.id}`}>
                      Download
                    </a>
                    <button className="primary small" disabled={busy} onClick={() => void restore(chosen)} title="Make this copy the current file. The current one is kept in history.">
                      Restore this copy
                    </button>
                    <button className="icon-btn" aria-label="Delete this copy" title="Delete this copy" onClick={() => setAskDelete(chosen)}>
                      <I.trash size={18} />
                    </button>
                  </span>
                </div>
                {textual && before !== null && after !== null && <DiffView before={before} after={after} />}
                {textual && before === null && !diffNote && <p className="muted">Comparing…</p>}
                {diffNote && <p className="muted">{diffNote}</p>}
                {!textual && <p className="muted">Pictures, videos and other files can’t be compared line by line, but you can download this copy or bring it back.</p>}
              </>
            )}
            <p className="tiny muted">Text files keep their original plus the last 50 saves. Other files keep the last 10 copies.</p>
          </div>
        </div>
      )}
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Close
        </button>
      </div>
      {askDelete && (
        <ConfirmModal
          title="Delete this copy?"
          confirm="Delete copy"
          danger
          onConfirm={() => void remove(askDelete)}
          onClose={() => setAskDelete(null)}
        >
          It will be gone for good. The current file isn’t affected.
        </ConfirmModal>
      )}
    </Modal>
  );
}
