import { prisma } from '..';

type Queue = 'article' | 'sitemap';

export async function deferredItems(
  queue: Queue,
): Promise<Map<string, string>> {
  const prefix = `deferred:${queue}:`;
  const rows = await prisma.scrapeProgress.findMany({
    where: { category: { startsWith: prefix } },
    select: { category: true, newestScraped: true },
  });
  return new Map(
    rows.map(({ category, newestScraped }) => [
      category.slice(prefix.length),
      newestScraped,
    ]),
  );
}

export async function deferItem(queue: Queue, item: string): Promise<void> {
  const category = `deferred:${queue}:${item}`;
  const newestScraped = new Date().toISOString();
  await prisma.scrapeProgress.upsert({
    where: { category },
    create: { category, newestScraped },
    update: { newestScraped },
  });
}

export async function clearDeferredItem(
  queue: Queue,
  item: string,
): Promise<void> {
  await prisma.scrapeProgress.deleteMany({
    where: { category: `deferred:${queue}:${item}` },
  });
}
