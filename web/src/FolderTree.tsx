import { useCallback, useEffect, useState, type DragEvent as ReactDragEvent } from 'react';
import { DRAG_TYPE, api, join } from './api';
import { I } from './Icons';

type Children = Record<string, string[] | 'loading'>;

interface TreeProps {
  current: string;
  onSelect: (path: string) => void;
  /** Bump this to make the tree re-read folders after something changed. */
  version: number;
  onDropPaths?: (dest: string, paths: string[]) => void;
  disabled?: (path: string) => boolean;
  label?: string;
}

const ancestors = (p: string) => {
  const parts = p.split('/').filter(Boolean);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
};

/** Folder tree shared by the left bar and the "Move to…" picker. */
export function FolderTree({ current, onSelect, version, onDropPaths, disabled, label = 'Folders' }: TreeProps) {
  const [children, setChildren] = useState<Children>({});
  const [open, setOpen] = useState<Set<string>>(new Set(['']));
  const [over, setOver] = useState<string | null>(null);

  const load = useCallback(async (path: string) => {
    setChildren((c) => ({ ...c, [path]: c[path] === undefined ? 'loading' : c[path]! }));
    try {
      const res = await api<{ folders: string[] }>('GET', `/api/folders?path=${encodeURIComponent(path)}`);
      setChildren((c) => ({ ...c, [path]: res.folders }));
    } catch {
      setChildren((c) => ({ ...c, [path]: [] }));
    }
  }, []);

  useEffect(() => {
    const keep = new Set<string>(['', ...ancestors(current)]);
    setOpen((o) => new Set([...o, ...keep]));
  }, [current]);

  useEffect(() => {
    for (const p of open) void load(p);
    // Reload whenever the app says folders changed or a new branch opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, open.size, load]);

  const toggle = (p: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(p)) n.delete(p);
      else n.add(p);
      return n;
    });

  const drop = (e: ReactDragEvent, dest: string) => {
    if (!onDropPaths || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    try {
      const paths = JSON.parse(e.dataTransfer.getData(DRAG_TYPE)) as string[];
      onDropPaths(dest, paths);
    } catch {
      /* ignore malformed drags */
    }
  };

  const node = (path: string, name: string, depth: number) => {
    const kids = children[path];
    const isOpen = open.has(path);
    const off = disabled?.(path) ?? false;
    const droppable = !!onDropPaths && !off;
    return (
      <div key={path || 'root'}>
        <div
          className={`tnode${current === path ? ' on' : ''}${over === path ? ' over' : ''}${off ? ' off' : ''}`}
          style={{ paddingLeft: 8 + depth * 16 }}
          onDragOver={(e) => {
            if (droppable && e.dataTransfer.types.includes(DRAG_TYPE)) {
              e.preventDefault();
              setOver(path);
            }
          }}
          onDragLeave={() => setOver((o) => (o === path ? null : o))}
          onDrop={(e) => droppable && drop(e, path)}
        >
          <button className={`twist${isOpen ? ' open' : ''}`} aria-label={isOpen ? `Collapse ${name}` : `Expand ${name}`} aria-expanded={isOpen} onClick={() => toggle(path)}>
            <I.chevron size={14} />
          </button>
          <button className="tlabel" disabled={off} onClick={() => onSelect(path)} title={path || 'Home'}>
            {path === '' ? <I.home size={18} /> : <I.folder size={18} />}
            <span>{name}</span>
          </button>
        </div>
        {isOpen && Array.isArray(kids) && kids.map((k) => node(join(path, k), k, depth + 1))}
      </div>
    );
  };

  return (
    <nav className="tree" aria-label={label}>
      {node('', 'Home', 0)}
    </nav>
  );
}
