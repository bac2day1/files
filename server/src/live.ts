import fs from 'node:fs';

/**
 * Tells open browser tabs that something changed, so they refresh by themselves.
 * Changes made through the app ping it directly; changes made on disk are noticed by watching the folder,
 * but only while at least one tab is listening.
 */
export class LiveHub {
  private clients = new Set<() => void>();
  private timer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;

  constructor(
    private dir: string,
    private onDisk: () => void = () => {},
    private delayMs = 250,
  ) {}

  subscribe(send: () => void): () => void {
    this.clients.add(send);
    this.startWatching();
    return () => {
      this.clients.delete(send);
      if (this.clients.size === 0) this.stopWatching();
    };
  }

  /** Several changes close together become one message. */
  ping() {
    if (this.timer || this.clients.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      for (const send of this.clients) send();
    }, this.delayMs);
    this.timer.unref();
  }

  close() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.clients.clear();
    this.stopWatching();
  }

  private startWatching() {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, () => {
        this.onDisk();
        this.ping();
      });
      // Not every disk reports changes (some network shares), so the app's own pings still do the work.
      this.watcher.on('error', () => this.stopWatching());
    } catch {
      this.watcher = null;
    }
  }

  private stopWatching() {
    this.watcher?.close();
    this.watcher = null;
  }
}
