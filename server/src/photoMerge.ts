import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { kindOf } from './kinds.js';
import type { Library } from './library.js';
import { HttpError, extOf } from './paths.js';
import { canTag, type PhotoMetadata } from './photoMetadata.js';
import { baseOf } from './tree.js';
import type { UploadContext } from './uploads.js';

const stemOf = (name: string) => name.slice(0, name.lastIndexOf('.')).toLowerCase();
const isPhoto = (name: string) => kindOf(name) === 'image' && extOf(name) !== 'svg';

/** An upload and the photo it matches must both be pictures with the same name apart from the file type. */
export function checkPhotoMatch(uploadName: string, existing: string) {
  if (!isPhoto(uploadName) || !isPhoto(existing) || stemOf(uploadName) !== stemOf(existing)) {
    throw new HttpError(400, 'That upload does not match the photo it should merge into');
  }
}

/** Both sides must be formats whose details can be read and written. */
const canCopy = (from: string, to: string) => canTag(from) && canTag(to);

export function photoMergeHooks(opts: { dirAbs: string; dirSegments: string[]; library: Library; metadata: PhotoMetadata }): Pick<UploadContext, 'onMerge' | 'onInherit'> {
  const { dirAbs, dirSegments, library, metadata } = opts;
  const copy = (from: string, to: string) => metadata.copy(from, to).then(() => true, () => false);
  return {
    async onMerge(tmp, existing, uploadName, inherit) {
      const rel = [...dirSegments, existing].join('/');
      const ext = extOf(uploadName);
      // The details are copied on a staged file that has the right extension, because the upload itself is still a nameless temp file.
      const staged = path.join(dirAbs, `.merge-${crypto.randomBytes(6).toString('hex')}.${ext}`);
      await fs.promises.copyFile(tmp, staged);
      try {
        const inherited = inherit && canCopy(existing, staged) ? await copy(path.join(dirAbs, existing), staged) : false;
        const saved = await library.mergeUpload(rel, staged, ext);
        return { name: baseOf(saved.path), inherited };
      } finally {
        await fs.promises.rm(staged, { force: true });
      }
    },
    async onInherit(existing, saved) {
      return canCopy(existing, saved) ? copy(path.join(dirAbs, existing), path.join(dirAbs, saved)) : false;
    },
  };
}
