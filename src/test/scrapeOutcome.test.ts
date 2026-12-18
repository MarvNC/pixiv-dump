import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  createScrapeOutcome,
  finalizeOutcome,
  outcomeExitCode,
  publishOutcome,
  recordArticle,
  updateOutcomeStatus,
  type StopReason,
} from '../helpers/scrapeOutcome';

function completeOutcome() {
  const outcome = createScrapeOutcome();
  outcome.counts.total = 3;
  recordArticle(outcome, 'successful');
  recordArticle(outcome, 'notFound');
  recordArticle(outcome, 'skipped');
  outcome.stopReason = 'completed';
  outcome.finalized = true;
  outcome.database = { before: 10, after: 9 };
  updateOutcomeStatus(outcome);
  return outcome;
}

test('complete includes benign missing/ignored articles, never failed articles', () => {
  const outcome = completeOutcome();
  expect(outcome.status).toBe('complete');
  outcome.counts.total++;
  recordArticle(outcome, 'failed');
  expect(outcome.status).toBe('partial');
  outcome.stopReason = 'fatal-error';
  expect(outcomeExitCode(outcome)).toBe(1);
});

test('all cleanup steps run and publish even after database and browser failures', async () => {
  const outcome = completeOutcome();
  const events: string[] = [];
  const code = await finalizeOutcome(
    outcome,
    ['checkpoint', 'disconnect', 'close browser'].map((name) => ({
      name,
      run: async () => {
        events.push(name);
        if (name !== 'disconnect') throw new Error('secret URL?token=private');
      },
    })),
    (report) => {
      events.push('publish');
      expect(report.finalized).toBe(true);
      expect(report.status).toBe('partial');
      expect(JSON.stringify(report)).not.toContain('private');
    },
  );
  expect(events).toEqual([
    'checkpoint',
    'disconnect',
    'close browser',
    'publish',
  ]);
  expect(code).toBe(1);
  expect(outcome.stopReason).toBe('cleanup-failed');
});

test('outcome publication failure cannot produce a successful exit', async () => {
  expect(
    await finalizeOutcome(completeOutcome(), [], () => {
      throw new Error('disk full');
    }),
  ).toBe(1);
});

