import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, baseOf } from './api';
import { isVideoName, parseTime } from './fileTypes';
import { I } from './Icons';

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean | 'xl' }) {
  const box = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
      if (e.key === 'Tab' && box.current) {
        const f = [...box.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select, textarea, a[href]')];
        if (f.length === 0) return;
        const first = f[0]!;
        const last = f[f.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, []);
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} className={`modal${wide ? ' wide' : ''}${wide === 'xl' ? ' xl' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function CopyField({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy">
      <input readOnly value={value} onFocus={(e) => e.target.select()} aria-label="Link" />
      <button
        className="primary copy-btn"
        onClick={async () => {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        <span className={copied ? 'ghosted' : ''}>Copy</span>
        <span className={copied ? '' : 'ghosted'} aria-live="polite">
          Copied ✓
        </span>
      </button>
    </div>
  );
}

/** A scannable code for any of our links, with downloads for print or slides. */
export function QrPanel({ url, name }: { url: string; name: string }) {
  const [codes, setCodes] = useState<{ svg: string; png: string } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setCodes(null);
    api<{ svg: string; png: string }>('POST', '/api/qr', { text: url }).then(
      (c) => live && setCodes(c),
      (err: Error) => live && setError(err.message),
    );
    return () => {
      live = false;
    };
  }, [url]);
  if (error) return <div className="error">{error}</div>;
  if (!codes) return <div className="muted">Making the code…</div>;
  const svgHref = `data:image/svg+xml;utf8,${encodeURIComponent(codes.svg)}`;
  const base = baseOf(name).replace(/[^\w.-]+/g, '-') || 'link';
  return (
    <div className="qrpanel">
      <img className="qrimg" alt={`QR code for ${name}`} src={svgHref} />
      <div className="qr-actions">
        <a className="btn ghost small" download={`${base}-qr.png`} href={codes.png}>
          <I.download size={16} /> PNG
        </a>
        <a className="btn ghost small" download={`${base}-qr.svg`} href={svgHref}>
          <I.download size={16} /> SVG
        </a>
      </div>
    </div>
  );
}

/** What every link dialog shows once a link exists: the address and its QR code together, in one place. */
export function ShareResult({ url, name, intro, onClose, closeLabel = 'Done' }: { url: string; name: string; intro?: ReactNode; onClose: () => void; closeLabel?: string }) {
  return (
    <>
      {intro && <p className="muted">{intro}</p>}
      <CopyField value={url} />
      <QrPanel url={url} name={name} />
      <p className="tiny muted" style={{ marginTop: 10 }}>
        Anyone who scans the code gets the same access as the link itself, so treat printed codes like the link.
      </p>
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          {closeLabel}
        </button>
      </div>
    </>
  );
}

/** Opens an existing link, with its QR code alongside. */
export function LinkModal({ url, name, intro, onClose }: { url: string; name: string; intro?: ReactNode; onClose: () => void }) {
  return (
    <Modal title={name} onClose={onClose}>
      <ShareResult url={url} name={name} intro={intro} onClose={onClose} closeLabel="Close" />
    </Modal>
  );
}

const SHARE_OPTIONS = [
  { label: 'Never expires', value: null },
  { label: '1 hour', value: 3600 },
  { label: '1 day', value: 86400 },
  { label: '7 days', value: 7 * 86400 },
  { label: '30 days', value: 30 * 86400 },
];

const PASS_OPTIONS = [
  { label: '15 minutes', value: 900 },
  { label: '1 hour', value: 3600 },
  { label: '1 day', value: 86400 },
  { label: '7 days', value: 7 * 86400 },
];

export function ShareModal({ path, isFolder, onClose }: { path: string; isFolder: boolean; onClose: () => void }) {
  const [expiry, setExpiry] = useState<number | null>(null);
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [viaFolder, setViaFolder] = useState(false);
  const [start, setStart] = useState('');
  const video = !isFolder && isVideoName(path);
  const startSecs = parseTime(start);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await api<{ url: string }>('POST', '/api/shares', { path, expiresInSeconds: expiry, label, viaFolder: !isFolder && viaFolder });
      setUrl(video && startSecs ? `${res.url}#t=${startSecs}` : res.url);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Share “${baseOf(path)}”`} onClose={onClose}>
      {url ? (
        <ShareResult
          url={url}
          name={baseOf(path)}
          intro={`Anyone with this link can ${isFolder ? 'browse and download this folder' : 'view this file'}. You can turn it off any time in Settings → Shared links.`}
          onClose={onClose}
        />
      ) : (
        <>
          <label className="field">
            <span>Link lasts</span>
            <select value={expiry ?? ''} onChange={(e) => setExpiry(e.target.value === '' ? null : Number(e.target.value))}>
              {SHARE_OPTIONS.map((o) => (
                <option key={o.label} value={o.value ?? ''}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Note to yourself (optional)</span>
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Sent to Sam" />
          </label>
          {video && (
            <label className="field">
              <span>Start the video at (optional)</span>
              <input value={start} onChange={(e) => setStart(e.target.value)} placeholder="e.g. 1:30" inputMode="text" />
              {start && startSecs === null && <small className="error">Try a time like 1:30 or 90</small>}
            </label>
          )}
          {error && <div className="error">{error}</div>}
          {!isFolder && path.includes('/') && (
            <div className="choice">
              <label>
                <input type="radio" checked={!viaFolder} onChange={() => setViaFolder(false)} />
                <span>
                  <strong>Just this file</strong>
                  <small>Its own private link. Nothing else in the folder can be opened.</small>
                </span>
              </label>
              <label>
                <input type="radio" checked={viaFolder} onChange={() => setViaFolder(true)} />
                <span>
                  <strong>Use the folder’s link</strong>
                  <small>Every file in this folder shares one address, so pages can link to each other. Anyone with the link can open the whole folder.</small>
                </span>
              </label>
            </div>
          )}
          <div className="modal-actions">
            <button className="ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy || (!!start && startSecs === null)} onClick={create}>
              Create link
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

/** Shares several picked items at once. A whole folder becomes the folder link; anything less becomes an informal folder of just the picks. */
export function ShareSelectionModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const [expiry, setExpiry] = useState<number | null>(null);
  const [label, setLabel] = useState('');
  const [result, setResult] = useState<{ url: string; whole: boolean; count: number } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const first = baseOf(paths[0] ?? '');
  const title = paths.length === 1 ? `Share “${first}”` : `Share ${paths.length} items`;

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      setResult(await api<{ url: string; whole: boolean; count: number }>('POST', '/api/shares/selection', { paths, expiresInSeconds: expiry, label }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={title} onClose={onClose}>
      {result ? (
        <ShareResult
          url={result.url}
          name={paths.length === 1 ? first : `${paths.length} items`}
          intro={
            result.whole
              ? 'You picked everything in this folder, so the link opens the whole folder.'
              : `This link opens a small page holding only the ${result.count === 1 ? 'item' : `${result.count} items`} you picked. Nothing else in the folder can be seen.`
          }
          onClose={onClose}
        />
      ) : (
        <>
          <p className="muted">
            {paths.length === 1 ? 'Creates a private link to this item.' : 'Creates one private link to all of these. If they are everything in the folder, the link shares the folder itself.'}
          </p>
          <label className="field">
            <span>Link lasts</span>
            <select value={expiry ?? ''} onChange={(e) => setExpiry(e.target.value === '' ? null : Number(e.target.value))}>
              {SHARE_OPTIONS.map((o) => (
                <option key={o.label} value={o.value ?? ''}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Name for the page (optional)</span>
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Photos for Sam" />
          </label>
          {error && <div className="error">{error}</div>}
          <div className="modal-actions">
            <button className="ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy} onClick={create}>
              Create link
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

const TYPE_GROUPS = [
  { label: 'Pictures', exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'heic', 'heif', 'pdn'] },
  { label: 'Videos', exts: ['mp4', 'webm'] },
  { label: 'PDFs', exts: ['pdf'] },
  { label: 'Text & data', exts: ['txt', 'md', 'csv', 'json', 'xml', 'log'] },
  { label: 'Archives (ZIP, RAR)', exts: ['zip', 'rar'] },
];

export function PassModal({ path, onClose }: { path: string; onClose: () => void }) {
  const [duration, setDuration] = useState(3600);
  const [label, setLabel] = useState('');
  const [message, setMessage] = useState('');
  const [groups, setGroups] = useState<Set<string>>(new Set(TYPE_GROUPS.map((g) => g.label)));
  const [approval, setApproval] = useState(false);
  const [result, setResult] = useState<{ url: string; expiresAt: number } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const toggle = (name: string) =>
    setGroups((g) => {
      const n = new Set(g);
      if (n.has(name)) n.delete(name);
      else n.add(name);
      return n;
    });

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const all = groups.size === TYPE_GROUPS.length;
      const allowedTypes = all ? undefined : TYPE_GROUPS.filter((g) => groups.has(g.label)).flatMap((g) => g.exts);
      setResult(await api<{ url: string; expiresAt: number }>('POST', '/api/passes', { path, expiresInSeconds: duration, label, message, approval, allowedTypes }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Let people upload to “${baseOf(path)}”`} onClose={onClose}>
      {result ? (
        <ShareResult
          url={result.url}
          name={`${baseOf(path)} upload`}
          intro={
            <>
              Send this link to the people you trust. They can add files (not see or change anything else) until <strong>{new Date(result.expiresAt).toLocaleString()}</strong>.
              {approval && ' Uploads wait for your approval before they appear in the folder. You will get an Approve/Deny pop-up and a mail icon in the header.'}
            </>
          }
          onClose={onClose}
        />
      ) : (
        <>
          <p className="muted">Creates a private link that lets anyone you send it to add files to this folder, and stops working by itself when the time is up.</p>
          <label className="field">
            <span>Upload window</span>
            <select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
              {PASS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Title shown to uploaders (optional)</span>
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Send me your photos" />
          </label>
          <label className="field">
            <span>Short note for uploaders (optional)</span>
            <input value={message} maxLength={280} onChange={(e) => setMessage(e.target.value)} placeholder="e.g. Please name files with your initials" />
          </label>
          <div className="field">
            <span>Accepted file types</span>
            <div className="chips-pick">
              {TYPE_GROUPS.map((g) => (
                <label key={g.label} className={`chip-pick${groups.has(g.label) ? ' on' : ''}`}>
                  <input type="checkbox" checked={groups.has(g.label)} onChange={() => toggle(g.label)} />
                  {g.label}
                </label>
              ))}
            </div>
            {groups.size === 0 && <small className="error">Pick at least one type.</small>}
          </div>
          <label className="switch-row">
            <input type="checkbox" checked={approval} onChange={(e) => setApproval(e.target.checked)} />
            <span>
              <strong>I approve uploads first</strong>
              <small>Files wait in a holding area until you accept them.</small>
            </span>
          </label>
          {error && <div className="error">{error}</div>}
          <div className="modal-actions">
            <button className="ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="primary" disabled={busy || groups.size === 0} onClick={create}>
              Create request link
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
