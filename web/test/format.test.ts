import { describe, expect, it } from 'vitest';
import { canFormat, formatCode } from '../src/format';

describe('formatCode', () => {
  it('tidies each supported type', async () => {
    expect(await formatCode('json', '{"a":1,"b":[1,2]}')).toBe('{ "a": 1, "b": [1, 2] }\n');
    expect(await formatCode('js', 'const a={b:1};function f(){return a}')).toBe('const a = { b: 1 };\nfunction f() {\n  return a;\n}\n');
    expect(await formatCode('css', 'a{color:red;margin:0}')).toBe('a {\n  color: red;\n  margin: 0;\n}\n');
    expect(await formatCode('html', '<div><p>Hi</p></div>')).toContain('<p>Hi</p>');
    expect(await formatCode('md', '#   Title\n\n*  one\n*  two')).toBe('# Title\n\n- one\n- two\n');
  });

  it('explains a mistake instead of changing anything', async () => {
    await expect(formatCode('json', '{"a":')).rejects.toThrow(/mistake/);
  });

  it('only offers a tidy-up where one is trustworthy', () => {
    expect(['txt', 'log', 'csv'].some(canFormat)).toBe(false);
    expect(['js', 'json', 'css', 'html', 'htm', 'svg', 'md'].every(canFormat)).toBe(true);
  });
});