test('atomic publication replaces an earlier report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pixiv-outcome-'));
  try {
    const path = join(dir, 'outcome.json');
    publishOutcome(createScrapeOutcome(), path);
    publishOutcome(completeOutcome(), path);
    expect(JSON.parse(readFileSync(path, 'utf8')).status).toBe('complete');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const guard = resolve('.github/scripts/publish-scrape-outcome.py');
async function workflowReport(
  report: unknown,
  env: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'pixiv-workflow-'));
  try {
    if (report !== undefined) {
      writeFileSync(join(dir, 'scrape-outcome.json'), JSON.stringify(report));
    }
    const child = Bun.spawn(['python3', guard], {
      cwd: dir,
      env: {
        ...process.env,
        SCRAPE_RESULT: 'success',
        CHECKPOINT_RESULT: 'success',
        PREVIOUS_DB_RESULT: 'success',
        BUDGET_ENOUGH: 'true',
        GITHUB_OUTPUT: join(dir, 'outputs'),
        GITHUB_STEP_SUMMARY: join(dir, 'summary'),
        ...env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(await child.exited).toBe(0);
    return {
      report: JSON.parse(
        readFileSync(join(dir, 'scrape-outcome.json'), 'utf8'),
      ),
      summary: readFileSync(join(dir, 'summary'), 'utf8'),
      outputs: readFileSync(join(dir, 'outputs'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('workflow release guard accepts completed useful work and reports counts', async () => {
  const result = await workflowReport(completeOutcome());
  expect(result.outputs).toContain('release_eligible=true');
  expect(result.summary).toContain('Processed: 3/3');
  expect(result.outputs).toContain('complete=true');
});

test('a blocked production run saves its progress and a healthy resumed no-op can release it', async () => {
  const outcome = completeOutcome();
  outcome.counts.total++;
  recordArticle(outcome, 'failed');
  outcome.stopReason = 'access-denied';
  outcome.error = 'access-denied';
  updateOutcomeStatus(outcome);
  const blocked = await workflowReport(outcome, {
    PRODUCTION_CHECKPOINT: 'true',
    BASE_ASSET_ID: '100',
    GITHUB_RUN_ID: '200',
    GITHUB_RUN_ATTEMPT: '1',
  });
  expect(blocked.report.workflow.releaseEligible).toBe(false);
  expect(blocked.outputs).toContain('resumable=true');
  expect(blocked.report.resume).toEqual({
    baseAssetId: 100,
    runId: 200,
    runAttempt: 1,
    articleWrites: 1,
    stalledRuns: 0,
    retryNotBefore: 0,
  });
  const resumed = createScrapeOutcome();
  resumed.stopReason = 'completed';
  resumed.finalized = true;
  resumed.database = { before: 9, after: 9 };
  updateOutcomeStatus(resumed);
  const complete = await workflowReport(resumed, {
    CHECKPOINT_ARTICLE_WRITES: String(blocked.report.resume.articleWrites),
  });
  expect(complete.report.workflow.complete).toBe(true);
  expect(complete.report.workflow.releaseEligible).toBe(true);
  expect(complete.report.workflow.articleWritesSinceRelease).toBe(1);
});

test('checkpoint restore tries an older valid run after rejecting a mismatched database', async () => {
  const script = `
import json, sqlite3, sys
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0, sys.argv[1])
import scrape_checkpoint as checkpoint

def api(endpoint, *args):
    if endpoint.endswith('/runs'):
        return {'workflow_runs': [
            {'id': run_id, 'run_attempt': 1, 'run_started_at': str(run_id), 'event': 'schedule'}
            for run_id in (200, 201, 202)]}
    return {'artifacts': [{'name': name, 'expired': False} for name in ('db-1', 'scrape-outcome-1')]}

def download(repo, run_id, name, directory):
    if name == 'db-1':
        db = sqlite3.connect(directory / 'pixiv.db')
        db.executescript("CREATE TABLE PixivArticle (tag_name TEXT); INSERT INTO PixivArticle VALUES ('ok');")
        db.close()
    else:
        report = {
            'workflow': {'reportValid': True, 'scrape': 'success', 'previousDatabase': 'success', 'checkpoint': 'success'},
            'finalized': True, 'stopReason': 'access-denied', 'cleanupErrors': [],
            'database': {'before': 1, 'after': 2 if run_id == 201 else 1},
            'resume': {'baseAssetId': 999 if run_id == 202 else 100, 'runId': run_id, 'runAttempt': 1,
                       'articleWrites': 1, 'stalledRuns': 0, 'retryNotBefore': 0},
        }
        (directory / 'scrape-outcome.json').write_text(json.dumps(report))

checkpoint.api = api
checkpoint.download_artifact = download
with TemporaryDirectory() as temp:
    dest = Path(temp) / 'pixiv.db'
    state = checkpoint.find_checkpoint('owner/repo', 'master', 203, {'id': 100, 'updated_at': 'old'}, dest)
    assert state['runId'] == 200
    assert checkpoint.verify_db(dest, 1)
`;
  const child = Bun.spawn(
    ['python3', '-B', '-c', script, resolve('.github/scripts')],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${stdout}\n${stderr}`);
});

for (const kind of [
  'missing',
  'invalid',
  'failed',
  'unfinished',
  'checkpoint-failed',
  'process-failed',
  'empty-db',
  'signal',
] as const) {
  test(`workflow release guard rejects ${kind} and still publishes a summary`, async () => {
    const report = completeOutcome();
    if (kind === 'failed') {
      report.counts.successful = 0;
      report.counts.failed++;
    }
    if (kind === 'unfinished') report.finalized = false;
    if (kind === 'empty-db') report.database.after = 0;
    if (kind === 'signal') report.stopReason = 'sigterm';
    const result = await workflowReport(
      kind === 'missing'
        ? undefined
        : kind === 'invalid'
          ? { counts: null }
          : report,
      kind === 'checkpoint-failed'
        ? { CHECKPOINT_RESULT: 'failure' }
        : kind === 'process-failed'
          ? { SCRAPE_RESULT: 'failure' }
          : {},
    );
    expect(result.outputs).toContain('release_eligible=false');
    expect(result.summary).toContain('Release eligible: **false**');
    expect(result.outputs).toContain('complete=false');
  });
}

for (const empty of [true, false]) {
  test(`healthy ${empty ? 'empty' : 'benign-only'} queue passes completion without a release`, async () => {
    const report = completeOutcome();
    if (empty) {
      report.counts = {
        total: 0,
        processed: 0,
        successful: 0,
        failed: 0,
        notFound: 0,
        skipped: 0,
      };
    } else {
      report.counts.successful = 0;
      report.counts.skipped++;
    }
    const result = await workflowReport(report);
    expect(result.outputs).toContain('complete=true');
    expect(result.outputs).toContain('release_eligible=false');
    expect(result.report.workflow.complete).toBe(true);
    expect(result.report.workflow.releaseEligible).toBe(false);
  });
}

for (const failure of [
  'setup',
  'checkpoint',
  'process',
  'cleanup',
  'unfinished',
  'error',
  'empty-db',
  'malformed',
] as const) {
  test(`empty queue cannot hide ${failure} failure`, async () => {
    const report = completeOutcome();
    report.counts = {
      total: 0,
      processed: 0,
      successful: 0,
      failed: 0,
      notFound: 0,
      skipped: 0,
    };
    if (failure === 'cleanup') report.cleanupErrors.push('cleanup failed');
    if (failure === 'unfinished') report.finalized = false;
    if (failure === 'error') report.error = 'fatal-error';
    if (failure === 'empty-db') report.database.before = 0;
    if (failure === 'malformed') report.counts.processed = 1;
    const env: Record<string, string> =
      failure === 'setup'
        ? { PREVIOUS_DB_RESULT: 'failure' }
        : failure === 'checkpoint'
          ? { CHECKPOINT_RESULT: 'failure' }
          : failure === 'process'
            ? { SCRAPE_RESULT: 'failure' }
            : {};
    const result = await workflowReport(report, env);
    expect(result.outputs).toContain('complete=false');
    expect(result.outputs).toContain('release_eligible=false');
  });
}

test('empty timed partial remains incomplete and ineligible for release', async () => {
  const report = completeOutcome();
  report.counts = {
    total: 1,
    processed: 0,
    successful: 0,
    failed: 0,
    notFound: 0,
    skipped: 0,
  };
  report.status = 'partial';
  report.stopReason = 'timeout';
  const result = await workflowReport(report);
  expect(result.outputs).toContain('complete=false');
  expect(result.outputs).toContain('release_eligible=false');
});

test('a clean timed partial scrape can release useful work, never an unfinished one', async () => {
  const report = completeOutcome();
  report.counts.total += 10;
  report.status = 'partial';
  report.stopReason = 'timeout';
  expect((await workflowReport(report)).outputs).toContain(
    'release_eligible=true',
  );
  expect((await workflowReport(report)).outputs).toContain('complete=false');
  report.finalized = false;
  expect((await workflowReport(report)).outputs).toContain(
    'release_eligible=false',
  );
});

test('skipped run gets an explicit budget/setup reason with no report', async () => {
  expect(
    (
      await workflowReport(undefined, {
        SCRAPE_RESULT: 'skipped',
        BUDGET_ENOUGH: 'false',
      })
    ).report.stopReason,
  ).toBe('insufficient-budget');
  expect(
    (
      await workflowReport(undefined, {
        SCRAPE_RESULT: 'skipped',
        BUDGET_ENOUGH: '',
      })
    ).report.stopReason,
  ).toBe('setup-failed');
});

for (const kind of [
  'missing-db-fields',
  'contradictory-status',
  'fatal-then-timeout',
] as const) {
  test(`malformed ${kind} is fail-closed without losing workflow summary`, async () => {
    const report = completeOutcome();
    const invalid =
      kind === 'missing-db-fields'
        ? { ...report, database: {} }
        : kind === 'contradictory-status'
          ? { ...report, stopReason: 'fatal-error' }
          : {
              ...report,
              status: 'partial',
              stopReason: 'timeout',
              error: 'fatal-error',
            };
    const result = await workflowReport(invalid);
    expect(result.outputs).toContain('release_eligible=false');
    expect(result.summary).toContain('Scrape outcome:');
  });
}

for (const invalid of [
  null,
  [],
  'invalid',
  { stopReason: [] },
  { stopReason: {} },
  { counts: [] },
  { database: [] },
]) {
  test(`malformed scalar/collection report publishes a fallback: ${JSON.stringify(invalid)}`, async () => {
    const result = await workflowReport(
      invalid && typeof invalid === 'object' && !Array.isArray(invalid)
        ? { ...completeOutcome(), ...invalid }
        : invalid,
    );
    expect(result.report.workflow.reportValid).toBe(false);
    expect(result.outputs).toContain('release_eligible=false');
  });
}

test('a late timeout cannot hide a previously recorded fatal error', () => {
  const outcome = completeOutcome();
  outcome.error = 'fatal-error';
  outcome.stopReason = 'timeout';
  expect(outcomeExitCode(outcome)).toBe(1);
});

function blockedOutcome(stopReason: StopReason = 'access-denied') {
  const outcome = completeOutcome();
  outcome.counts.total++;
  recordArticle(outcome, 'failed');
  outcome.stopReason = stopReason;
  outcome.error = stopReason;
  updateOutcomeStatus(outcome);
  return outcome;
}

const hoursAgo = (hours: number) =>
  new Date(Date.now() - hours * 3_600_000).toISOString();

for (const stopReason of [
  'access-denied',
  'cloudflare',
  'challenge-timeout',
  'rate-limit',
  'network-error',
] as const) {
  test(`a verified ${stopReason} stop publishes its progress once the release is stale`, async () => {
    const result = await workflowReport(blockedOutcome(stopReason), {
      BASE_ASSET_UPDATED_AT: hoursAgo(49),
    });
    expect(result.report.workflow.releaseEligible).toBe(true);
    expect(result.report.workflow.staleReleaseFallback).toBe(true);
    expect(result.report.workflow.complete).toBe(false);
    expect(result.summary).toContain('stale-release fallback');
  });
}

test('a blocked run waits for a complete run while the release is fresh', async () => {
  for (const env of [
    { BASE_ASSET_UPDATED_AT: hoursAgo(47) } as Record<string, string>,
    { BASE_ASSET_UPDATED_AT: 'not-a-date' },
    {},
  ]) {
    const result = await workflowReport(blockedOutcome(), env);
    expect(result.report.workflow.releaseEligible).toBe(false);
    expect(result.report.workflow.staleReleaseFallback).toBe(false);
  }
});

test('the stale-release fallback never publishes unverified, fatal or useless runs', async () => {
  const stale = { BASE_ASSET_UPDATED_AT: hoursAgo(100) };
  const cases: Array<[unknown, Record<string, string>]> = [
    [blockedOutcome(), { ...stale, CHECKPOINT_RESULT: 'failure' }],
    [blockedOutcome(), { ...stale, PREVIOUS_DB_RESULT: 'failure' }],
    [blockedOutcome(), { ...stale, SCRAPE_RESULT: 'failure' }],
    [{ ...blockedOutcome(), finalized: false }, stale],
    [{ ...blockedOutcome(), cleanupErrors: ['database count failed'] }, stale],
    [{ ...blockedOutcome(), error: 'fatal-error' }, stale],
    [
      {
        ...blockedOutcome(),
        counts: {
          total: 1,
          processed: 1,
          successful: 0,
          failed: 1,
          notFound: 0,
          skipped: 0,
        },
      },
      stale,
    ],
  ];
  for (const [report, env] of cases) {
    const result = await workflowReport(report, env);
    expect(result.report.workflow.releaseEligible).toBe(false);
  }
  const fatal = blockedOutcome();
  fatal.stopReason = 'fatal-error';
  fatal.error = 'fatal-error';
  updateOutcomeStatus(fatal);
  const result = await workflowReport(fatal, stale);
  expect(result.report.workflow.releaseEligible).toBe(false);
});

test('a normal release is not labelled as a fallback, and quarantine is reported', async () => {
  const outcome = completeOutcome();
  outcome.articlesQuarantined = 3;
  const result = await workflowReport(outcome, {
    BASE_ASSET_UPDATED_AT: hoursAgo(100),
  });
  expect(result.report.workflow.releaseEligible).toBe(true);
  expect(result.report.workflow.staleReleaseFallback).toBe(false);
  expect(result.summary).toContain('quarantined: 3');
});
