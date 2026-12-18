# Scrape outcomes and safe releases

`bun src/index.ts --timeout=60000` writes `scrape-outcome.json` at startup,
after every terminal article, and after finalization. The atomic JSON snapshot
is the source of truth; `total.txt` remains a local completion marker only and
is removed at startup.

## Status and counts

- `complete`: sitemap discovery and the article queue finished without failures.
  An empty queue can be complete, but cannot produce a release.
- `blocked`: a Cloudflare challenge, timeout while waiting for a confirmed
  challenge, HTTP 403 access denial, or HTTP 429 stopped the run. Already
  committed progress remains.
- `partial`: any other unfinished run, including time budget, interruption,
  transient network exhaustion, parser/database failures, or cleanup failure.
  Check `stopReason` and the exit code, not status alone.

Article counters describe the queue selected after sitemap discovery:

- `total`: selected queue entries, including known ignored WAF tags
- `processed`: `successful + failed + notFound + skipped`
- `successful`: article fetch/parse and database update both succeeded
- `failed`: a terminal article fetch, parse, update, or deletion failed
- `notFound`: a confirmed article 404 was successfully removed from the database
- `skipped`: a known ignored WAF tag or a quarantined article (below), excluded
  from the selected queue or skipped after confirmation

`articlesQuarantined` reports how many pending articles are currently
quarantined, including any confirmed during this run.

`total - processed` entries remain pending. Retry attempts do not increase
counters. An in-flight article interrupted before a completed write remains
pending, not successful. Not-found and ignored entries are benign; they do not
count as successful new/updated article data. Ignored sitemap entries filtered
before selecting the article queue and sitemap batches are not article counts. A
run stopped during sitemap discovery therefore has zero article counts;
`stoppedPhase` identifies that stage. `database.before/after` count all DB rows.

Unknown parser, setup, or database errors stop the scrape, run cleanup, and exit
nonzero. Plain 403s use bounded fetch retries with at least a minute between
attempts, with exponential backoff. Isolated 403s and network failures can defer
the affected article or sitemap part while other work proceeds. Two consecutive
exhausted item failures, a confirmed challenge, or a rate limit pause requests.
Deferred items stay due. The next run handles fresh work first and retries
deferred items in order of their last deferral, so repeated failures cannot pin
the front of the queue. Recoverable stops carry their typed reason forward and
withhold release. Reports contain sanitized failure categories and cleanup
operation names.

## Timeout, interruption and finalization

The configured timeout requests cooperative shutdown. SIGINT/SIGTERM do the same
and exit 130/143. The article scraper checks cancellation before every write,
and sitemap discovery checks between fetches/batches and before advancing its
progress watermark. An already-issued DB operation may finish; successful
article writes are counted when it resolves. A single finalizer then attempts DB
count, WAL checkpoint, Prisma disconnect and fetch-session close, even when an
earlier cleanup fails. Cleanup or report-publication failure exits nonzero.

A 30-second grace bounds shutdown and finalization. If a fetch/driver is still
stuck, the process exits nonzero with `finalized: false`; the workflow performs
the SQLite backup and integrity check after the process exits. Repeated signals
do not start concurrent finalizers. Forced termination, missing/malformed JSON,
and unexpected process failures cannot masquerade as complete runs.

## Workflow artifacts and release guard

The workflow starts from the newest verified production checkpoint based on the
current release asset. It falls back to the released database when no eligible
checkpoint is available. It validates the database with SQLite before using it.
Bun is pinned to 1.4.2 and dependencies use the frozen lockfile.

Regardless of scraper success, an always-run step checkpoints SQLite, creates a
`.backup`, and integrity-checks the backup. Only a successful backup is uploaded
as the `db-<attempt>` artifact. This retains valid partial progress even after
parser, network, migration, or cleanup failures. A missing/corrupt database is
never uploaded as a valid snapshot.

A separate always-run, Python-stdlib reporter publishes a workflow summary and
`scrape-outcome-<attempt>` artifact (file: `scrape-outcome.json`). It creates an
explicit fallback report if setup prevented scraping or the runtime report is
absent, invalid, or unfinished. The workflow adds its step outcomes and
`workflow.releaseEligible` to the report. Runner loss or force-cancellation can
prevent any remaining workflow steps from executing; no completed report or
release is promised in that case.

