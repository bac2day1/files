import { describe, expect, it } from 'vitest';
import { nextMode, resolveTheme } from '../src/theme';

describe('theme modes', () => {
  it('automatic follows the device, fixed modes ignore it', () => {
    expect(resolveTheme('auto', true)).toBe('dark');
    expect(resolveTheme('auto', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('cycles automatic → light → dark → automatic', () => {
    expect(nextMode('auto')).toBe('light');
    expect(nextMode('light')).toBe('dark');
    expect(nextMode('dark')).toBe('auto');
  });
});
