import fs from 'node:fs';
import path from 'node:path';

export interface Share {
  id: string;
  token: string;
  path: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
}

export interface Pass {
  id: string;
  token: string;
  path: string;
  label: string;
  createdAt: number;
  expiresAt: number;
}

export interface AuthData {
  secret: string;
  backupHashes: string[];
  lastStep: number;
}

export interface SessionRecord {
  hash: string;
  expiresAt: number;
}

export interface DbData {
  auth: AuthData | null;
  shares: Share[];
  passes: Pass[];
  sessions: SessionRecord[];
}

export class Store {
  data: DbData = { auth: null, shares: [], passes: [], sessions: [] };
  private queue: Promise<void> = Promise.resolve();

  constructor(private file: string) {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<DbData>;
      this.data = {
        auth: parsed.auth ?? null,
        shares: parsed.shares ?? [],
        passes: parsed.passes ?? [],
        sessions: parsed.sessions ?? [],
      };
    }
  }

  save(): Promise<void> {
    this.queue = this.queue.then(async () => {
      const tmp = `${this.file}.tmp`;
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      await fs.promises.writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
      await fs.promises.rename(tmp, this.file);
    });
    return this.queue;
  }
}
