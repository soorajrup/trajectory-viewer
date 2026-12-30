// Review build: one queue for reading whole trials in the background. Ours.
//
// The trial list's Failures column and the triage page both read one trial
// after another. They share this queue, so a job with hundreds of trials has
// at most a few being read at any moment, whichever page asked.

export const MAX_AT_ONCE = 4;
let running = 0;
const waiting: (() => void)[] = [];

export async function queued<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await task();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}
