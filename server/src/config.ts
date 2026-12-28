import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Config {
  port: number;
  bindHost: string;
  adminOrigin: string;
  contentOrigin: string;
  adminHost: string;
  contentHost: string;
  cutroomUploadSha256?: string;
  cookieSecure: boolean;
  dataDir: string;
  filesDir: string;
  tmpDir: string;
  trashDir: string;
  versionsDir: string;
  incomingDir: string;
  dbPath: string;
  webDir: string;
  assetsDir: string;
  maxAdminFileBytes: number;
  maxPassFileBytes: number;
  maxFolderBytes: number;
  maxZipBytes: number;
  minFreeBytes: number;
  chunkSize: number;
  sessionTtlMs: number;
  passGraceMs: number;
  /** Set UNLOCK_CODES=1 for one start to re-open authenticator-code sign-in after a lock-out. */
  unlockCodes: boolean;
  /** Fetch the free DB-IP country file monthly so link stats can show countries. GEO_LOOKUP=off turns it off. */
  geoLookup: boolean;
  photoKeys: { copilot?: string; openai?: string; claude?: string };
}

const GB = 1024 ** 3;

function findRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error('Could not locate project root');
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid number: ${value}`);
  return n;
}

function origin(value: string | undefined, name: string): URL {
  if (!value) throw new Error(`${name} is required (e.g. https://files.example.com)`);
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${name} must be http(s)`);
  return url;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const root = findRoot();
  const admin = origin(env.ADMIN_ORIGIN, 'ADMIN_ORIGIN');
  const content = origin(env.CONTENT_ORIGIN, 'CONTENT_ORIGIN');
  if (admin.host === content.host) {
    throw new Error('ADMIN_ORIGIN and CONTENT_ORIGIN must be different hostnames so shared pages stay isolated from the admin login');
  }
  const digest = env.CUTROOM_UPLOAD_SHA256;
  if (digest && !/^[a-f0-9]{64}$/i.test(digest)) throw new Error('CUTROOM_UPLOAD_SHA256 must be a SHA-256 hex digest');
  if (digest && (admin.protocol !== 'https:' || content.protocol !== 'https:')) {
    throw new Error('Cutroom requires HTTPS on both origins');
  }
  const dataDir = path.resolve(env.DATA_DIR ?? path.join(root, 'data'));
  return {
    port: num(env.PORT, 8080),
    bindHost: env.BIND_HOST ?? '0.0.0.0',
    adminOrigin: admin.origin,
    contentOrigin: content.origin,
    adminHost: admin.host.toLowerCase(),
    contentHost: content.host.toLowerCase(),
    cutroomUploadSha256: digest || undefined,
    cookieSecure: admin.protocol === 'https:',
    dataDir,
    filesDir: path.join(dataDir, 'files'),
    tmpDir: path.join(dataDir, 'tmp'),
    trashDir: path.join(dataDir, 'trash'),
    versionsDir: path.join(dataDir, 'versions'),
    incomingDir: path.join(dataDir, 'incoming'),
    dbPath: path.join(dataDir, 'db.json'),
    webDir: path.join(root, 'dist', 'web'),
    assetsDir: path.join(root, 'server', 'assets'),
    maxAdminFileBytes: num(env.MAX_ADMIN_FILE_GB, 20) * GB,
    maxPassFileBytes: num(env.MAX_PASS_FILE_GB, 2) * GB,
    maxFolderBytes: num(env.MAX_FOLDER_GB, 20) * GB,
    maxZipBytes: num(env.MAX_ZIP_GB, 20) * GB,
    minFreeBytes: num(env.MIN_FREE_GB, 1) * GB,
    chunkSize: 8 * 1024 * 1024,
    sessionTtlMs: num(env.SESSION_DAYS, 7) * 24 * 3600 * 1000,
    passGraceMs: 15 * 60 * 1000,
    unlockCodes: env.UNLOCK_CODES === '1' || env.UNLOCK_CODES === 'true',
    geoLookup: env.GEO_LOOKUP !== 'off',
    photoKeys: { copilot: env.PHOTO_COPILOT_TOKEN, openai: env.OPENAI_API_KEY, claude: env.ANTHROPIC_API_KEY },
    ...overrides,
  };
}
