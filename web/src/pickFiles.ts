/** A file to upload, plus the folder it sits in relative to where the upload lands ("" for a loose file, "A/B" for A/B/C). */
export interface Picked {
  file: File;
  folder: string;
}

export interface PickResult {
  picked: Picked[];
  /** Folders with nothing in them, which still get created so the structure stays the same. */
  emptyFolders: string[];
  /** Hidden items (names starting with a dot, like .DS_Store) that were left out. */
  hidden: number;
}

const join = (a: string, b: string) => (a ? `${a}/${b}` : b);
const isHidden = (name: string) => name.startsWith('.');

/** The first folder or file name an upload starts with. Conflicts are decided at this level. */
export const topOf = (p: Picked) => (p.folder ? p.folder.split('/')[0]! : p.file.name);

function readAll(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    const next = () =>
      reader.readEntries((batch) => {
        if (batch.length === 0) return resolve(all);
        all.push(...batch);
        next();
      }, reject);
    next();
  });
}

async function walk(entry: FileSystemEntry, folder: string, out: PickResult) {
  // A loose dotfile is kept so the usual "cannot be used" message shows; inside a folder they are just left out.
  if (isHidden(entry.name) && (folder || !entry.isFile)) {
    out.hidden++;
    return;
  }
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    out.picked.push({ file, folder });
    return;
  }
  const here = join(folder, entry.name);
  const children = await readAll((entry as FileSystemDirectoryEntry).createReader());
  if (children.length === 0) out.emptyFolders.push(here);
  for (const child of children) await walk(child, here, out);
}

/** Everything that was dropped, with folders opened up. Must be called while the drop event is still being handled. */
export async function readDrop(dt: DataTransfer): Promise<PickResult> {
  const out: PickResult = { picked: [], emptyFolders: [], hidden: 0 };
  const entries = Array.from(dt.items ?? [])
    .filter((i) => i.kind === 'file')
    .map((i) => i.webkitGetAsEntry?.() ?? null);
  if (entries.length === 0 || entries.some((e) => !e)) {
    out.picked = Array.from(dt.files).map((file) => ({ file, folder: '' }));
    return out;
  }
  for (const entry of entries) await walk(entry!, '', out);
  return out;
}

/** Files from a normal file picker or the "Upload folder" picker (which reports each file's path inside the folder). */
export function readInput(list: FileList | null): PickResult {
  const out: PickResult = { picked: [], emptyFolders: [], hidden: 0 };
  for (const file of Array.from(list ?? [])) {
    const parts = (file.webkitRelativePath || '').split('/').filter(Boolean);
    parts.pop();
    if (parts.length > 0 && (isHidden(file.name) || parts.some(isHidden))) out.hidden++;
    else out.picked.push({ file, folder: parts.join('/') });
  }
  return out;
}
