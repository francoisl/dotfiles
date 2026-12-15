---
name: review-queue
description: Open an interactive dashboard of PRs requesting your review, assigned to you, or previously reviewed by you, with your authored PRs in a separate section. Fetch new PRs, run ready reviews through OpenCode, and re-review from the browser. Keeps drafts, HOLDs, and failing CI visible. Read-only on GitHub. Also supports the legacy one-shot batch report.
---

# Interactive Review Queue

Start or reuse the local Node.js dashboard server, then give the user its URL.
The browser can fetch PRs and run reviews without another agent conversation.

**Read-only on GitHub.** Never post reviews, comments, approvals, labels, commits,
or pushes. The user acts on the findings.

## Default workflow

Run the launcher from this skill's directory:

```sh
node <skill-dir>/scripts/dashboard/cli.mjs start
```

It starts a detached localhost server, opens the dashboard, and fetches **all**
open PRs requesting the user's review, assigned to them, or previously reviewed
by them in `RQ_OWNER`. It also fetches their authored PRs into a separate section;
these never enter the review queue. It queues up to **6** eligible,
not-yet-reviewed versions from the review section. Reviews run through the existing
OpenCode background service, at most **3** concurrently. Don't launch a second
batch or use subagents yourself; the server owns orchestration.

The default review is OpenCode's native `/review` command, at `medium` depth.
Other explicitly selected review skills must exist in that session's OpenCode
location. An unavailable skill fails visibly; never silently substitute another.
The legacy `code-review` Claude plugin is **not** the dashboard default.

**Relay the dashboard URL printed by the launcher.** Keep the terminal response
short. Reviews continue after this skill finishes and update the same browser tab.

## Arguments

- A number sets `--limit <N>` (default 6, maximum 100). This limits reviews, never
  which PRs appear. Each review costs model usage; don't silently raise it.
- `low|medium|high|max` sets `--level <level>`.
- `--review-skill <name>` or “using <skill>” sets the OpenCode review skill.
- A repository name sets `--repo <name>`. This filters automatic review jobs,
  **not** either section's list of tracked PRs.
- “Without opening” adds `--no-open`.
- “Open dashboard,” “open the last report,” or “show saved results” adds
  `--no-fetch`. It opens the dashboard without fetching or adding review jobs.
  Previously accepted jobs can resume after an abrupt server exit.
- “Fetch only” adds `--no-review`. It refreshes GitHub but starts no model work.
- “Stop the dashboard” runs `cli.mjs stop`. “Is it running?” runs `cli.mjs status`.
- `--batch`, a request for a static one-shot report, or explicit PR URLs: read
  [BATCH.md](BATCH.md) and follow that legacy workflow instead.

Example:

```sh
node <skill-dir>/scripts/dashboard/cli.mjs start --limit 3 --level high --repo ExampleRepo
```

## Dashboard behavior

- **PRs you review** combines review requests, assignments, and `reviewed-by`
  searches, deduplicated. PRs remain visible after a GitHub review removes the
  active review request. Your latest GitHub review status appears on the card.
- **Reviewed - waiting for update** marks a PR when you requested changes on
  its current commit. A new commit or renewed review request clears the label
  on the next fetch and lets the PR be considered again.
- **Your pull requests** contains your authored PRs, even if they are also assigned
  to you. These have no review controls and never consume the review budget.
- **Handled today** contains manual checkoffs and newly submitted GitHub reviews.
  The first successful fetch each local day sets the baseline; later fetches
  handle already-tracked PRs when a new approval, changes request, or commented
  review covers the current head. Older reviews, ordinary PR comments, and AI
  results alone do not check off the queue. New PRs start unhandled.
- Handled PRs remain visible for today even if merged or removed from the open
  search. Open PRs return to the review section after a new head/base commit or
  review request. A manual uncheck is respected until another new review occurs.
- Draft, HOLD, CI-failing, already-reviewed, conflicting, and metadata-error PRs
  remain visible with their reasons. Missing local clones also remain visible.
