import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveHub } from '../src/live.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let dir = '';
let hub: LiveHub | null = null;

afterEach(() => {
  hub?.close();
  hub = null;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('live updates', () => {
  it('folds a burst of changes into one message', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swh-live-'));
    hub = new LiveHub(dir, () => {}, 30);
    let seen = 0;
    hub.subscribe(() => seen++);
    hub.ping();
    hub.ping();
    hub.ping();
    await wait(120);
    expect(seen).toBe(1);
  });

  it('notices a file added straight into the folder, and goes quiet once nobody listens', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swh-live-'));
    let disk = 0;
    hub = new LiveHub(dir, () => disk++, 30);
    let seen = 0;
    const stop = hub.subscribe(() => seen++);
    await wait(50);
    fs.writeFileSync(path.join(dir, 'dropped.txt'), 'hi');
    await wait(400);
    expect(seen).toBeGreaterThanOrEqual(1);
    expect(disk).toBeGreaterThanOrEqual(1);

    stop();
    seen = 0;
    hub.ping();
    fs.writeFileSync(path.join(dir, 'later.txt'), 'hi');
    await wait(200);
    expect(seen).toBe(0);
  });
});
