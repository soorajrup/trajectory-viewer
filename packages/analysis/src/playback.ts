/**
 * Timing for playing a trial back step by step.
 *
 * The wait before the next step follows the real time between the two steps,
 * shortened so a trial of many minutes plays in a sensible time, and kept
 * within bounds so no step flashes past and no pause drags.
 */

export const PLAYBACK_SPEEDS = [1, 2, 4, 8] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

/** Real time is divided by this, and then by the chosen speed. */
export const PLAYBACK_COMPRESSION = 20;
export const PLAYBACK_MIN_MS = 400;
export const PLAYBACK_MAX_MS = 2500;
/** The wait at 1x when the time between two steps is not known. */
export const PLAYBACK_UNKNOWN_MS = 1000;

function timeOf(timestamp: string | null | undefined): number | undefined {
  if (!timestamp) return undefined;
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? undefined : ms;
}

function clamp(ms: number): number {
  return Math.min(PLAYBACK_MAX_MS, Math.max(PLAYBACK_MIN_MS, ms));
}

/**
 * Milliseconds to wait on a step before showing the next one.
 *
 * `from` and `to` are the timestamps of the step being shown and the one that
 * follows. When either is missing or unreadable, or the next step is stamped
 * earlier than this one, the gap is not known and one second (divided by the
 * speed) is used instead. The result is always within the bounds.
 */
export function playbackDelayMs(from: string | null | undefined, to: string | null | undefined, speed: number = 1): number {
  const rate = Number.isFinite(speed) && speed > 0 ? speed : 1;
  const start = timeOf(from);
  const end = timeOf(to);
  if (start === undefined || end === undefined || end < start) return clamp(PLAYBACK_UNKNOWN_MS / rate);
  return clamp((end - start) / PLAYBACK_COMPRESSION / rate);
}
