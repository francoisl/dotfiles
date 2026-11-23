# Interactive review queue

A local dashboard for open PRs requesting your review, assigned to you, or
previously reviewed by you. Your authored PRs appear in a separate section and
never enter the review queue. The dashboard keeps blocked PRs visible, runs
eligible reviews through OpenCode, and lets you fetch new assignments or
re-review without another chat conversation.

## Start it

After running the dotfiles symlink bootstrap:

```fish
review-queue
review-queue start --limit 3 --level high
review-queue start --no-review  # Fetch GitHub, but do not start paid reviews
review-queue open --no-fetch   # Show saved results only
review-queue status
review-queue stop
```

Alternatively, invoke `node scripts/dashboard/cli.mjs` from this directory.
`/review-queue` in OpenCode launches the same server. Reopening reuses the server;
it does not create another queue or another OpenCode service.

Requires Node.js 22.13+ (with `node:sqlite`), Python 3.9+, Git, `gh auth login`,
and OpenCode V2 with a working model. There are no npm dependencies.

## Use the dashboard

- **PRs you review** combines open review requests, assignments, and PRs you have
  previously reviewed. Submitting a GitHub review does not make a PR disappear
  when its active review request is removed. Cards show your latest GitHub review
  status separately from saved AI findings.
- **Your pull requests** contains your authored PRs, including ones assigned to
  you. These have no review controls and never consume the automatic review budget.
- **Fetch PRs & review ready** refreshes both sections. It queues eligible PRs
  from the review section up to the chosen budget, smallest diff first. Newly
  ready existing PRs are reconsidered alongside new assignments.
- **Fetch only** refreshes GitHub and reconciles daily handled status without
  starting model work.
- **Re-review** forces a new attempt against the current head, even if it was
  reviewed before. **Review anyway** confirms overriding draft/HOLD/CI blockers.
- **Cancel** interrupts active work. **Copy session command** gives you an
  `opencode --session …` command for inspecting the original review.
- **Handled today** contains manually checked PRs and newly submitted GitHub
  reviews. Checks persist on the server for the local calendar day. Filters,
  collapsed cards, and open reports survive live updates.

### Daily progress

The first successful fetch each day establishes a baseline. It shows the current
review queue without retroactively checking off older GitHub reviews. Later
fetches add new PRs and automatically handle already-tracked PRs when you submit
an approval, request changes, or submit a review with comments. Ordinary PR
comments and AI review results do not count as your submitted GitHub review.

Automatic handling checks the reviewed commit against the current PR head.
Reviewing an older commit does not hide a newer push. A new head/base commit or
renewed review request reopens an open PR. Missing review-commit data leaves the
PR unhandled and retries on a later fetch rather than guessing.

Handled PRs remain in **Handled today** for the rest of the day, even if they are
merged, closed, or no longer appear in the open search. Unchecking a card moves
it back to the review section if it is still tracked; the same old GitHub review
will not immediately check it again. An explicit re-review also reopens the card.
New AI findings alone do not undo a verified human review of the same commit.

Progress resets on the next local calendar day. Old merged cards leave the
checklist, while saved AI findings and review history remain on disk. Undated
handled flags from older versions are not reused for a new daily queue. On an
upgrade, today's last saved fetch seeds the baseline so reviews submitted since
that fetch can still be reconciled.

The automatic default is six reviews per fetch, three at once, at medium depth.
A repository filter affects automatic jobs, never dashboard visibility. A fetch
does not retry a failed paid review automatically. Choose **Re-review** to retry.

The default runner uses OpenCode's built-in `/review` command, then asks that
same session for a compact verdict. A custom skill must be available in OpenCode
at the PR worktree. The old Claude `/code-review` runner is available through the
skill's explicit `--batch` workflow; it is not silently used as a fallback.

Findings, CI, and review eligibility are independent. A review with no blockers
is not a promise that a PR can merge. New head or base commits mark old findings
outdated. A review finishing after the author pushes still covers its original
commit, not the newer code. GitHub state reflects the latest fetch, not webhooks.

