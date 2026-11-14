import { describe, expect, it } from 'vitest';
import { excerptAround, needlesFor } from '../src/excerpt';

const doc = Array.from({ length: 60 }, (_, i) => `line ${i + 1} filler text`).join('\n');
const withNeedle = doc.replace('line 40 filler text', 'line 40 the Quarterly budget review');

describe('needlesFor', () => {
  it('puts what the search highlighted before the typed words, without repeats', () => {
    const out = needlesFor([{ t: '…', m: false }, { t: 'Budget', m: true }], 'budget plans a');
    expect(out).toEqual(['Budget', 'plans']);
  });
});

describe('excerptAround', () => {
  it('centres on the first match and marks it as the first', () => {
    const ex = excerptAround(withNeedle, ['budget']);
    const marks = ex.segs.filter((s) => s.m);
    expect(ex.found).toBe(true);
    expect(marks).toEqual([{ t: 'budget', m: true, first: true }]);
    expect(ex.segs.map((s) => s.t).join('')).toContain('line 37');
    expect(ex.segs.map((s) => s.t).join('')).not.toContain('line 1 ');
    expect(ex.cutStart && ex.cutEnd).toBe(true);
  });

  it('tries the earlier word first, even if a later word appears sooner in the file', () => {
    const text = 'alpha comes first\n' + 'x\n'.repeat(30) + 'omega is later';
    const ex = excerptAround(text, ['omega', 'alpha']);
    expect(ex.segs.map((s) => s.t).join('')).toContain('omega is later');
    expect(ex.segs.find((s) => s.m)?.t).toBe('omega');
  });

  it('falls back to the top of the file when nothing matches', () => {
    const ex = excerptAround(doc, ['nowhere']);
    expect(ex.found).toBe(false);
    expect(ex.segs).toHaveLength(1);
    expect(ex.segs[0]!.t.startsWith('line 1 ')).toBe(true);
    expect(ex.cutStart).toBe(false);
  });

  it('copes with regex characters in the words and very long lines', () => {
    const long = `${'a'.repeat(3000)} price (c++) ${'b'.repeat(3000)}`;
    const ex = excerptAround(long, ['(c++)']);
    expect(ex.found).toBe(true);
    expect(ex.segs.find((s) => s.m)?.t).toBe('(c++)');
    expect(ex.segs.map((s) => s.t).join('').length).toBeLessThanOrEqual(1600);
  });
});
