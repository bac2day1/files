import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { FavoriteEntry } from './api';
import { FileTile, I, StarFilled } from './Icons';

const KEY = 'tag-favs-open';

/** Starred files and folders, pinned above the folder tree so they are one click away from anywhere. */
export function FavoritesPanel({
  favorites,
  onOpen,
  onUnstar,
  onHover,
  onLeave,
}: {
  favorites: FavoriteEntry[];
  onOpen: (f: FavoriteEntry) => void;
  onUnstar: (f: FavoriteEntry) => void;
  onHover: (e: ReactMouseEvent, f: FavoriteEntry) => void;
  onLeave: () => void;
}) {
  const [open, setOpen] = useState(() => localStorage.getItem(KEY) !== '0');
  const toggle = () => {
    const next = !open;
    setOpen(next);
    localStorage.setItem(KEY, next ? '1' : '0');
  };

  return (
    <section className="favpanel" aria-label="Favorites">
      <button className="favpanel-head" aria-expanded={open} onClick={toggle}>
        <span className={`caret${open ? ' open' : ''}`}>
          <I.chevron size={16} />
        </span>
        <StarFilled size={16} />
        <span>Favorites</span>
        {favorites.length > 0 && <span className="count">{favorites.length}</span>}
      </button>
      {open && (
        <div className="favpanel-body">
          {favorites.length === 0 && <p className="muted tiny favpanel-empty">Star a file or folder and it will be pinned here.</p>}
          {favorites.map((f) => (
            <div className="favrow" key={f.path} onMouseLeave={onLeave}>
              <button className="favrow-open" onMouseEnter={(e) => onHover(e, f)} onClick={() => onOpen(f)} title={f.dir ? `${f.dir} / ${f.name}` : f.name}>
                <FileTile name={f.name} isDir={f.type === 'dir'} size={22} />
                <span>{f.name}</span>
              </button>
              <button className="icon-btn favrow-x" aria-label={`Remove ${f.name} from favorites`} title="Remove from favorites" onClick={() => onUnstar(f)}>
                <I.close size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
