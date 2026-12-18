import { setTimeout as sleep } from 'node:timers/promises';
import { CloudflareError, HttpError } from '../fetch/errors';
import { failureStopReason, isUpstreamStop } from '../helpers/scrapeOutcome';
import { INITIAL_UPSTREAM_BACKOFF_MS } from '../helpers/upstreamRetry';

export const SMOKE_ATTEMPTS = 2;
// Never wait on a server cooldown longer than the job can afford.
export const MAX_SMOKE_RETRY_WAIT_MS = 5 * 60_000;

/**
 * A fresh CI runner can meet a Cloudflare challenge that only clears after the
 * first request budget. Production scrapes recover by retrying the slot after
 * an upstream pause, so the smoke probe gets the same bounded second chance.
 * Parser, setup and other non-upstream failures are never retried.
 */
export async function withUpstreamRetry<T>(
  run: () => Promise<T>,
  {
    attempts = SMOKE_ATTEMPTS,
    delayMs = INITIAL_UPSTREAM_BACKOFF_MS,
    wait = (ms: number) => sleep(ms),
    onRetry = () => undefined,
  }: {
    attempts?: number;
    delayMs?: number;
    wait?: (ms: number) => Promise<unknown>;
    onRetry?: (error: unknown, delayMs: number) => void;
  } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || !isUpstreamStop(failureStopReason(error)))
        throw error;
      const retryAt =
        error instanceof HttpError || error instanceof CloudflareError
          ? error.retryNotBefore
          : undefined;
      const retryDelay = Math.max(
        delayMs,
        retryAt !== undefined ? retryAt * 1000 - Date.now() : 0,
      );
      if (retryDelay > MAX_SMOKE_RETRY_WAIT_MS) throw error;
      onRetry(error, retryDelay);
      await wait(retryDelay);
    }
  }
}
