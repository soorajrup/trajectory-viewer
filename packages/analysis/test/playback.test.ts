import { describe, expect, it } from 'vitest';
import { PLAYBACK_SPEEDS, playbackDelayMs } from '../src/index';

const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 5, 10, 0, 0) + seconds * 1000).toISOString();

describe('playbackDelayMs', () => {
  it('is the real gap divided by 20 at 1x', () => {
    expect(playbackDelayMs(at(0), at(20))).toBe(1000);
    expect(playbackDelayMs(at(0), at(30), 1)).toBe(1500);
  });

  it('divides by the speed as well', () => {
    expect(playbackDelayMs(at(0), at(40), 2)).toBe(1000);
    expect(playbackDelayMs(at(0), at(40), 4)).toBe(500);
  });

  it('never waits less than 0.4 s or more than 2.5 s', () => {
    expect(playbackDelayMs(at(0), at(1))).toBe(400);
    expect(playbackDelayMs(at(0), at(0))).toBe(400);
    expect(playbackDelayMs(at(0), at(40), 8)).toBe(400);
    expect(playbackDelayMs(at(0), at(3600))).toBe(2500);
    expect(playbackDelayMs(at(0), at(3600), 8)).toBe(2500);
    for (const speed of PLAYBACK_SPEEDS) {
      for (const gap of [0, 0.5, 7, 55, 400, 100000]) {
        const delay = playbackDelayMs(at(0), at(gap), speed);
        expect(delay).toBeGreaterThanOrEqual(400);
        expect(delay).toBeLessThanOrEqual(2500);
      }
    }
  });

  it('uses one second at 1x when a timestamp is missing', () => {
    expect(playbackDelayMs(undefined, at(5))).toBe(1000);
    expect(playbackDelayMs(at(5), null)).toBe(1000);
    expect(playbackDelayMs(null, null)).toBe(1000);
    expect(playbackDelayMs('', '')).toBe(1000);
  });

  it('uses the same fallback when a timestamp cannot be read or runs backwards', () => {
    expect(playbackDelayMs('not a time', at(5))).toBe(1000);
    expect(playbackDelayMs(at(60), at(0))).toBe(1000);
  });

  it('lets the speed shorten the fallback, within the same bounds', () => {
    expect(playbackDelayMs(null, null, 2)).toBe(500);
    expect(playbackDelayMs(null, null, 8)).toBe(400);
  });

  it('treats a speed that is not a positive number as 1x', () => {
    expect(playbackDelayMs(at(0), at(20), 0)).toBe(1000);
    expect(playbackDelayMs(at(0), at(20), Number.NaN)).toBe(1000);
    expect(playbackDelayMs(at(0), at(20), -4)).toBe(1000);
  });

  it('reads timestamps with and without fractions and zones', () => {
    expect(playbackDelayMs('2026-01-05T10:00:00Z', '2026-01-05T10:00:20.500Z')).toBe(1025);
    expect(playbackDelayMs('2026-01-05T10:00:00+00:00', '2026-01-05T11:00:20+01:00')).toBe(1000);
  });
});
