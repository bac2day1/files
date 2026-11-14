import { describe, expect, it } from 'vitest';
import { richEditRisk } from '../src/mdSafety';

describe('richEditRisk', () => {
  it('allows ordinary Markdown', () => {
    expect(richEditRisk('# Title\n\nSome *text* with a [link](https://x.test) and `code`.\n\n- a\n- b\n\n| a | b |\n|---|---|\n| 1 | 2 |\n')).toBeNull();
  });

  it('flags front matter, raw HTML, comments, footnotes, reference links and math', () => {
    expect(richEditRisk('---\ntitle: x\n---\n# Hi')).toMatch(/settings block/);
    expect(richEditRisk('Hello <div class="x">there</div>')).toMatch(/HTML/);
    expect(richEditRisk('<!-- note -->\nHi')).toMatch(/HTML/);
    expect(richEditRisk('Claim[^1]\n\n[^1]: source')).toMatch(/footnotes/);
    expect(richEditRisk('See [the docs][d]\n\n[d]: https://x.test')).toMatch(/reference/);
    expect(richEditRisk('$$x^2$$')).toMatch(/math/);
  });

  it('does not mistake HTML shown inside code for real HTML', () => {
    expect(richEditRisk('Use `<div>` like this:\n\n```html\n<div>hi</div>\n```\n')).toBeNull();
  });

  it('is not fooled by a horizontal rule mid-file', () => {
    expect(richEditRisk('Intro\n\n---\n\nMore')).toBeNull();
  });
});