- **Fetch PRs & review ready** discovers new assignments and rechecks previously
  blocked PRs. It queues eligible PRs without an existing attempt for that head,
  base, skill, and depth, within the displayed budget.
- A failure in **PR Reviewer Checklist** does not block an otherwise eligible
  PR. Other CI failures still block automatic reviews unless already ignored.
- **Fetch only** refreshes status and reconciles today's handled progress without
  spending model usage. Already-handled PRs are not automatically reviewed.
- **Re-review** refreshes that PR and forces another review of its latest commit.
- **Review anyway** asks for confirmation before overriding eligibility checks.
  It cannot override unavailable metadata, a closed PR, a missing local clone,
  or the exclusion of your own authored PRs.
- Jobs are deduplicated per PR. Cancel stops a queued/running job.
- Findings retain their exact reviewed commit links. A new head **or base** marks
  old findings outdated. A clean review is not proof that CI passes or a PR can merge.
- Findings survive restarts; handled checks survive restarts within the same
  local day and reset the next day. Failed paid reviews require an
  explicit retry. A hard-killed server reconnects to recorded in-flight sessions
  instead of starting duplicate reviews. Graceful stop cancels active work.
- The session ID and **Copy session command** let the user inspect a review in
  OpenCode. Worktrees are temporary and removed after completion/failure.

## Privacy and installation

Code and this skill live together in the public dotfiles checkout. The active
skill directory and OpenCode slash command must be symlinks to that checkout.
`bootstrap/symlink_configs.fish` also links the `review-queue` terminal launcher.
Never copy generated results into the skill directory.

Private state defaults to `~/.local/share/review-queue/dashboard/`:

- `queue.sqlite` — PR metadata, review history, full reports, and handled checks.
- `server.json` — local endpoint and dashboard authorization token.
- `server.log` — private diagnostics.
- `worktrees/` — temporary per-review checkouts.

The server uses owner-only file permissions and refuses a state directory inside
any Git checkout, including through symlinks. Credentials stay in GitHub CLI and
OpenCode's existing credential stores; they never enter dotfiles or the browser.
It binds only to `127.0.0.1`, validates Host/Origin, and authenticates mutations.
Do not expose it publicly or use `crit share` on private PR data.

Requires Node.js **22.13+**, Python **3.9+**, Git, authenticated `gh`, and OpenCode
V2. No npm install or third-party Node dependencies are needed.

Environment: `RQ_OWNER` (default `Expensify`), `RQ_CLONE_ROOT` (default
`~/Expensidev`), `RQ_STATE_DIR` (default above; honors `XDG_DATA_HOME`), `RQ_PORT`
(default 43129), `RQ_JOBS` (default 3), `RQ_TIMEOUT` (seconds, default 1200),
`RQ_OPENCODE`, `RQ_PYTHON`, and existing `RQ_CI_IGNORE`.

Review sessions use a deny-by-default permission set with source inspection,
read-only Git/GitHub commands, head/tail/wc helpers, and skills allowed. Every
permitted shell command gets an RTK counterpart automatically. Captured OpenCode
shell output is readable without exposing other OpenCode data directories.
Reviewers use Read with offset/limit instead of sed or temporary files. Edits, arbitrary shell,
subagents, and MCP mutations are denied. Unattended permission requests are
rejected, never auto-approved. These are tool restrictions, not an OS sandbox.

## Verification

All automated reviews in these tests are stubs; no paid model requests or real
PRs are used:

```sh
node --test <skill-dir>/scripts/dashboard/test-dashboard.mjs
python3 -B <skill-dir>/scripts/test-report.py
node <skill-dir>/scripts/dashboard/test-browser.mjs /path/to/playwright/index.mjs /existing/private/temp
node <skill-dir>/scripts/test-report-browser.mjs /path/to/playwright/index.mjs /existing/private/temp
```

See [README.md](README.md) for terminal use and troubleshooting.
