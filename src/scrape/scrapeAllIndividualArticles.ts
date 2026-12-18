import cliProgress from 'cli-progress';
import { prisma } from '..';
import { IGNORED_WAF_TAGS } from '../constants';
import { CloudflareError, HttpError } from '../fetch/errors';
import {
  clearDeferredItem,
  deferredItems,
  deferItem,
  clearQuarantine,
  isQuarantined,
  quarantineArticle,
  quarantinedArticles,
  type QuarantineReason,
} from '../helpers/deferredItems';
import {
  canDeferItem,
  failureStopReason,
  MAX_CONSECUTIVE_ITEM_FAILURES,
  recordArticle,
  recordScrapeFailure,
  type ScrapeOutcome,
} from '../helpers/scrapeOutcome';
import {
  scrapeSingleArticleInfo,
  isControlArticleServed,
  ArticleNotFoundError,
  ArticleSchemaError,
} from './scrapeSingleArticleInfo';

type PendingArticle = { tag_name: string; lastScraped: string | null };

/**
 * Failures that may belong to one article rather than to the client or API:
 * Pixiv's WAF rejects some tag names (for example sitemap vandalism containing
 * HTML or script) with a 403 or challenge that looks like a client block, and
 * one article's data can break a parser that handles every other article.
 * Only a control article being served normally confirms either case.
 */
function possibleItemFailure(error: unknown): QuarantineReason | null {
  if (error instanceof ArticleSchemaError || error instanceof SyntaxError)
    return 'schema';
  const reason = failureStopReason(error);
  if (
    (reason === 'access-denied' ||
      reason === 'cloudflare' ||
      reason === 'challenge-timeout') &&
    // A server cooldown applies to the client, not to one item.
    !(
      (error instanceof HttpError || error instanceof CloudflareError) &&
      error.retryNotBefore
    )
  )
    return 'waf';
  return null;
}

/**
 * Scrape all readings for articles that have not been scraped yet or have been updated since the last scrape.
 */
