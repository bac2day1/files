import { describe, expect, it } from 'vitest';
import { readInput, topOf } from '../src/pickFiles';

const file = (name: string, webkitRelativePath = '') => ({ name, webkitRelativePath }) as unknown as File;

describe('readInput', () => {
  it('keeps each file’s folder so A/B/C stays A/B/C', () => {
    const { picked } = readInput([file('C.xml', 'A/B/C.xml'), file('top.txt', 'A/top.txt'), file('loose.png')] as unknown as FileList);
    expect(picked.map((p) => p.folder)).toEqual(['A/B', 'A', '']);
    expect(picked.map(topOf)).toEqual(['A', 'A', 'loose.png']);
  });

  it('leaves out hidden files inside folders but keeps a loose one so its error shows', () => {
    const r = readInput([file('.DS_Store', 'A/.DS_Store'), file('x.txt', 'A/.git/x.txt'), file('.env')] as unknown as FileList);
    expect(r.hidden).toBe(2);
    expect(r.picked.map((p) => p.file.name)).toEqual(['.env']);
  });
});
