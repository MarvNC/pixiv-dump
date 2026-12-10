import { setTimeout as sleep } from 'node:timers/promises';

export const INITIAL_UPSTREAM_BACKOFF_MS = 120_000;
export const MAX_UPSTREAM_BACKOFF_MS = 30 * 60_000;

export async function waitUntil(
  time: number,
  signal: AbortSignal,
): Promise<void> {
  try {
    const delay = time - Date.now();
    if (delay > 0) await sleep(delay, undefined, { signal });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
  signal.throwIfAborted();
}
