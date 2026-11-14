import { describe, expect, it } from 'vitest';
import { isRasterName, pageTitle, parseTime, sortEntries, typeOf } from '../src/fileTypes';

const e = (name: string, type: 'file' | 'dir', size = 0, mtime = 0) => ({ name, type, size, mtime });

describe('sortEntries', () => {
  const list = [e('b.txt', 'file', 5, 10), e('a.png', 'file', 50, 30), e('Zeta', 'dir'), e('alpha', 'dir'), e('file10.txt', 'file', 1, 20), e('file2.txt', 'file', 1, 20)];

  it('keeps folders above files, even when sorting descending', () => {
    expect(sortEntries(list, 'name', 'desc').map((x) => x.name).slice(0, 2)).toEqual(['Zeta', 'alpha']);
  });

  it('sorts names naturally, so file2 comes before file10', () => {
    const names = sortEntries(list, 'name', 'asc').map((x) => x.name);
    expect(names.indexOf('file2.txt')).toBeLessThan(names.indexOf('file10.txt'));
  });

  it('sorts by size and breaks ties by name', () => {
    const files = sortEntries(list, 'size', 'asc').filter((x) => x.type === 'file').map((x) => x.name);
    expect(files).toEqual(['file2.txt', 'file10.txt', 'b.txt', 'a.png']);
  });

  it('does not change the original array', () => {
    const before = list.map((x) => x.name);
    sortEntries(list, 'mtime', 'desc');
    expect(list.map((x) => x.name)).toEqual(before);
  });
});

describe('pageTitle', () => {
  it('shows the folder trail', () => expect(pageTitle('photos/2024')).toBe('Files · photos / 2024'));
  it('shows Home at the top', () => expect(pageTitle('')).toBe('Files · Home'));
  it('shows a section name when given one', () => expect(pageTitle('', 'Trash')).toBe('Files · Trash'));
});

describe('parseTime', () => {
  it.each([
    ['90', 90],
    ['1:30', 90],
    ['1:02:03', 3723],
    ['1m30s', 90],
    ['2m', 120],
  ])('reads %s as %d seconds', (input, secs) => expect(parseTime(input)).toBe(secs));

  it.each(['', 'soon', '1:99x'])('rejects %j', (input) => expect(parseTime(input)).toBeNull());
});

describe('typeOf', () => {
  it('names common types', () => {
    expect(typeOf('clip.MP4').label).toBe('MP4 video');
    expect(typeOf('notes', true).label).toBe('Folder');
    expect(typeOf('drawing.svg').label).toBe('SVG image');
    expect(isRasterName('drawing.SVG')).toBe(true);
    expect(typeOf('mystery.xyz').kind).toBe('other');
  });
});
