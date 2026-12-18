import { expect, test } from 'bun:test';
import { CloudflareError, FetchTimeoutError, HttpError } from '../fetch/errors';
import { recordFetchDiagnostic } from '../fetch/diagnostics';
import { withUpstreamRetry } from '../smoke/retry';

function harness(failures: unknown[]) {
  const waits: number[] = [];
  let calls = 0;
  const run = async () => {
    calls++;
    const failure = failures.shift();
    if (failure) throw failure;
    return 'article';
  };
  const wait = async (ms: number) => {
    waits.push(ms);
  };
  return { run, wait, waits, calls: () => calls };
}

function challengeTimeout() {
  const error = new FetchTimeoutError(true);
  recordFetchDiagnostic(
    error,
    'https://dic.pixiv.net/_api/get_article/x',
    'browser',
    { status: 403, contentType: 'text/html' },
    'header',
  );
  return error;
}

for (const [name, error] of [
  ['an exhausted challenge wait', challengeTimeout()],
  ['a Cloudflare challenge', new CloudflareError()],
  ['an access denial', new HttpError(403, 'Forbidden')],
] as const) {
  test(`the smoke retries once after ${name} with the slot backoff`, async () => {
    const h = harness([error]);
    expect(await withUpstreamRetry(h.run, { wait: h.wait })).toBe('article');
    expect(h.calls()).toBe(2);
    expect(h.waits).toEqual([120_000]);
  });
}

test('the smoke fails after its bounded attempts', async () => {
  const error = new CloudflareError();
  const h = harness([error, error, error]);
  await expect(withUpstreamRetry(h.run, { wait: h.wait })).rejects.toBe(error);
  expect(h.calls()).toBe(2);
});

for (const error of [
  new SyntaxError('bad json'),
  new HttpError(404, 'Not found'),
  new Error('unexpected'),
]) {
  test(`the smoke never retries ${error.name}: ${error.message}`, async () => {
    const h = harness([error]);
    await expect(withUpstreamRetry(h.run, { wait: h.wait })).rejects.toBe(
      error,
    );
    expect(h.calls()).toBe(1);
    expect(h.waits).toEqual([]);
  });
}

test('the smoke honours a short server cooldown but not one past the job', async () => {
  const short = harness([
    new HttpError(429, 'Too many', Math.ceil(Date.now() / 1000) + 200),
  ]);
  await withUpstreamRetry(short.run, { wait: short.wait });
  expect(short.waits[0]).toBeGreaterThan(190_000);

  const long = new HttpError(
    429,
    'Too many',
    Math.ceil(Date.now() / 1000) + 3600,
  );
  const h = harness([long]);
  await expect(withUpstreamRetry(h.run, { wait: h.wait })).rejects.toBe(long);
  expect(h.calls()).toBe(1);
});
