import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as mmdb from 'mmdb-lib';

const FILE = 'dbip-country-lite.mmdb';
const MAX_AGE = 32 * 24 * 3600 * 1000;
const CHECK_EVERY = 24 * 3600 * 1000;

/**
 * Turns a visitor's IP address into a country code for link stats, using the free DB-IP "IP to Country Lite" file
 * (CC BY 4.0, https://db-ip.com). The file is fetched about once a month; lookups never leave this machine.
 */
export class Geo {
  private reader: mmdb.Reader<mmdb.CountryResponse> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private dir: string,
    download: boolean,
  ) {
    this.load();
    if (download) {
      this.timer = setTimeout(() => void this.refresh(), 3000);
      this.timer.unref();
    }
  }

  get ready() {
    return this.reader !== null;
  }

  country(ip: string): string | undefined {
    if (!this.reader) return undefined;
    try {
      const code = this.reader.get(ip.replace(/^::ffff:/, ''))?.country?.iso_code;
      return code && /^[A-Z]{2}$/.test(code) ? code : undefined;
    } catch {
      return undefined;
    }
  }

  private load() {
    try {
      this.reader = new mmdb.Reader<mmdb.CountryResponse>(fs.readFileSync(path.join(this.dir, FILE)));
    } catch {
      this.reader = null;
    }
  }

  /** Downloads this month's file (or last month's, early in a month) when the copy here is missing or old. */
  async refresh(now = new Date()) {
    try {
      const st = await fs.promises.stat(path.join(this.dir, FILE)).catch(() => null);
      if (st && Date.now() - st.mtimeMs < MAX_AGE) return;
      for (const back of [0, 1]) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
        const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        const res = await fetch(`https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`, { signal: AbortSignal.timeout(60_000) });
        if (!res.ok) continue;
        const body = zlib.gunzipSync(Buffer.from(await res.arrayBuffer()));
        new mmdb.Reader(body);
        await fs.promises.mkdir(this.dir, { recursive: true });
        const tmp = path.join(this.dir, `${FILE}.tmp`);
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, path.join(this.dir, FILE));
        this.load();
        return;
      }
    } catch {
      // No internet or a bad download: countries simply show as unknown until the next try.
    } finally {
      if (this.timer !== null) {
        this.timer = setTimeout(() => void this.refresh(), CHECK_EVERY);
        this.timer.unref();
      }
    }
  }

  close() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
