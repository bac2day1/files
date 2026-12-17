import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { useOnLive } from './live';

export interface Version {
  id: string;
  savedAt: number;
  replacedAt: number;
  size: number;
  reason?: 'edit' | 'upload' | 'restore' | 'photo';
  photoNote?: string;
  photoExt?: string;
}

export interface History {
  versions: Version[];
  current: { size: number; mtime: number; photoNote?: string };
  textual: boolean;
}

export const CURRENT = 'current';

const REASONS: Record<string, string> = {
  edit: 'Edited',
  upload: 'Replaced by an upload',
  restore: 'Replaced by a restore',
  photo: 'Before photo edit',
};

export interface VersionEntry {
  /** A version id, or CURRENT. */
  key: string;
  /** Oldest copy is v1 and the current file is the newest number, matching the chip in the file list. */
  no: number;
  label: string;
  note?: string;
  size: number;
  savedAt?: number;
  version?: Version;
}

/** Oldest first, current last. */
export function versionEntries(history: History): VersionEntry[] {
  const { versions } = history;
  const oldest = versions.at(-1)?.id;
  const old = versions.map((v, i): VersionEntry => ({
    key: v.id,
    no: versions.length - i,
    label: v.photoNote ?? (v.id === oldest && v.photoExt ? 'Original' : v.reason ? REASONS[v.reason] ?? 'Earlier copy' : 'Earlier copy'),
    size: v.size,
    savedAt: v.savedAt,
    version: v,
  })).reverse();
  return [...old, {
    key: CURRENT, no: versions.length + 1, label: 'Current', note: history.current.photoNote, size: history.current.size,
  }];
}

export function versionUrl(path: string, key: string, mtime: number | string | undefined, thumb = false) {
  const base = `/api/image?path=${encodeURIComponent(path)}`;
  const which = key === CURRENT ? `&v=${mtime ?? ''}` : `&version=${encodeURIComponent(key)}`;
  return `${base}${which}${thumb ? '&thumb=1' : ''}`;
}

export function useVersions(path: string) {
  const [data, setData] = useState<{ path: string; history: History } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      setData({ path, history: await api<History>('GET', `/api/versions?path=${encodeURIComponent(path)}`) });
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  }, [path]);
  useEffect(() => { void load(); }, [load]);
  useOnLive(load);
  return { history: data?.path === path ? data.history : null, error, reload: load };
}
