import { describe, expect, it } from 'vitest';
import { accumulateSkip, clockTime, nearestSpeed, stepSpeed } from '../src/VideoPlayer';

describe('video helpers', () => {
  it('steps speed up and down and stops at the ends', () => {
    expect(stepSpeed(1, 1)).toBe(1.25);
    expect(stepSpeed(1, -1)).toBe(0.5);
    expect(stepSpeed(2, 1)).toBe(2);
    expect(stepSpeed(0.5, -1)).toBe(0.5);
  });

  it('snaps an in-between speed to the nearest choice first', () => {
    expect(stepSpeed(1.3, 1)).toBe(1.5);
    expect(nearestSpeed(0.75)).toBe(0.5);
  });

  it('formats clock time', () => {
    expect(clockTime(0)).toBe('0:00');
    expect(clockTime(75.9)).toBe('1:15');
    expect(clockTime(3725)).toBe('1:02:05');
    expect(clockTime(NaN)).toBe('0:00');
  });

  it('adds up repeated skips in one direction and restarts when the direction flips', () => {
    const a = accumulateSkip(null, 10);
    const b = accumulateSkip(a, 10);
    expect(b).toEqual({ side: 'right', total: 20 });
    expect(accumulateSkip(b, -5)).toEqual({ side: 'left', total: 5 });
  });
});
