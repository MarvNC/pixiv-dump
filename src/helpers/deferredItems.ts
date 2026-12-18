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

/**
 * Articles whose own URL is rejected by Pixiv's WAF while other articles are
 * served normally, keyed by the article revision (`lastScraped`) that was
 * rejected. A later sitemap revision is tried again.
 */
export function wafBlockedArticles(): Promise<Map<string, string>> {
  return markedItems('waf-blocked:article:');
}

export async function markWafBlockedArticle(
  tag_name: string,
  revision: string,
): Promise<void> {
  await markItem(`waf-blocked:article:${tag_name}`, revision);
}
