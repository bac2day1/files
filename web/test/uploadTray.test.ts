import { describe, expect, it } from 'vitest';
import { newestFirst, type UploadItem } from '../src/UploadTray';

const item = (id: number, at: number) => ({ id, at, name: `f${id}` }) as unknown as UploadItem;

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
