import { useState } from 'react';
import { baseOf } from './api';
import { downloadFile } from './actions';
import { extOf, pictureTitle } from './fileTypes';
import { I } from './Icons';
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
