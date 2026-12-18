"""Always-run reporting and fail-closed release guard (stdlib only)."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path

from scrape_checkpoint import UPSTREAM_STOPS, resumable_report


COUNT_KEYS = ('total', 'processed', 'successful', 'failed', 'notFound', 'skipped')
REASONS = {
    'running', 'completed', 'cloudflare', 'challenge-timeout', 'access-denied',
    'rate-limit', 'network-error',
    'fatal-error', 'timeout', 'sigint', 'sigterm', 'cleanup-failed',
}
BLOCKED_STOPS = UPSTREAM_STOPS - {'network-error'}
# Once the published archive is this old, a verified run that stopped upstream
# may publish its committed progress instead of waiting for a complete run.
STALE_RELEASE_HOURS = 48


def valid_report(report):
    if not isinstance(report, dict):
        return False
    counts = report.get('counts', {})
    database = report.get('database', {})
    return (
        type(report.get('schemaVersion')) is int and report['schemaVersion'] == 1
        and report.get('status') in ('complete', 'partial', 'blocked')
        and isinstance(report.get('stopReason'), str)
        and report['stopReason'] in REASONS
        and type(report.get('finalized')) is bool
        and isinstance(report.get('cleanupErrors'), list)
        and isinstance(counts, dict)
        and all(type(counts.get(key)) is int and counts[key] >= 0 for key in COUNT_KEYS)
        and counts['processed'] == sum(counts[key] for key in COUNT_KEYS[2:])
        and counts['processed'] <= counts['total']
        and (report['status'] != 'complete' or (
            report['stopReason'] == 'completed' and counts['failed'] == 0
            and counts['processed'] == counts['total']))
        and (report['status'] != 'blocked' or report['stopReason'] in BLOCKED_STOPS)
        and (report['stopReason'] != 'completed' or report['status'] == 'complete')
        and (not report['finalized'] or report['stopReason'] != 'running')
        and isinstance(database, dict)
        and all(key in database and (database[key] is None or type(database[key]) is int
                and database[key] >= 0) for key in ('before', 'after'))
        and all(type(report.get(key, 0)) is int and 0 <= report.get(key, 0) <= 2**53 - 1
                for key in ('retryNotBefore', 'sitemapPartsCompleted', 'sitemapPartsDeferred',
                            'upstreamRetries', 'articlesQuarantined'))
    )


def evaluate(report, scrape, checkpoint, previous, budget, inherited_writes=0, cooldown=False,
             release_age_hours=None):
    valid = valid_report(report)
    if not valid:
        report = {
            'schemaVersion': 1, 'status': 'partial', 'finalized': False,
            'stopReason': 'missing-or-invalid-report',
            'counts': dict.fromkeys(COUNT_KEYS, 0),
            'database': {'before': None, 'after': None}, 'cleanupErrors': [],
        }
    if scrape == 'skipped':
        report['status'] = 'partial'
        report['stopReason'] = ('upstream-cooldown' if cooldown else
                                'insufficient-budget' if budget == 'false' else 'setup-failed')
        report['finalized'] = False
    elif not report['finalized']:
        report['status'] = 'partial'
        if valid and report['stopReason'] == 'running':
            report['stopReason'] = 'interrupted'
    elif scrape != 'success':
        report['status'] = 'partial'
        if report['stopReason'] == 'completed':
            report['stopReason'] = 'process-failed'

    counts = report['counts']
    complete = (
        report['status'] == 'complete'
        and report['stopReason'] == 'completed'
        and counts['processed'] == counts['total']
    )
    timed_partial = report['status'] == 'partial' and report['stopReason'] == 'timeout'
    healthy = bool(
        valid and scrape == 'success' and previous == 'success'
        and checkpoint == 'success' and report['finalized']
        and 'error' not in report and not report['cleanupErrors']
        and counts['failed'] == 0
        and (report['database']['before'] or 0) > 0
        and (report['database']['after'] or 0) > 0
    )
    # Completion validates the scrape, including a healthy empty queue.
    # Publication additionally requires useful new work; do not mint duplicate
    # releases merely to prove that a no-op run is healthy.
    article_writes = inherited_writes + counts['successful']
    # A run stopped by Pixiv (challenge, 403, 429 or network) keeps every
    # committed article write, exactly like a timed partial run. Normally it
    # waits for a complete or timed run, but nothing pending (a stuck item, a
    # long block) may freeze the archive indefinitely: once the release is
    # stale, publish verified progress. Fatal, interrupted, unfinished or
    # unverified runs never qualify.
    verified_upstream_stop = bool(
        valid and scrape == 'success' and previous == 'success'
        and checkpoint == 'success' and report['finalized']
        and not report['cleanupErrors']
        and report['stopReason'] in UPSTREAM_STOPS
        and report.get('error') in (None, report['stopReason'])
        and (report['database']['before'] or 0) > 0
        and (report['database']['after'] or 0) > 0
    )
    stale_fallback = bool(
        verified_upstream_stop and article_writes > 0
        and release_age_hours is not None and release_age_hours >= STALE_RELEASE_HOURS
    )
    eligible = (healthy and article_writes > 0 and (complete or timed_partial)) or stale_fallback
    report['workflow'] = {
        'scrape': scrape, 'checkpoint': checkpoint, 'previousDatabase': previous,
        'reportValid': valid, 'releaseEligible': eligible,
        'complete': healthy and complete,
        'articleWritesSinceRelease': article_writes,
        'staleReleaseFallback': stale_fallback and not (healthy and (complete or timed_partial)),
    }
    return report


def release_age_hours(updated_at, now=None):
    """Hours since the current release asset was uploaded, or None if unknown."""
    try:
        uploaded = datetime.fromisoformat((updated_at or '').replace('Z', '+00:00'))
    except ValueError:
        return None
    if uploaded.tzinfo is None:
        return None
    age = ((now or datetime.now(timezone.utc)) - uploaded).total_seconds() / 3600
    return age if age >= 0 else None


def main():
    path = Path('scrape-outcome.json')
    try:
        report = json.loads(path.read_text())
    except (OSError, ValueError):
        report = None
    inherited_writes = int(os.getenv('CHECKPOINT_ARTICLE_WRITES') or '0')
    report = evaluate(
        report, os.getenv('SCRAPE_RESULT', 'skipped'),
        os.getenv('CHECKPOINT_RESULT', 'skipped'),
        os.getenv('PREVIOUS_DB_RESULT', 'skipped'), os.getenv('BUDGET_ENOUGH', ''),
        inherited_writes, os.getenv('UPSTREAM_COOLDOWN') == 'true',
        release_age_hours(os.getenv('BASE_ASSET_UPDATED_AT')),
    )
    checkpoint_run = int(os.getenv('CHECKPOINT_RUN_ID') or '0')
    previous_stalls = int(os.getenv('CHECKPOINT_STALLED_RUNS') or '0')
    counts = report['counts']
    resumable = resumable_report(report)
    stalled = (report['stopReason'] in UPSTREAM_STOPS
               and counts['successful'] + counts['notFound'] == 0
               and report.get('sitemapPartsCompleted', 0) == 0)
    stalled_runs = previous_stalls + 1 if stalled else 0
    if os.getenv('PRODUCTION_CHECKPOINT') == 'true' and resumable:
        report['resume'] = {
            'baseAssetId': int(os.environ['BASE_ASSET_ID']),
            'runId': int(os.environ['GITHUB_RUN_ID']),
            'runAttempt': int(os.environ['GITHUB_RUN_ATTEMPT']),
            'articleWrites': report['workflow']['articleWritesSinceRelease'],
            'stalledRuns': stalled_runs,
            'retryNotBefore': report.get('retryNotBefore', 0),
        }
        if stalled_runs >= 2:
            print(f'::warning::Pixiv made no progress in {stalled_runs} consecutive production scrapes.')
    path.write_text(json.dumps(report, indent=2) + '\n')
    eligible = str(report['workflow']['releaseEligible']).lower()
    counts = report['counts']
    summary = (
        f"## Scrape outcome: {report['status']}\n\n"
        f"Stop reason: {report['stopReason']}\n\n"
        f"Processed: {counts['processed']}/{counts['total']}; "
        f"successful: {counts['successful']}; failed: {counts['failed']}; "
        f"not found: {counts['notFound']}; skipped: {counts['skipped']} "
        f"(quarantined: {report.get('articlesQuarantined', 0)}).\n\n"
        f"Sitemap parts completed: {report.get('sitemapPartsCompleted', 0)}. "
        f"Deferred: {report.get('sitemapPartsDeferred', 0)}. "
        f"Upstream retries: {report.get('upstreamRetries', 0)}. "
        f"Article writes since release: {report['workflow']['articleWritesSinceRelease']}. "
        f"Restored checkpoint run: {checkpoint_run or 'none'}.\n\n"
        f"Finalized: {report['finalized']}; "
        f"SQLite backup/integrity check: {report['workflow']['checkpoint']}.\n\n"
        f"Release eligible: **{eligible}**"
        f"{' (stale-release fallback)' if report['workflow']['staleReleaseFallback'] else ''}. "
        "Valid database snapshots are retained as the db artifact even when a release is withheld.\n"
    )
    print(summary)
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as handle:
            handle.write(summary)
    if os.getenv('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as handle:
            handle.write(f'release_eligible={eligible}\n')
            handle.write(f"complete={str(report['workflow']['complete']).lower()}\n")
            handle.write(f"resumable={str(bool(resumable)).lower()}\n")
            handle.write(f"artifact_attempt={os.getenv('GITHUB_RUN_ATTEMPT', '1')}\n")


if __name__ == '__main__':
    main()
