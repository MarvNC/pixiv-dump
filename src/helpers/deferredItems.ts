import { prisma } from '..';

type Queue = 'article' | 'sitemap';

async function markedItems(prefix: string): Promise<Map<string, string>> {
  const rows = await prisma.scrapeProgress.findMany({
    where: { category: { startsWith: prefix } },
    select: { category: true, newestScraped: true },
  });
  return new Map(
    rows
      .filter(({ category }) => category.startsWith(prefix))
      .map(({ category, newestScraped }) => [
        category.slice(prefix.length),
        newestScraped,
      ]),
  );
}

async function markItem(category: string, newestScraped: string) {
  await prisma.scrapeProgress.upsert({
    where: { category },
    create: { category, newestScraped },
    update: { newestScraped },
  });
}

export function deferredItems(queue: Queue): Promise<Map<string, string>> {
  return markedItems(`deferred:${queue}:`);
}

export async function deferItem(queue: Queue, item: string): Promise<void> {
  await markItem(`deferred:${queue}:${item}`, new Date().toISOString());
}

export async function clearDeferredItem(
  queue: Queue,
  item: string,
): Promise<void> {
  await prisma.scrapeProgress.deleteMany({
    where: { category: `deferred:${queue}:${item}` },
  });
}

export type QuarantineReason = 'waf' | 'schema';

export type Quarantine = {
  /** The article revision (`lastScraped`) that failed. */
  revision: string;
  /** When the failure was confirmed (ISO 8601). */
  at: string;
  reason: QuarantineReason;
};

// Re-check even an unchanged article occasionally, so a misclassified item or a
// relaxed upstream rule cannot hide an article indefinitely.
export const QUARANTINE_RECHECK_MS = 7 * 24 * 60 * 60_000;

const QUARANTINE_PREFIX = 'quarantine:article:';

/**
 * Articles that failed on their own while an ordinary control article was
 * served and parsed normally: a WAF rule matching the tag name (for example
 * sitemap vandalism containing HTML or script), or a response only that
 * article's data breaks.
 */
export async function quarantinedArticles(): Promise<Map<string, Quarantine>> {
  const quarantined = new Map<string, Quarantine>();
  for (const [tag, value] of await markedItems(QUARANTINE_PREFIX)) {
    try {
      const entry = JSON.parse(value) as Partial<Quarantine>;
      if (
        typeof entry.revision === 'string' &&
        typeof entry.at === 'string' &&
        (entry.reason === 'waf' || entry.reason === 'schema')
      )
        quarantined.set(tag, entry as Quarantine);
    } catch {
      // An unreadable entry is treated as absent; the article is retried.
    }
  }
  return quarantined;
}

export function isQuarantined(
  entry: Quarantine | undefined,
  revision: string,
  now = Date.now(),
): boolean {
  if (!entry || entry.revision !== revision) return false;
  const age = now - Date.parse(entry.at);
  return age >= 0 && age < QUARANTINE_RECHECK_MS;
}

export async function quarantineArticle(
  tag_name: string,
  revision: string,
  reason: QuarantineReason,
): Promise<void> {
  const entry: Quarantine = { revision, at: new Date().toISOString(), reason };
  await markItem(`${QUARANTINE_PREFIX}${tag_name}`, JSON.stringify(entry));
}

export async function clearQuarantine(tag_name: string): Promise<void> {
  await prisma.scrapeProgress.deleteMany({
    where: { category: `${QUARANTINE_PREFIX}${tag_name}` },
  });
}
