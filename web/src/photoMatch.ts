import type { Entry } from './api';
import { extOf, isSvgName, typeOf } from './fileTypes';
import type { Picked } from './pickFiles';

export interface PhotoMatch {
  upload: Picked;
  /** Name of the photo already in the folder. */
  existing: string;
}

const isPhoto = (name: string) => typeOf(name).kind === 'image' && !isSvgName(name);
const stemOf = (name: string) => name.slice(0, name.lastIndexOf('.')).toLowerCase();

/**
 * Pairs each loose photo being uploaded with the photo already in the folder that has the same name apart from the file type
 * (IMG_1.png matches IMG_1.heic). Exact names win, an existing photo is used once, and an unclear match is left alone.
 */
export function matchPhotos(picked: Picked[], entries: Pick<Entry, 'name' | 'type'>[]): PhotoMatch[] {
  const photos = entries.filter((e) => e.type === 'file' && isPhoto(e.name));
  const claimed = new Set<string>();
  const matches: PhotoMatch[] = [];
  const loose = picked.filter((p) => !p.folder && isPhoto(p.file.name) && extOf(p.file.name));
  const exact = (p: Picked) => photos.find((e) => e.name.toLowerCase() === p.file.name.toLowerCase());
  // Exact names go first so a same-named upload is never pushed aside by a different file type.
  for (const p of [...loose.filter((p) => exact(p)), ...loose.filter((p) => !exact(p))]) {
    const same = photos.filter((e) => stemOf(e.name) === stemOf(p.file.name));
    const pick = exact(p) ?? (same.length === 1 ? same[0] : undefined);
    if (!pick || claimed.has(pick.name)) continue;
    claimed.add(pick.name);
    matches.push({ upload: p, existing: pick.name });
  }
  return loose.flatMap((p) => matches.filter((m) => m.upload === p));
}