Scheduled default-branch runs record a resumable checkpoint after a completed
scrape, a clean time-budget stop, or an upstream interruption with successful
cleanup. The restore step pairs the database and report from one run attempt,
checks the release asset ID and row count, and ignores stale checkpoints after a
release. Manual runs on the default branch can opt in with `save_checkpoint`.
Manual publication also saves a checkpoint in case the release job fails.

Each sitemap part records its URL and last modification time after all of its
batches finish. Existing databases seed this tracking from the prior sitemap
watermark. Interrupted runs retry unfinished or newly changed parts. The article
queue resumes from the timestamps in the restored database.

The workflow retries upstream pauses in the same run while the slot still has
time. After sitemap discovery succeeds, article retries reuse that run's
sitemap. The CLI uses jittered exponential backoff from two to 30 minutes,
resets it when work advances, and waits until `Retry-After` permits the next
request. If a server cooldown extends past the slot, the next run restores it
from the checkpoint and waits when it fits. Scheduled runs report
`upstream-cooldown` when the inherited cooldown exceeds the available window.
They succeed as recoverable runs when a verified checkpoint was saved, with
`workflow.complete` still false. Two consecutive production scrapes that stop
upstream without any sitemap or article progress produce a warning. Failure to
validate or save state fails the workflow.

A release requires all of:

1. A validated existing database, successful scraper process and successful
   checkpoint/backup/integrity check
2. A valid, finalized, internally consistent report without an error or cleanup
   failures
3. At least one successful article write since the previous release, including
   writes restored from a verified checkpoint, zero failed articles in the
   current run, and nonempty database counts before and after the run
4. Either complete scraping or a clean, time-budget-limited partial run

Thus a clean timed partial run can advance the published archive. No-progress,
fatal errors, signal interruptions, and unfinished shutdowns retain artifacts
without publishing a release. Releases include their JSON outcome and say
whether scraping completed or timed out.

**Stale-release fallback.** A run stopped upstream (challenge, 403, 429 or
network exhaustion) normally waits for a later complete or timed run. Its
committed article writes are as valid as a timed partial run's, so once the
current release asset is at least 48 hours old (`STALE_RELEASE_HOURS`), such a
run is publishable when it also passes every verification above except the
completion requirement: successful scraper, previous-database and
checkpoint/integrity steps, a valid finalized report whose only error is its
upstream stop reason, no cleanup errors, nonempty database counts, and at least
one article write since the previous release. Fatal, interrupted, unfinished or
unverified runs never qualify. `workflow.staleReleaseFallback` and the release
notes mark such a release. This bounds how long any stuck item or prolonged
block can freeze the published archive without hiding the incomplete status.

## Offline verification

`bun test` covers outcome accounting, finalization failures, the real workflow
publisher/release guard, and isolated entrypoint processes with mocked clients.
Those subprocess tests exercise fatal article/database errors, benign 404s,
ignored tags, blocked fetches, timeout, repeated signals, and forced shutdown
without contacting Pixiv or launching a browser.

## Request pacing and challenge diagnostics

Serialized requests leave a one-second quiet interval after the preceding
request completes. Retries retain the shared five-minute budget. A persistent
browser response challenge backs off for at least 60 seconds, even when the
browser's current page title is normal; a longer existing challenge-wait
cooldown wins. This reduces request bursts; it does not guarantee access or
bypass a challenge.

HTTP and browser responses use the same challenge detector. The documented
`cf-mitigated: challenge` response header is authoritative. Headerless fallbacks
inspect HTML interstitials, not JSON article text or nonblocking JavaScript
Detection scripts injected into successful pages. Genuine challenges still stop
the scrape and withhold releases after bounded retries.

### Item-specific failures and quarantine

Pixiv's WAF rejects some tag names outright, typically sitemap vandalism that
contains HTML or script, with a 403 page or a managed challenge, while it serves
every other article. Those responses look exactly like a client block, and a
pending queue that contains only such entries would otherwise stop every run and
withhold every release. Likewise, one article's data could break a parser that
handles every other article.

So when an article fails with a 403, a challenge, a confirmed challenge timeout
or a schema/JSON error, the scraper scrapes a fixed control article (the site's
own `ピクシブ百科事典` article) through the same requests and parsers. Only if
the control succeeds is the failure treated as specific to that article: it is
quarantined (`quarantine:article:<tag>` in `ScrapeProgress`, with the failing
revision, time and reason), counted as `skipped`, and the run continues. A
server cooldown (`Retry-After`) is never attributed to one article. If the
control fails too, the original stop applies unchanged: an upstream pause for
blocks, or a fatal error for parse failures.

