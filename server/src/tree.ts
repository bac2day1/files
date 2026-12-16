import fs from 'node:fs';
import path from 'node:path';

export const isInside = (p: string, rel: string) => p === rel || p.startsWith(`${rel}/`);
export const rebase = (p: string, from: string, to: string) => (isInside(p, from) ? to + p.slice(from.length) : p);
export const parentOf = (rel: string) => rel.split('/').slice(0, -1).join('/');
export const baseOf = (rel: string) => rel.split('/').at(-1) ?? '';

/** Renames, falling back to copy + delete when the two places are on different disks. */
export async function moveAcross(from: string, to: string): Promise<void> {
  try {
    await fs.promises.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.promises.cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await fs.promises.rm(from, { recursive: true, force: true });
  }
}

export const exists = (p: string) => fs.promises.lstat(p).then(() => true, () => false);

/** True when two files hold exactly the same bytes. */
export async function sameBytes(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([fs.promises.stat(a).catch(() => null), fs.promises.stat(b).catch(() => null)]);
  if (!sa?.isFile() || !sb?.isFile() || sa.size !== sb.size) return false;
  if (sa.ino !== 0 && sa.ino === sb.ino && sa.dev === sb.dev) return true;
  const [fa, fb] = await Promise.all([fs.promises.open(a, 'r'), fs.promises.open(b, 'r')]);
  try {
    const x = Buffer.allocUnsafe(1 << 20);
    const y = Buffer.allocUnsafe(1 << 20);
    for (let pos = 0; pos < sa.size; ) {
      const [ra, rb] = await Promise.all([fa.read(x, 0, x.length, pos), fb.read(y, 0, y.length, pos)]);
      if (ra.bytesRead !== rb.bytesRead || ra.bytesRead === 0 || !x.subarray(0, ra.bytesRead).equals(y.subarray(0, rb.bytesRead))) return false;
      pos += ra.bytesRead;
    }
    return true;
  } finally {
    await Promise.all([fa.close(), fb.close()]);
  }
}

/** "name (1).ext", "name (2).ext", … until nothing is in the way. */
export async function uniqueName(dir: string, name: string, suffix = '', currentName?: string): Promise<string> {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let i = 1; candidate !== currentName && await exists(path.join(dir, candidate)); i++) {
    candidate = `${base}${suffix ? ` ${suffix}` : ''}${i > 1 || !suffix ? ` (${i})` : ''}${ext}`;
  }
  return candidate;
}

export interface WalkedFile {
  /** Path inside the walked folder, using "/" separators. */
  rel: string;
  abs: string;
  size: number;
  mtime: number;
  ino: number;
}

/** Lists every regular file below a folder. Hidden items and symlinks are skipped. */
export async function walkFiles(rootAbs: string, limits: { maxFiles: number } = { maxFiles: 100_000 }): Promise<WalkedFile[]> {
  const out: WalkedFile[] = [];
  const visit = async (abs: string, rel: string) => {
    for (const d of await fs.promises.readdir(abs, { withFileTypes: true })) {
      if (d.name.startsWith('.')) continue;
      const childAbs = path.join(abs, d.name);
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await visit(childAbs, childRel);
      else if (d.isFile()) {
        if (out.length >= limits.maxFiles) throw new RangeError('Too many files');
        const st = await fs.promises.stat(childAbs);
        out.push({ rel: childRel, abs: childAbs, size: st.size, mtime: st.mtimeMs, ino: st.ino });
      }
    }
  };
  await visit(rootAbs, '');
  return out;
}
