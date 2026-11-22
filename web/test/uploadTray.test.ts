import { describe, expect, it } from 'vitest';
import { buildRows, newestFirst, type UploadItem } from '../src/UploadTray';
import { encodeBatch } from '../src/upload';

const item = (id: number, at: number) => ({ id, at, name: `f${id}` }) as unknown as UploadItem;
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

describe('newestFirst', () => {
  it('lists the most recent change at the top and does not touch the original order', () => {
    const items = [item(1, 100), item(2, 300), item(3, 200)];
    expect(newestFirst(items).map((i) => i.id)).toEqual([2, 3, 1]);
    expect(items.map((i) => i.id)).toEqual([1, 2, 3]);
  });

  it('puts later additions first when they share a timestamp', () => {
    expect(newestFirst([item(1, 50), item(2, 50), item(3, 50)]).map((i) => i.id)).toEqual([3, 2, 1]);
  });
});
