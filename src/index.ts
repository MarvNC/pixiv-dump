import { PrismaClient } from '@prisma/client';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import fs from 'fs';
import { scrapeAllIndividualArticles } from './scrape/scrapeAllIndividualArticles';
import { scrapeSitemap } from './scrape/scrapeSitemap';
import { closeSession } from './fetch/fetchURL';
import { pendingRetryAfter } from './fetch/errors';
import {
  createScrapeOutcome,
  failureStopReason,
  finalizeOutcome,
  isUpstreamStop,
  publishOutcome,
  recordScrapeFailure,
  type StopReason,
} from './helpers/scrapeOutcome';
import {
  INITIAL_UPSTREAM_BACKOFF_MS,
  MAX_UPSTREAM_BACKOFF_MS,
  waitUntil,
} from './helpers/upstreamRetry';

export const prisma = new PrismaClient();

export async function main() {
  const outcome = createScrapeOutcome();
  const controller = new AbortController();
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let forceExitTimer: ReturnType<typeof setTimeout> | undefined;
  let previousUpstreamStop: StopReason | undefined;
  const publish = () => publishOutcome(outcome);
  const stop = (reason: StopReason) => {
    if (controller.signal.aborted) return;
    if (reason !== 'timeout' || !outcome.error) {
      outcome.stopReason = reason;
      if (reason === 'timeout' && previousUpstreamStop) {
        outcome.stopReason = previousUpstreamStop;
        outcome.error = previousUpstreamStop;
      }
    }
    controller.abort(new Error(`Scrape stopped: ${reason}`));
    publish();
    // A stuck browser/driver must not prevent the runner's backup/summary steps.
    // An unfinished report is never release eligible. No concurrent finalizer.
    forceExitTimer = setTimeout(() => {
      console.error('Shutdown grace expired; preserving unfinished outcome');
      publish();
      process.exit(reason === 'sigint' ? 130 : reason === 'sigterm' ? 143 : 1);
    }, 30_000);
  };
  const onSigint = () => stop('sigint');
  const onSigterm = () => stop('sigterm');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    // Do not let an old completion marker survive a failed or partial run.
    fs.rmSync('total.txt', { force: true });
    publish();
    const argv = await yargs(hideBin(process.argv))
      .option('timeout', {
        describe: 'Stop scraping after this many milliseconds',
        type: 'number',
      })
      .option('retry-upstream', {
        describe: 'Retry upstream pauses within the scrape timeout',
        type: 'boolean',
        default: false,
      })
      .option('retry-not-before', {
        describe: 'Earliest upstream request time in Unix seconds',
        type: 'number',
        default: 0,
      })
      .exitProcess(false)
      .parse();
    const { timeout, retryUpstream, retryNotBefore } = argv;
    if (retryUpstream && timeout === undefined) {
      throw new Error('--retry-upstream requires --timeout');
    }
    if (!Number.isSafeInteger(retryNotBefore) || retryNotBefore < 0) {
      throw new Error('--retry-not-before must be a nonnegative integer');
    }
    if (timeout !== undefined) {
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new Error('--timeout must be a positive finite number');
      }
      timeoutTimer = setTimeout(() => stop('timeout'), timeout);
    }

    const signal = controller.signal;
    const deadline = Date.now() + (timeout ?? 0);
    outcome.database.before = await prisma.pixivArticle.count();
    if (retryNotBefore * 1000 > Date.now()) {
      outcome.retryNotBefore = retryNotBefore;
      // The original status may be unknown after restoring a checkpoint.
      recordScrapeFailure(outcome, 'network-error', undefined);
      publish();
      if (retryNotBefore * 1000 >= deadline) return;
      await waitUntil(retryNotBefore * 1000, signal);
      previousUpstreamStop = 'network-error';
      outcome.stopReason = 'running';
      delete outcome.error;
      delete outcome.retryNotBefore;
    }

    let backoff = INITIAL_UPSTREAM_BACKOFF_MS;
    let sitemapComplete = false;
    while (!signal.aborted) {
      const completedBefore =
        outcome.counts.successful + outcome.counts.notFound;
      const partsBefore = outcome.sitemapPartsCompleted ?? 0;
      try {
        signal.throwIfAborted();
        if (!sitemapComplete) {
          outcome.phase = 'sitemap';
          publish();
          await scrapeSitemap(
            signal,
            () => {
              outcome.sitemapPartsCompleted =
                (outcome.sitemapPartsCompleted ?? 0) + 1;
            },
            (error) => {
              outcome.sitemapPartsDeferred =
                (outcome.sitemapPartsDeferred ?? 0) + 1;
              recordScrapeFailure(outcome, failureStopReason(error), error);
            },
          );
          sitemapComplete = !outcome.error;
        }
        signal.throwIfAborted();
        outcome.phase = 'articles';
        publish();
        await scrapeAllIndividualArticles(outcome, signal, publish);
      } catch (error) {
        if (signal.aborted && error === signal.reason) throw error;
        recordScrapeFailure(outcome, failureStopReason(error), error);
        console.error(`Scrape failed: ${outcome.stopReason}`);
      }

      if (
        !retryUpstream ||
        signal.aborted ||
        !isUpstreamStop(outcome.stopReason)
      )
        break;
      if (
        outcome.counts.successful + outcome.counts.notFound > completedBefore ||
        (outcome.sitemapPartsCompleted ?? 0) > partsBefore
      ) {
        backoff = INITIAL_UPSTREAM_BACKOFF_MS;
      }
      const delay = Math.min(
        MAX_UPSTREAM_BACKOFF_MS,
        backoff * (1 + Math.random() * 0.2),
      );
      const retryAt = Math.max(
        Date.now() + delay,
        (outcome.retryNotBefore ?? 0) * 1000,
      );
      if (retryAt >= deadline) {
        outcome.retryNotBefore = Math.ceil(retryAt / 1000);
        break;
      }
      console.warn(
        `Upstream ${outcome.stopReason}; retrying at ${new Date(retryAt).toISOString()}.`,
      );
      publish();
      await waitUntil(retryAt, signal);
      previousUpstreamStop = outcome.stopReason;
      outcome.upstreamRetries = (outcome.upstreamRetries ?? 0) + 1;
      // Successful writes and confirmed deletions persist in SQLite. Failed and
      // skipped entries are counted again from the next pass's pending queue.
      outcome.counts.processed =
        outcome.counts.successful + outcome.counts.notFound;
      outcome.counts.total = outcome.counts.processed;
      outcome.counts.failed = 0;
      outcome.counts.skipped = 0;
      outcome.stopReason = 'running';
      delete outcome.error;
      delete outcome.retryNotBefore;
      backoff = Math.min(MAX_UPSTREAM_BACKOFF_MS, backoff * 2);
    }
  } catch (error) {
    if (!controller.signal.aborted || error !== controller.signal.reason) {
      recordScrapeFailure(outcome, failureStopReason(error), error);
      console.error(`Scrape failed: ${outcome.stopReason}`);
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    const retryAt = pendingRetryAfter(controller.signal);
    if (retryAt > 0) {
      outcome.retryNotBefore = Math.max(outcome.retryNotBefore ?? 0, retryAt);
      if (outcome.stopReason === 'timeout')
        recordScrapeFailure(outcome, 'network-error', undefined);
    }
    // Keep signal handlers active until cleanup/publication finishes.
    if (!forceExitTimer) {
      forceExitTimer = setTimeout(() => {
        outcome.finalized = false;
        if (outcome.stopReason === 'completed') {
          outcome.stopReason = 'cleanup-failed';
        }
        outcome.cleanupErrors.push('Finalization exceeded 30 seconds');
        publish();
        process.exit(1);
      }, 30_000);
    }
    const code = await finalizeOutcome(outcome, [
      {
        name: 'database count',
        run: async () => {
          outcome.database.after = await prisma.pixivArticle.count();
        },
      },
      {
        name: 'SQLite checkpoint',
        run: () => prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE)'),
      },
      { name: 'Prisma disconnect', run: () => prisma.$disconnect() },
      { name: 'fetch session close', run: closeSession },
    ]);
    clearTimeout(forceExitTimer);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (
      outcome.status === 'complete' &&
      outcome.finalized &&
      code === 0 &&
      outcome.database.after !== null
    ) {
      fs.writeFileSync('total.txt', String(outcome.database.after));
    }
    console.log(JSON.stringify(outcome));
    process.exit(code);
  }
}

// Importing Prisma in tests/helpers must not start a live scrape.
if (import.meta.main) {
  main().catch(() => {
    console.error('Scraper entrypoint failed');
    process.exit(1);
  });
}
