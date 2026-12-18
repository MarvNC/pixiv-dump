export const PIXIV_BASE_URL = 'https://dic.pixiv.net/';
export const DATE_MAX_FUTURE = '9999-12-31 23:59:59';
export const DATE_MIN_PAST = '2000-01-01 00:00:00';
export const DEFAULT_LAST_SCRAPED = DATE_MIN_PAST;
export const DEFAULT_OLDEST_SCRAPED = DATE_MAX_FUTURE;
export const OLDEST_SCRAPED_REACHED = 'OLDEST_SCRAPED_REACHED';
// Leave a quiet interval between serialized requests, including article APIs.
export const FETCH_DELAY_MS = 1000;
export const SITEMAP_INDEX_URL = `${PIXIV_BASE_URL}sitemap.xml`;
export const SITEMAP_PROGRESS_CATEGORY = 'sitemap';
export const PIXIV_API_BASE_URL = `${PIXIV_BASE_URL}_api`;

// Pixiv's WAF challenges these known vandalism entries from the sitemap. They
// are skipped without a request. Unlisted entries like them are detected and
// quarantined at scrape time (see scrapeAllIndividualArticles), so this list is
// an optimization, not a requirement for scrapes to complete.
export const IGNORED_WAF_TAGS = new Set([
  '..',
  '</title><svg onload=alert();>',
  `'"><script>alert(1)</script>`,
  'I24339Q"><svg/onload=alert(4)>x',
  // Confirmed 2026-12-18: each returns Pixiv's 403 WAF page.
  'T</script><img src=x onerror=window.__pwn=1>179681',
  'T<!--<script>--><img src=x onerror=window.__pwn=1>179681',
  'T\\u003c/script\\u003e179681',
  'T"\\u003cscript\\u003ealert(1)\\u003c/script\\u003e179681',
  'TG179682</script><img src=x onerror=window.__pwn=1>',
  'TH179682"><svg onload=window.__pwn=2>',
  'QT179682" onmouseover="window.__pwn=7',
  "QU179682' onfocus='window.__pwn=8",
  '<img src=x onerror=alert(1)>',
  '<svg onload=alert(2)>',
]);