A quarantined article is retried as soon as its sitemap revision changes, and
otherwise after seven days, so a misclassification cannot hide it indefinitely.
A later successful scrape clears its quarantine. `IGNORED_WAF_TAGS` lists
confirmed vandalism that is skipped without any request; it is an optimization
and no longer required for runs to complete. While a browser challenge for one
target URL is still on screen, the next request starts again from the homepage
instead of waiting on that challenge.

Retry/failure logs and smoke JSON now include a sanitized `request` diagnostic
(the log field is named `diagnostic`): endpoint category (`article`,
`breadcrumbs`, `article-info`, `sitemap`, or `other`), transport, and where
available HTTP status, content-type category and challenge detection reason
(`header`, `title`, or `body`). No tag names, URLs, query values, raw headers,
bodies or cookies are included. Endpoint categories distinguish which of the
three article requests failed; a successful homepage/session is not proof that
every API is accessible.

The October 31 incident logs show browser readiness and successful sitemap
requests, followed by article-request challenges. They do not contain response
metadata sufficient to prove the exact endpoint or the site's blocking rule.
These changes fix known classification/backoff defects and reduce bursts; a
successful authorized live smoke is still required to confirm recovery. If the
site continues denying access, stop and seek an approved data-access path rather
than increasing retries, changing identities or weakening the release guard.

## Full workflow validation without publication

Run **Scrape All** manually on the candidate branch with `publish_release=false`
and `require_complete=true` (both are the manual defaults). It restores and
integrity-checks a copy of current production scrape state, discovers the full
sitemap, and processes the entire normal pending/new/updated article queue. It
does not re-fetch every unchanged historical article. Valid DB and outcome
artifacts are retained even if validation fails.

The final validation step requires a valid finalized `complete` outcome, all
selected entries accounted for, zero failed articles, successful scraper/backup
steps and nonempty database counts. A healthy empty queue (0/0), or a queue
containing only benign missing/ignored entries, passes validation without
publishing a duplicate release. Publication separately requires at least one
successful article write. A clean timed partial run or a blocked run still fails
full-run validation; malformed reports, failed setup/process/checkpoint steps,
and cleanup errors cannot be hidden by an empty queue.

Release publication is restricted to the default branch. Manual runs
additionally require explicit `publish_release=true`; scheduled default-branch
runs retain the complete-or-clean-timed-partial release policy, plus the
stale-release fallback above. The scrape job has read-only repository
permissions; only the separately gated release job can write release assets.
Full validation is not itself permission to publish.

A shared workflow concurrency group prevents candidate/default-branch full runs
using this workflow version from overlapping and never cancels a running scrape.
This replaces the racy previous-run array-index polling. Before validating an
unmerged version, also check for active older production runs: the old workflow
does not participate in the new concurrency group.

### Browser navigation responses

Browser session readiness is not proof that a requested endpoint is accessible.
The readiness log explicitly leaves the target response unverified; every target
response still passes status, content-type, and challenge-header/body checks.
When a challenged in-page request falls back to navigation, the scraper uses the
latest response for that exact target's main-frame navigation (including a
challenge reload), rather than discarding a successful document and immediately
making another in-page request. Unrelated redirects, subresources, stale bodies,
and rendered DOM content are not accepted as substitutes. Navigation body reads
share the request deadline, and response listeners are removed on every exit.
Persistent challenges leave the run incomplete once the next retry falls outside
the slot. The workflow saves the verified checkpoint and withholds release.

### Timeouts after a browser challenge

Timeout diagnostics retain the primary `timeout` category and `budgetExhausted`
flag. The optional request `operation` is a fixed label for the innermost
browser operation that failed, such as `browser-request` (including its body
read), `target-navigation`, `challenge-wait`, or `navigation-response-body`.
These distinguish a request/body stall from an exhausted challenge wait without
increasing the shared five-minute budget.

A `precedingChallenge` object separately describes the last known challenged
response that led into browser recovery. It is historical evidence, not a claim
that the timed-out operation returned that HTTP status. When available,
top-level request status/content type/challenge detection describe the last
observed exact-target main-frame navigation response; a title detection means a
challenge title was observed when the wait began. They do not establish why the
upstream service challenged the runner. Only bounded categories/status values
are retained; URLs, article tags, raw titles, bodies, headers, cookies, and
error messages are never included. Failure-path collection uses cached response
metadata rather than starting network or browser work after the deadline.
