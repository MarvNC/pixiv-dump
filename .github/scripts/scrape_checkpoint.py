"""Restore verified production scrape state, with the current release as a baseline."""

import json
import os
from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
from tempfile import TemporaryDirectory


UPSTREAM_STOPS = {'cloudflare', 'challenge-timeout', 'access-denied', 'rate-limit', 'network-error'}
RESUMABLE_STOPS = UPSTREAM_STOPS | {'completed', 'timeout'}


def resumable_report(report):
    if not isinstance(report, dict):
        return False
    workflow = report.get('workflow')
    database = report.get('database')
    return (
        isinstance(workflow, dict) and isinstance(database, dict)
        and workflow.get('reportValid') is True
        and workflow.get('scrape') == 'success'
        and workflow.get('previousDatabase') == 'success'
        and workflow.get('checkpoint') == 'success'
        and report.get('finalized') is True and report.get('cleanupErrors') == []
        and report.get('stopReason') in RESUMABLE_STOPS
        and report.get('error') in (None, report['stopReason'])
        and all(type(database.get(key)) is int and database[key] > 0 for key in ('before', 'after'))
    )


def checkpoint_metadata(report, asset_id, run_id, attempt):
    if not resumable_report(report):
        return None
    state = report.get('resume')
    if not isinstance(state, dict):
        return None
    expected = {'baseAssetId': asset_id, 'runId': run_id, 'runAttempt': attempt}
    if any(type(state.get(key)) is not int or state[key] != value for key, value in expected.items()):
        return None
    for key in ('articleWrites', 'stalledRuns', 'retryNotBefore'):
        if type(state.get(key)) is not int or not 0 <= state[key] <= 2**53 - 1:
            return None
    return state


def api(endpoint, *args):
    return json.loads(subprocess.check_output(['gh', 'api', endpoint, *args], timeout=90))


def verify_db(path, expected_count=None):
    if not path.is_file():
        return False
    try:
        with closing(sqlite3.connect(f'{path.resolve().as_uri()}?mode=ro', uri=True)) as db:
            if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                return False
            count, = db.execute('SELECT count(*) FROM PixivArticle').fetchone()
            return count > 0 and (expected_count is None or count == expected_count)
    except sqlite3.DatabaseError:
        return False


def download_artifact(repo, run_id, name, directory):
    subprocess.run(['gh', 'run', 'download', str(run_id), '--repo', repo,
                    '--name', name, '--dir', str(directory)], check=True, timeout=300)


def find_checkpoint(repo, branch, current_run_id, asset, destination):
    runs = api(f'repos/{repo}/actions/workflows/continuousScrape.yaml/runs', '-X', 'GET',
               '-f', f'branch={branch}', '-f', 'status=completed', '-F', 'per_page=50',
               '-f', f'created=>={asset["updated_at"]}')['workflow_runs']
    for run in sorted(runs, key=lambda run: (run['run_started_at'], run['id']), reverse=True):
        run_id, attempt = run['id'], run['run_attempt']
        if run_id == current_run_id or run['event'] not in ('schedule', 'workflow_dispatch'):
            continue
        artifacts = api(f'repos/{repo}/actions/runs/{run_id}/artifacts')['artifacts']
        names = {item['name'] for item in artifacts if not item['expired']}
        report_name, db_name = f'scrape-outcome-{attempt}', f'db-{attempt}'
        if not {report_name, db_name} <= names:
            continue
        with TemporaryDirectory(dir=destination.parent) as temp:
            directory = Path(temp)
            download_artifact(repo, run_id, report_name, directory)
            try:
                report = json.loads((directory / 'scrape-outcome.json').read_text(encoding='utf-8'))
                state = checkpoint_metadata(report, asset['id'], run_id, attempt)
            except (OSError, ValueError, TypeError):
                state = None
            if state is None:
                continue
            download_artifact(repo, run_id, db_name, directory)
            backup = directory / 'pixiv.db'
            if verify_db(backup, report['database']['after']):
                backup.replace(destination)
                print(f'Restored verified checkpoint from run {run_id}, attempt {attempt}.')
                return state
            print(f'::warning::Ignoring invalid SQLite checkpoint from run {run_id}, attempt {attempt}.')
    return None


def main():
    repo = os.environ['GITHUB_REPOSITORY']
    destination = Path('db/pixiv.db')
    destination.parent.mkdir(exist_ok=True)
    releases = api(f'repos/{repo}/releases?per_page=20')
    asset = next((item for release in releases if not release['draft']
                  for item in release['assets'] if item['name'] == 'pixiv.db'), None)
    if asset is None:
        raise SystemExit('No recent release contains pixiv.db.')

    state = find_checkpoint(repo, os.environ['DEFAULT_BRANCH'], int(os.environ['GITHUB_RUN_ID']),
                            asset, destination)
    if state is None:
        with TemporaryDirectory(dir=destination.parent) as temp:
            backup = Path(temp) / 'pixiv.db'
            with backup.open('wb') as handle:
                subprocess.run(['gh', 'api', f'repos/{repo}/releases/assets/{asset["id"]}',
                                '-H', 'Accept: application/octet-stream'],
                               stdout=handle, check=True, timeout=300)
            if not verify_db(backup):
                raise SystemExit('Released pixiv.db failed verification.')
            backup.replace(destination)
        state = {'articleWrites': 0, 'stalledRuns': 0, 'retryNotBefore': 0, 'runId': 0}
        print(f'Restored verified release asset {asset["id"]}.')

    with open(os.environ['GITHUB_OUTPUT'], 'a', encoding='utf-8') as handle:
        handle.write(f'base_asset_id={asset["id"]}\n')
        handle.write(f'base_asset_updated_at={asset["updated_at"]}\n')
        handle.write(f'checkpoint_run_id={state["runId"]}\n')
        handle.write(f'article_writes={state["articleWrites"]}\n')
        handle.write(f'stalled_runs={state["stalledRuns"]}\n')
        handle.write(f'retry_not_before={state["retryNotBefore"]}\n')


if __name__ == '__main__':
    main()