## Keep private data out of public dotfiles

Only source, documentation, and synthetic tests belong in this directory.
The entire skill and terminal launcher link to this checkout. The bootstrap
script preserves other unrelated skills and configuration.

Generated data lives in `$XDG_DATA_HOME/review-queue/dashboard/`, defaulting to
`~/.local/share/review-queue/dashboard/`. This includes the SQLite database,
reports, temporary PR worktrees, local authorization token, and logs. The server
refuses any state directory inside a Git checkout, even through a symlink.
Directories are owner-only and generated files are owner-readable/writable.

Credentials remain in `gh` and OpenCode's existing credential stores. The
server dispatches through `opencode api`, which handles discovery and auth.
There is no copied API key, service password, or GitHub token in the code or UI.
The separate, randomly generated dashboard token authorizes local UI actions;
it is not an OpenCode credential.

The server listens only on `127.0.0.1`, checks Host/Origin, rejects cross-origin
mutations, and serves no arbitrary local files. Do not reverse-proxy, tunnel, or
publish it. Review sessions deny edits, arbitrary shell, subagents, and external
mutations. Tool permissions are not an OS security sandbox.

The session allowlist automatically adds an `rtk` form for every permitted shell
command, because an installed RTK hook can rewrite commands before the permission
check. Pipelines must use permitted commands at every stage; `head`, `tail`, and
`wc` are allowed, while `sed` and temporary-file writes are not. Reviewers use the
Read tool to slice source and captured shell output. Only OpenCode's `shell/`
output directory is added as an external read root, not its database or credentials.
The allowlist does not allow arbitrary `rtk` commands. Changing global OpenCode rules
does not replace the narrower permission set saved on each review session.

## Configure locally

Use environment variables rather than committing machine-specific settings:

| Variable | Default | Purpose |
| --- | --- | --- |
| `RQ_OWNER` | `Expensify` | GitHub organization |
| `RQ_CLONE_ROOT` | `~/Expensidev` | Directory containing local clones |
| `RQ_STATE_DIR` | Data directory above | Private runtime state, outside Git |
| `RQ_PORT` | `43129` | Local HTTP port; `0` chooses an available port |
| `RQ_JOBS` | `3` | Concurrent reviews |
| `RQ_TIMEOUT` | `1200` | Per-review timeout in seconds |
| `RQ_OPENCODE` | `opencode` | OpenCode executable |
| `RQ_PYTHON` | `python3` | Python executable |
| `RQ_CI_IGNORE` | Existing review-gate regex | Checks that gate on human approval, not code health |

The dashboard remembers review depth, skill, budget, and repository filter in
its private database. Review identity includes head, base, skill, and depth.
Each attempt uses its own detached worktree and Git ref; your existing branches
and uncommitted work are untouched. No repository scripts are run during setup.

## Troubleshoot

- **Server will not start:** read `server.log` in the private state directory.
  Check Node's version and whether `RQ_PORT` is already occupied.
- **GitHub fetch failed:** saved results remain visible. Check `gh auth status`
  and fetch again. Incomplete GitHub searches fail instead of hiding missing PRs.
- **Unavailable skill:** install/enable it in OpenCode, then re-review. No other
  review skill is substituted.
- **Review failed:** inspect the saved report and OpenCode session. Check
  `opencode service status`. Re-review explicitly after fixing the cause.
- **Server stopped:** start it again. A graceful stop cancels active reviews;
  it also cancels waiting jobs. An abrupt exit resumes accepted jobs and reconnects
  to recorded running sessions when possible, even with `--no-fetch`. An exit
  during request admission fails visibly instead of risking duplicate reviews.
- **Cleanup failed:** the card reports it. Inspect the exact worktree and
  `refs/review-queue/dashboard-*` refs before removing any leftovers.

Tests use synthetic `ExampleOrg` PRs and mocked review runners. See
[SKILL.md](SKILL.md#verification) for commands. Do not use real PR data in test
fixtures, screenshots, or committed output.
