import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain script without types
import { SIZZLE, SOURCE, TARGET, pack, sizzle } from '../../scripts/pack-walkthrough.mjs';

const inlineScripts = (html: string) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

describe('the guide given to new people', () => {
  it('matches the current walkthrough and stands on its own', () => {
    const shipped = fs.readFileSync(TARGET, 'utf8');
    expect(shipped, 'run: node scripts/pack-walkthrough.mjs').toBe(pack(fs.readFileSync(SOURCE, 'utf8')));
    expect(shipped).not.toMatch(/<img[^>]*src="screenshots\//);
    expect(Buffer.byteLength(shipped)).toBeLessThan(2 * 1024 * 1024);
  });

  it('has page scripts that parse', () => {
    const scripts = inlineScripts(fs.readFileSync(SOURCE, 'utf8'));
    expect(scripts.length).toBeGreaterThan(0);
    for (const code of scripts) expect(() => new Function(code)).not.toThrow();
  });

  it.each([TARGET, SIZZLE])('embeds both sides of the photo comparison for offline use in %s', (file) => {
    const page = fs.readFileSync(file, 'utf8');
    const photos = Array.from(page.matchAll(/<img src="data:image\/jpeg;base64,([^"]+)"/g), (match) =>
      Buffer.from(match[1]!, 'base64'));
    expect(photos).toHaveLength(2);
    expect(photos[0]!.equals(photos[1]!)).toBe(false);
    expect(page).not.toContain('src="screenshots/');
  });

  it('has a sizzle page cut from the current walkthrough', () => {
    const page = fs.readFileSync(SIZZLE, 'utf8');
    expect(page, 'run: node scripts/pack-walkthrough.mjs').toBe(sizzle(fs.readFileSync(SOURCE, 'utf8')));
    expect(page).toContain('id="rStage"');
    expect(page).toContain('id="recipe"');
    expect(page).not.toContain('id="tour"');
    for (const code of inlineScripts(page)) expect(() => new Function(code)).not.toThrow();
  });
});
