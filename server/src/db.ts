import fs from 'node:fs';
import path from 'node:path';

export interface Share {
  id: string;
  token: string;
  path: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
  /** When set, the link is an informal folder holding only these items from `path`. */
  names?: string[];
  /** Previously shared filenames of this same photo before a format change. */
  photoAliases?: string[];
}

export interface Pass {
  id: string;
  token: string;
  path: string;
  label: string;
  createdAt: number;
  expiresAt: number;
  /** Message shown to uploaders on the upload page. */
  message?: string;
  /** Extensions this link accepts. Empty or missing means every type visitors are ever allowed to send. */
  allowedTypes?: string[];
  /** When true, uploads wait in an "Incoming" area until the owner approves them. */
  approval?: boolean;
  /** What visitors sent through this link, so each can see (and take back) their own files. */
  uploads?: PassUpload[];
}

export interface PassUpload {
  id: string;
  /** SHA-256 of the private id the visitor's browser keeps; it is how a visitor is recognised without any sign-in. */
  guest: string;
  /** The name the visitor chose, shown back to them. */
  name: string;
  /** What the file is called on disk. It differs from `name` when that name was already taken. */
  stored: string;
  size: number;
  at: number;
  /** live: in the folder. waiting: held for the owner's OK. approved: the owner accepted it, so it is theirs now. */
  state: 'live' | 'waiting' | 'approved';
}

export interface CodeLock {
  /** Wrong codes in a row, from anywhere, since the last successful sign-in. */
  strikes: number;
  pausedUntil: number;
  /** Code sign-in is switched off until a passkey is used. */
  off: boolean;
}

export interface AuthData {
  secret: string;
  backupHashes: string[];
  lastStep: number;
  codeLock?: CodeLock;
}

export interface SessionRecord {
  hash: string;
  expiresAt: number;
}

export interface TrashItem {
  id: string;
  /** Where it lived, relative to the files root. */
  path: string;
  name: string;
  type: 'file' | 'dir';
  size: number;
  deletedAt: number;
}

export interface VersionRecord {
  id: string;
  /** The file this is an older copy of, relative to the files root. */
  path: string;
  /** When that copy was last edited. */
  savedAt: number;
  /** When a newer copy took its place. */
  replacedAt: number;
  size: number;
  /** Set while the file is in Trash: the copy travels with that Trash item instead of with whatever now has this name. */
  trashId?: string;
  /** What replaced it: an edit in the editor, an upload, or restoring another version. */
  reason?: 'edit' | 'upload' | 'restore' | 'photo';
  photoExt?: string;
  photoNote?: string;
  nextPhoto?: { rev: string; note: string };
  /** Set by a restore that went back past this copy. Hidden at once and removed with its stored bytes. */
  orphaned?: boolean;
}

export interface ActivityItem {
  at: number;
  kind: string;
  path: string;
  detail?: string;
}

export interface PasskeyRecord {
  id: string;
  publicKey: string;
  counter: number;
  transports?: string[];
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface Settings {
  /** Days Trash keeps things before pruning. 0 keeps them until emptied by hand. */
  trashDays: number;
}

export interface UserRecord {
  id: string;
  name: string;
  role: 'admin' | 'member';
  createdAt: number;
  disabled?: boolean;
  /** A one-time sign-up link. Only its hash is kept. `replace` means finishing it removes every older passkey and sign-in. */
  invite?: { hash: string; expiresAt: number; replace: boolean };
}

export type UpscaleChoice = 'auto' | 1 | 2 | 4;

export interface EnhancementProfile {
  id: string;
  name: string;
  extras: string[];
  background: 'keep' | 'after' | 'only';
  upscale?: UpscaleChoice;
}

export interface DbData {
  enhancementProfiles: EnhancementProfile[];
  /** Everyone besides the owner. Only the owner's database holds this list. */
  users: UserRecord[];
  auth: AuthData | null;
  shares: Share[];
  passes: Pass[];
  sessions: SessionRecord[];
  /** Relative paths the owner starred; shown at the top of Home. */
  favorites: string[];
  trash: TrashItem[];
  versions: VersionRecord[];
  activity: ActivityItem[];
  passkeys: PasskeyRecord[];
  settings: Settings;
}

const MAX_ACTIVITY = 2000;

const defaults = (): DbData => ({
  enhancementProfiles: [],
  users: [],
  auth: null,
  shares: [],
  passes: [],
  sessions: [],
  favorites: [],
  trash: [],
  versions: [],
  activity: [],
  passkeys: [],
  settings: { trashDays: 30 },
});

export class Store {
  data: DbData = defaults();
  private queue: Promise<void> = Promise.resolve();

  constructor(private file: string) {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DbData>;
      const base = defaults();
      this.data = {
        enhancementProfiles: (parsed.enhancementProfiles ?? []).map((profile) => ({
          ...profile, extras: profile.extras.filter((key) => key !== 'allowFaceEdits'),
        })),
        users: parsed.users ?? base.users,
        auth: parsed.auth ?? null,
        shares: parsed.shares ?? base.shares,
        passes: parsed.passes ?? base.passes,
        sessions: parsed.sessions ?? base.sessions,
        favorites: parsed.favorites ?? base.favorites,
        trash: parsed.trash ?? base.trash,
        versions: parsed.versions ?? base.versions,
        activity: parsed.activity ?? base.activity,
        passkeys: parsed.passkeys ?? base.passkeys,
        settings: { ...base.settings, ...parsed.settings },
      };
    }
  }

  /** Adds to the owner's activity list. Saved along with whatever change called it. */
  log(kind: string, itemPath: string, detail?: string) {
    this.data.activity.push({ at: Date.now(), kind, path: itemPath, ...(detail ? { detail } : {}) });
    if (this.data.activity.length > MAX_ACTIVITY) this.data.activity.splice(0, this.data.activity.length - MAX_ACTIVITY);
  }

  save(): Promise<void> {
    const run = async () => {
      const tmp = `${this.file}.tmp`;
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      await fs.promises.writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
      // Windows can briefly refuse a rename while antivirus or indexing touches the file, so try again a few times.
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.promises.rename(tmp, this.file);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
          await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
        }
      }
    };
    // One failed save must not block every save after it.
    const next = this.queue.catch(() => undefined).then(run);
    this.queue = next;
    return next;
  }
}
