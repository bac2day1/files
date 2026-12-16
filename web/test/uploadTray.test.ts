import { describe, expect, it } from 'vitest';
import { buildRows, overallProgress, type UploadItem } from '../src/UploadTray';
import { encodeBatch } from '../src/upload';

const grouped = (id: number, group: number | undefined, status: string, error?: string) =>
  ({ id, at: id, name: `A/f${id}`, folder: 'A', group, status, error }) as unknown as UploadItem;

describe('buildRows', () => {
  it('folds a bundled drop into one row, and splits failures out by their reason', () => {
    const rows = buildRows([grouped(1, 7, 'done'), grouped(2, 7, 'done'), grouped(3, 7, 'error', 'Too big'), grouped(4, 7, 'error', 'Too big'), grouped(5, 7, 'error', 'Nope'), grouped(6, undefined, 'done')]);
    const kinds = rows.map((r) => (r.kind === 'group' ? `${r.failed ? 'failed' : 'group'}:${r.items.length}` : 'single'));
    expect(kinds.sort()).toEqual(['failed:1', 'failed:2', 'group:2', 'single']);
  });

  it('leaves a lone grouped file as a normal row', () => {
    expect(buildRows([grouped(1, 3, 'done')]).map((r) => r.kind)).toEqual(['single']);
  });
});

describe('encodeBatch', () => {
  it('lays files out back to back after a length-prefixed list, and says where each starts', async () => {
    const file = (name: string, data: string) => new File([data], name);
    const { body, starts } = encodeBatch('Home', [
      { file: file('a.txt', 'abc'), folder: '', conflict: 'rename' },
      { file: file('b.txt', 'de'), folder: 'X', conflict: 'skip' },
    ]);
    const bytes = new Uint8Array(await body.arrayBuffer());
    const headLen = new DataView(bytes.buffer).getUint32(0);
    const manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headLen)));
    expect(manifest.files).toEqual([
      { folder: '', name: 'a.txt', size: 3, conflict: 'rename' },
      { folder: 'X', name: 'b.txt', size: 2, conflict: 'skip' },
    ]);
    expect(starts).toEqual([4 + headLen, 4 + headLen + 3]);
    expect(new TextDecoder().decode(bytes.subarray(4 + headLen))).toBe('abcde');
  });
});

describe('buildRows ordering', () => {
  const file = (id: number, status: string, at = id, size = 100) => ({ id, at, name: `f${id}`, status, progress: 0, file: { size } }) as unknown as UploadItem;
  const names = (rows: ReturnType<typeof buildRows>) => rows.map((r) => (r.kind === 'single' ? r.item.name : r.kind));

  it('keeps files uploading now on top in the order they started, and finished ones never jump above them', () => {
    const rows = buildRows([file(1, 'done', 900), file(2, 'uploading'), file(3, 'uploading'), file(4, 'queued'), file(5, 'queued')]);
    expect(names(rows)).toEqual(['f2', 'f3', 'waiting', 'f1']);
    // A file finishing later still lands below the ones in progress.
    expect(names(buildRows([file(1, 'done', 900), file(2, 'done', 950), file(3, 'uploading')]))).toEqual(['f3', 'f2', 'f1']);
  });

  it('puts failures right after the active files and folds everything waiting into one line', () => {
    const rows = buildRows([file(1, 'queued'), file(2, 'error'), file(3, 'uploading'), file(4, 'queued')]);
    expect(names(rows)).toEqual(['f3', 'f2', 'waiting']);
    expect(rows.find((r) => r.kind === 'waiting')).toMatchObject({ ids: [1, 4] });
  });

  it('lists only the newest finished files and counts the rest', () => {
    const rows = buildRows([file(1, 'done', 10), file(2, 'done', 20), file(3, 'done', 30), file(4, 'done', 40)], 2);
    expect(names(rows)).toEqual(['f4', 'f3', 'more']);
    expect(rows.at(-1)).toMatchObject({ kind: 'more', count: 2 });
    expect(buildRows([file(1, 'done'), file(2, 'done')], 2).some((r) => r.kind === 'more')).toBe(false);
  });
});

describe('overallProgress', () => {
  const file = (status: string, progress: number, size: number) => ({ status, progress, file: { size } }) as unknown as UploadItem;

  it('weighs files by size and counts anything settled as complete', () => {
    expect(overallProgress([file('done', 1, 100), file('uploading', 0.5, 100), file('queued', 0, 200)])).toBeCloseTo(0.375);
    expect(overallProgress([file('error', 0, 100), file('queued', 0, 100)])).toBeCloseTo(0.5);
  });

  it('falls back to counting files when they are all empty', () => {
    expect(overallProgress([file('done', 1, 0), file('queued', 0, 0)])).toBe(0.5);
  });
});
