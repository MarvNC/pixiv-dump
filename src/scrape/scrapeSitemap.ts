import { prisma } from '..';
import {
  IGNORED_WAF_TAGS,
  SITEMAP_INDEX_URL,
  SITEMAP_PROGRESS_CATEGORY,
} from '../constants';
import { fetchURL } from '../fetch/fetchURL';
import {
  clearDeferredItem,
  deferredItems,
  deferItem,
} from '../helpers/deferredItems';
import {
  canDeferItem,
  MAX_CONSECUTIVE_ITEM_FAILURES,
} from '../helpers/scrapeOutcome';
import {
  getCategoryScraped,
  updateCategoryScraped,
} from '../helpers/lastScrapedHandler';
import {
  isJapaneseSitemapPart,
  lastmodToEpochMs,
  lastmodToUpdatedAt,
  parseSitemapIndex,
  parseUrlset,
  tagNameFromArticleUrl,
} from '../helpers/sitemap';

const UPSERT_BATCH_SIZE = 50;
const PART_PROGRESS_PREFIX = `${SITEMAP_PROGRESS_CATEGORY}:part:`;
const PART_PROGRESS_INITIALIZED = `${PART_PROGRESS_PREFIX}initialized`;

export async function scrapeSitemap(
  signal?: AbortSignal,
  onPartComplete: () => void = () => undefined,
  onPartDeferred?: (error: unknown) => void,
) {
  signal?.throwIfAborted();
  const removed = await prisma.pixivArticle.deleteMany({
    where: { tag_name: { in: [...IGNORED_WAF_TAGS] } },
  });
  if (removed.count > 0) {
    console.log(`Removed ${removed.count} known WAF sitemap entries`);
  }

  signal?.throwIfAborted();
  const { data } = await fetchURL(SITEMAP_INDEX_URL, { signal });
  signal?.throwIfAborted();

  const entries = parseSitemapIndex(data)
    .filter((part) => isJapaneseSitemapPart(part.loc))
    .sort((a, b) => Date.parse(a.lastmod) - Date.parse(b.lastmod));
  const parts = [
    ...new Map(entries.map((part) => [part.loc, part])).values(),
  ].sort((a, b) => Date.parse(b.lastmod) - Date.parse(a.lastmod));
  const previous = new Map(
    (
      await prisma.scrapeProgress.findMany({
        where: { category: { startsWith: PART_PROGRESS_PREFIX } },
      })
    ).map(({ category, newestScraped }) => [category, newestScraped]),
  );
  if (parts.length > 0 && !previous.has(PART_PROGRESS_INITIALIZED)) {
    const legacy = await getCategoryScraped({
      category: SITEMAP_PROGRESS_CATEGORY,
      sort: 'newest',
    });
    const baseline = parts.filter(
      (part) => Date.parse(part.lastmod) <= Date.parse(legacy),
    );
    for (const part of baseline)
      previous.set(PART_PROGRESS_PREFIX + part.loc, part.lastmod);
    previous.set(PART_PROGRESS_INITIALIZED, legacy);
    signal?.throwIfAborted();
    await prisma.$executeRaw`
      INSERT OR IGNORE INTO scrapeProgress (category, newestScraped)
      SELECT key, value FROM json_each(${JSON.stringify(Object.fromEntries(previous))})
    `;
  }
  const deferredParts = await deferredItems('sitemap');
  const dueParts = parts
    .filter((part) => {
      const version = previous.get(PART_PROGRESS_PREFIX + part.loc);
      return (
        version === undefined || Date.parse(part.lastmod) > Date.parse(version)
      );
    })
    .sort((left, right) =>
      (deferredParts.get(left.loc) ?? '').localeCompare(
        deferredParts.get(right.loc) ?? '',
      ),
    );

  console.log(`Sitemap: ${dueParts.length}/${parts.length} parts to scrape`);

  let partIndex = 0;
  let consecutiveFailures = 0;
  let deferred = false;
  for (const part of dueParts) {
    partIndex++;
    signal?.throwIfAborted();
    let data: unknown;
    try {
      ({ data } = await fetchURL(part.loc, { signal }));
    } catch (error) {
      if (signal?.aborted || !onPartDeferred || !canDeferItem(error))
        throw error;
      await deferItem('sitemap', part.loc);
      if (++consecutiveFailures >= MAX_CONSECUTIVE_ITEM_FAILURES) throw error;
      deferred = true;
      onPartDeferred(error);
      console.warn(`Sitemap part deferred (${partIndex}/${dueParts.length}).`);
      continue;
    }
    const upserted = await scrapeSitemapPart(data, signal);
    consecutiveFailures = 0;
    signal?.throwIfAborted();
    const category = PART_PROGRESS_PREFIX + part.loc;
    await prisma.scrapeProgress.upsert({
      where: { category },
      create: { category, newestScraped: part.lastmod },
      update: { newestScraped: part.lastmod },
    });
    if (deferredParts.has(part.loc))
      await clearDeferredItem('sitemap', part.loc);
    onPartComplete();
    console.log(
      `Sitemap: ${part.loc} ${partIndex}/${dueParts.length} (${upserted} upserted)`,
    );
  }

  signal?.throwIfAborted();
  if (parts.length > 0 && !deferred) {
    await updateCategoryScraped({
      category: SITEMAP_PROGRESS_CATEGORY,
      date: parts[0].lastmod,
      sort: 'newest',
    });
  }
}

async function scrapeSitemapPart(
  data: unknown,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();

  const articles: {
    tag_name: string;
    updated_at: string;
    lastScraped: string;
  }[] = [];
  for (const url of parseUrlset(data)) {
    const tag_name = tagNameFromArticleUrl(url.loc);
    if (!tag_name || IGNORED_WAF_TAGS.has(tag_name)) {
      if (tag_name && IGNORED_WAF_TAGS.has(tag_name)) {
        console.log(
          `Ignoring known WAF sitemap entry: ${JSON.stringify(tag_name)}`,
        );
      }
      continue;
    }
    articles.push({
      tag_name,
      updated_at: lastmodToUpdatedAt(url.lastmod),
      lastScraped: lastmodToEpochMs(url.lastmod).toString(),
    });
  }

  for (const batch of chunk(articles, UPSERT_BATCH_SIZE)) {
    signal?.throwIfAborted();
    await upsertArticleBatch(batch);
  }
  return articles.length;
}

async function upsertArticleBatch(
  batch: { tag_name: string; updated_at: string; lastScraped: string }[],
) {
  if (batch.length === 0) {
    return;
  }
  const placeholders = batch.map(() => '(?,?,?,?,?,?,?,?,?)').join(',');
  const values = batch.flatMap((article) => [
    article.tag_name,
    '',
    article.updated_at,
    '',
    0,
    0,
    0,
    '[]',
    article.lastScraped,
  ]);
  await prisma.$executeRawUnsafe(
    `INSERT INTO PixivArticle (tag_name, summary, updated_at, main_illst_url, view_count, illust_count, check_count, related_tags, lastScraped)
     VALUES ${placeholders}
     ON CONFLICT(tag_name) DO UPDATE SET
       updated_at = excluded.updated_at,
       lastScraped = excluded.lastScraped
     WHERE PixivArticle.lastScrapedArticle IS NULL
        OR CAST(PixivArticle.lastScrapedArticle AS INTEGER) < CAST(excluded.lastScraped AS INTEGER)`,
    ...values,
  );
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}
