import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain script without types
import { SOURCE, TARGET, pack } from '../../scripts/pack-walkthrough.mjs';

describe('the guide given to new people', () => {
  it('matches the current walkthrough and stands on its own', () => {
    const shipped = fs.readFileSync(TARGET, 'utf8');
    expect(shipped, 'run: node scripts/pack-walkthrough.mjs').toBe(pack(fs.readFileSync(SOURCE, 'utf8')));
    expect(shipped).not.toMatch(/<img[^>]*src="screenshots\//);
    expect(Buffer.byteLength(shipped)).toBeLessThan(2 * 1024 * 1024);
  });

  it('has page scripts that parse', () => {
    const html = fs.readFileSync(SOURCE, 'utf8');
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const code of scripts) expect(() => new Function(code)).not.toThrow();
  });
});