export async function scrapeAllIndividualArticles(
  outcome: ScrapeOutcome,
  signal: AbortSignal,
  onProgress: () => void = () => undefined,
): Promise<void> {
  signal.throwIfAborted();
  // Find articles that need individual scraping:
  // 1. Articles never scraped individually (lastScrapedArticle IS NULL) - prioritized first
  // 2. Articles updated since last individual scrape (lastScraped > lastScrapedArticle)
  // We need to use queryRaw because these fields are saved as strings of numbers.

  // Newly never-scraped articles (lastScrapedArticle IS NULL)
  const newlyNeverScrapedRows = await prisma.$queryRaw<PendingArticle[]>`
    SELECT tag_name, lastScraped
    FROM PixivArticle
    WHERE lastScrapedArticle IS NULL
    ORDER BY CAST(lastScraped as INTEGER) ASC
  `;

  // Updated articles (lastScrapedArticle IS NOT NULL and lastScraped > lastScrapedArticle)
  const updatedArticleRows = await prisma.$queryRaw<PendingArticle[]>`
    SELECT tag_name, lastScraped
    FROM PixivArticle
    WHERE lastScrapedArticle IS NOT NULL
      AND lastScraped IS NOT NULL
      AND lastScraped GLOB '[0-9]*'
      AND lastScrapedArticle GLOB '[0-9]*'
      AND CAST(lastScraped AS INTEGER) > CAST(lastScrapedArticle AS INTEGER)
    ORDER BY CAST(lastScraped AS INTEGER) ASC,
             tag_name
  `;

  signal.throwIfAborted();
  const quarantined = await quarantinedArticles();
  const now = Date.now();
  let quarantinedCount = 0;
  const isSelected = ({ tag_name, lastScraped }: PendingArticle) => {
    if (IGNORED_WAF_TAGS.has(tag_name)) return false;
    if (isQuarantined(quarantined.get(tag_name), lastScraped ?? '', now)) {
      quarantinedCount++;
      return false;
    }
    return true;
  };
  const newlyNeverScraped = newlyNeverScrapedRows.filter(isSelected);
  const updatedArticles = updatedArticleRows.filter(isSelected);
  outcome.articlesQuarantined = quarantinedCount;

  const deferred = await deferredItems('article');
  const articles = [...newlyNeverScraped, ...updatedArticles].sort(
    (left, right) =>
      (deferred.get(left.tag_name) ?? '').localeCompare(
        deferred.get(right.tag_name) ?? '',
      ),
  );
  const pendingCount = newlyNeverScrapedRows.length + updatedArticleRows.length;
  outcome.counts.total = outcome.counts.processed + pendingCount;
  recordArticle(outcome, 'skipped', pendingCount - articles.length);
  onProgress();

  console.log(
    `Scraping ${articles.length} individual articles (${newlyNeverScraped.length} newly added, ${updatedArticles.length} updated)`,
  );

  const showBar = Boolean(process.stdout.isTTY);
  const progressBar = new cliProgress.SingleBar(
    {
      format:
        'Progress [{bar}] {percentage}% | ETA: {eta}s | {value}/{total} Articles',
      barCompleteChar: '\u2588',
      barIncompleteChar: '\u2591',
      hideCursor: true,
    },
    cliProgress.Presets.shades_classic,
  );
  if (showBar) {
    progressBar.start(articles.length, 0);
  }

  let progressBarIndex = 0;
  let consecutiveFailures = 0;
  try {
    while (progressBarIndex < articles.length) {
      signal.throwIfAborted();
      const { tag_name, lastScraped } = articles[progressBarIndex];
      let fetched = false;
      let itemFailure: QuarantineReason | null = null;
      try {
        const scraped = await scrapeSingleArticleInfo(tag_name, signal);
        fetched = true;
        signal.throwIfAborted();
        await prisma.pixivArticle.update({
          where: { tag_name },
          data: {
            lastScrapedArticle: Date.now().toString(),
            reading: scraped.reading,
            header: JSON.stringify(scraped.header),
            mainText: scraped.mainText,
            summary: scraped.summary,
            parent: scraped.parent,
            related_tags: JSON.stringify(scraped.related_tags),
            main_illst_url: scraped.main_illst_url,
            ...(scraped.view_count !== undefined
              ? { view_count: scraped.view_count }
              : {}),
            ...(scraped.illust_count !== undefined
              ? { illust_count: scraped.illust_count }
              : {}),
            ...(scraped.check_count !== undefined
              ? { check_count: scraped.check_count }
              : {}),
            ...(scraped.updated_at ? { updated_at: scraped.updated_at } : {}),
          },
        });
        if (deferred.has(tag_name))
          await clearDeferredItem('article', tag_name);
        if (quarantined.has(tag_name)) await clearQuarantine(tag_name);
        recordArticle(outcome, 'successful');
        consecutiveFailures = 0;
      } catch (error) {
        // Cancellation must not hide an independent parser/database failure that
        // finished after the timeout. Only our exact abort reason is benign.
        if (signal.aborted && error === signal.reason) throw error;
        if (error instanceof ArticleNotFoundError) {
          signal.throwIfAborted();
          console.log(`Article not found, removing from database: ${tag_name}`);
          try {
            await prisma.pixivArticle.delete({ where: { tag_name } });
            if (deferred.has(tag_name))
              await clearDeferredItem('article', tag_name);
            recordArticle(outcome, 'notFound');
            consecutiveFailures = 0;
          } catch (deleteError) {
            recordArticle(outcome, 'failed');
            recordScrapeFailure(outcome, 'fatal-error', deleteError);
            onProgress();
            return;
          }
        } else if (
          !fetched &&
          (itemFailure = possibleItemFailure(error)) &&
          (await isControlArticleServed(signal))
        ) {
          signal.throwIfAborted();
          console.warn(
            `Article quarantined (${itemFailure}) while a control article is served; retrying when it changes: ${tag_name}`,
          );
          await quarantineArticle(tag_name, lastScraped ?? '', itemFailure);
          if (deferred.has(tag_name))
            await clearDeferredItem('article', tag_name);
          recordArticle(outcome, 'skipped');
          outcome.articlesQuarantined = (outcome.articlesQuarantined ?? 0) + 1;
          consecutiveFailures = 0;
        } else {
          recordArticle(outcome, 'failed');
          recordScrapeFailure(
            outcome,
            fetched ? 'fatal-error' : failureStopReason(error),
            error,
          );
          const defer = !fetched && canDeferItem(error);
          if (defer) await deferItem('article', tag_name);
          if (
            !defer ||
            ++consecutiveFailures >= MAX_CONSECUTIVE_ITEM_FAILURES
          ) {
            console.error(`Article scrape stopped: ${outcome.stopReason}`);
            onProgress();
            return;
          }
          console.warn(`Article deferred: ${outcome.stopReason}`);
        }
      }
      onProgress();
      progressBarIndex++;
      if (showBar) {
        progressBar.update(progressBarIndex);
      }
      if (progressBarIndex % 10 === 0) {
        console.log(
          `Processed ${progressBarIndex}/${articles.length} articles`,
        );
      }
    }
    signal.throwIfAborted();
    if (!outcome.error) outcome.stopReason = 'completed';
    onProgress();
  } finally {
    if (showBar) progressBar.stop();
  }
}
