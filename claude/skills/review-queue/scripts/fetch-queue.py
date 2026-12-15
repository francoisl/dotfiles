#!/usr/bin/env python3
"""Fetch PRs linked to my reviews, enrich them with metadata, and triage.

Emits compact JSON on stdout with four buckets:

    review   - worth spending a review on, cheapest (smallest) first
    deferred - reviewable but over the run's limit
    skipped  - not my turn, or not reviewable (each with a reason)
    errors   - PRs whose metadata could not be fetched

Env:
    RQ_OWNER       GitHub owner to search (default: Expensify)
    RQ_CLONE_ROOT  where local clones live (default: ~/Expensidev)
    RQ_CI_IGNORE   regex of check names that gate on review, not code health
"""

import argparse
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

OWNER = os.environ.get("RQ_OWNER", "Expensify")
CLONE_ROOT = os.path.expanduser(os.environ.get("RQ_CLONE_ROOT", "~/Expensidev"))

# Checks that gate on "has a human reviewed this yet", not on code health. These
# fail *because* it is my turn to review, so treating them as CI failure would
# skip the entire queue -- Expensify's "Verify peer review / Check independent
# approval" fails on every unreviewed PR.
#
# Deliberately narrow. Over-matching here hides real CI failures and can produce
# a false "ready to merge", which is far worse than skipping a PR: a bare
# "approval" would also swallow a failing ApprovalTests suite.
CI_IGNORE = re.compile(
    os.environ.get("RQ_CI_IGNORE",
                   r"peer[ _-]?review|independent[ _-]approval|codeowner"),
    re.IGNORECASE,
)
REVIEWER_CHECKLIST = "pr reviewer checklist"

FIELDS = ",".join([
    "number", "title", "url", "additions", "deletions", "changedFiles",
    "isDraft", "mergeable", "reviewDecision", "labels", "author",
    "headRefOid", "baseRefOid", "baseRefName", "statusCheckRollup",
    "latestReviews", "reviews", "updatedAt", "state", "reviewRequests",
])


def gh(args, timeout=180):
    return subprocess.run(["gh", *args], capture_output=True, text=True, timeout=timeout)


def die(msg):
    print(msg, file=sys.stderr)
    sys.exit(1)


def ci_state(pr):
    """Collapse statusCheckRollup into (state, ignored_gate_names).

    Rollup entries are either CheckRun (status/conclusion) or StatusContext (state),
    so both shapes have to be handled. Review-process gates are reported separately
    rather than counted as failures.
    """
    roll = pr.get("statusCheckRollup") or []
    if not roll:
        return "NONE", []
    bad = pending = 0
    ignored = []
    for c in roll:
        workflow = c.get("workflowName") or ""
        name = (c.get("name") or c.get("context") or "").strip()
        label = f"{workflow} {name}"
        reviewer_checklist = name.lower() in (REVIEWER_CHECKLIST, f"{REVIEWER_CHECKLIST} / checklist") or (
            workflow.lower() == REVIEWER_CHECKLIST and name.lower() == "checklist"
        )
        state = (c.get("conclusion") or c.get("state") or "").upper()
        status = (c.get("status") or "").upper()
        failed = state in ("FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE")
        if failed and (reviewer_checklist or CI_IGNORE.search(label)):
            ignored.append(name or "?")
            continue
        if failed:
            bad += 1
        elif status in ("QUEUED", "IN_PROGRESS", "WAITING", "PENDING") or state == "PENDING":
            pending += 1
    if bad:
        return "FAILING", ignored
    if pending:
        return "PENDING", ignored
    return "PASSING", ignored


def my_review_details(pr, me):
    reviews = [r for r in [*(pr.get("latestReviews") or []), *(pr.get("reviews") or [])]
               if ((r.get("author") or {}).get("login") or "").lower() == me.lower()]
    if not reviews:
        return {}
    review = max(reviews, key=lambda r: r.get("submittedAt") or "")
    submitted_at = review.get("submittedAt") or ""
    commit = next(((r.get("commit") or {}).get("oid") for r in reviews
                   if r.get("submittedAt") == submitted_at and (r.get("commit") or {}).get("oid")), "")
    return {"state": (review.get("state") or "").upper(), "submittedAt": submitted_at, "commit": commit}


def triage(pr, me):
    """Return a skip reason, or None if this PR is worth reviewing."""
    if ((pr.get("author") or {}).get("login") or "").lower() == me.lower():
        return "you authored this PR; no review needed"
    title = pr["title"]
    if pr.get("isDraft"):
        return "draft"
    if "[hold" in title.lower():
        return "on hold (title says [HOLD...])"
    review = pr["_my_review_details"]
    if not pr["_review_requested"]:
        if review.get("state") == "APPROVED":
            return "you already approved it"
        if review.get("state") == "CHANGES_REQUESTED":
            head, reviewed_commit = pr.get("headRefOid"), review.get("commit")
            if not head or not reviewed_commit:
                return "could not verify whether the PR changed since you requested changes"
            if head == reviewed_commit:
                return "you requested changes; waiting on author"
    if (pr.get("mergeable") or "").upper() == "CONFLICTING":
        return "merge conflicts; author's turn"
    if pr["_ci"] == "FAILING":
        return "CI failing; author's turn"
    if not os.path.exists(os.path.join(CLONE_ROOT, pr["_repo"], ".git")):
        return f"no local clone at {os.path.join(CLONE_ROOT, pr['_repo'])}"
    return None


def slim(pr, extra=None):
    review = pr["_my_review_details"]
    out = {
        "repo": pr["_repo"],
        "number": pr["number"],
        "title": pr["title"],
        "author": (pr.get("author") or {}).get("login", "?"),
        "churn": pr["_churn"],
        "additions": pr.get("additions", 0),
        "deletions": pr.get("deletions", 0),
        "files": pr.get("changedFiles", 0),
        "ci": pr["_ci"],
        "url": pr["url"],
        "head": pr.get("headRefOid", ""),
        "base": pr.get("baseRefOid", ""),
        "baseRef": pr.get("baseRefName", ""),
        "draft": bool(pr.get("isDraft")),
        "hold": "[hold" in pr["title"].lower(),
        "mergeable": pr.get("mergeable", "UNKNOWN"),
        "state": pr.get("state", "OPEN"),
        "updatedAt": pr.get("updatedAt", ""),
        "cloneAvailable": os.path.exists(os.path.join(CLONE_ROOT, pr["_repo"], ".git")),
        "myReview": review.get("state", ""),
        "myReviewAt": review.get("submittedAt", ""),
        "myReviewCommit": review.get("commit", ""),
        "reviewRequested": bool(pr.get("_review_requested")),
        "reviewSyncError": pr.get("_review_sync_error", ""),
    }
    if pr["_ci_ignored"]:
        # Surfaced rather than hidden: these are review gates we deliberately
        # did not treat as CI failure.
        out["ci_gates_ignored"] = pr["_ci_ignored"]
    if extra:
        out.update(extra)
    return out


def all_requested_urls(me, include_assigned=False):
    """Keep past reviews and authored PRs visible, without publishing partial searches."""
    urls = set()
    qualifiers = [f"review-requested:{me}"]
    if include_assigned:
        # GitHub removes a review request once the reviewer responds. Keep that
        # relationship through review history; authored PRs get their own section.
        qualifiers.extend([f"reviewed-by:{me}", f"assignee:{me}", f"author:{me}"])
    for qualifier in qualifiers:
        result = gh(["api", "--method", "GET", "--paginate", "--slurp", "search/issues",
                     "-f", f"q=is:pr is:open org:{OWNER} {qualifier}", "-f", "per_page=100"])
        if result.returncode:
            die(f"GitHub search failed: {result.stderr.strip()}")
        pages = json.loads(result.stdout)
        if any(page.get("incomplete_results") or page.get("total_count", 0) > 1000 for page in pages):
            die("GitHub returned an incomplete search (or more than 1,000 PRs). The saved queue is unchanged.")
        for page in pages:
            urls.update(item["html_url"] for item in page.get("items", []) if "pull_request" in item)
    return sorted(urls)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int, default=6,
                    help="how many PRs to actually review this run")
    ap.add_argument("--repo", default=None,
                    help="only consider PRs in this repo (name, not owner/name)")
    ap.add_argument("--output", type=Path, default=None,
                    help="also save queue metadata for the browser report")
    ap.add_argument("--include-assigned", action="store_true",
                    help="fetch the full dashboard: requests, past reviews, assignments, and authored PRs")
    ap.add_argument("--pr-url", help="refresh one known PR without rebuilding the assigned queue")
    args = ap.parse_args()

    who = gh(["api", "user", "--jq", ".login"])
    if who.returncode:
        die(f"gh api user failed: {who.stderr.strip()}")
    me = who.stdout.strip()

    if args.pr_url:
        urls = [args.pr_url]
    elif args.include_assigned:
        urls = all_requested_urls(me, include_assigned=True)
    else:
        search = gh(["search", "prs", "--state=open", "--review-requested=@me",
                     f"--owner={OWNER}", "--json", "url", "--limit", "100"])
        if search.returncode:
            die(f"gh search prs failed: {search.stderr.strip()}")
        urls = [x["url"] for x in json.loads(search.stdout or "[]")]

    def fetch(url):
        p = gh(["pr", "view", url, "--json", FIELDS])
        if p.returncode:
            return {"_error": p.stderr.strip()[:200], "url": url}
        pr = json.loads(p.stdout)
        pr["url"] = url
        pr["_repo"] = url.split("/")[4]
        pr["_churn"] = pr.get("additions", 0) + pr.get("deletions", 0)
        pr["_ci"], pr["_ci_ignored"] = ci_state(pr)
        details = my_review_details(pr, me)
        # latestReviews omits commit IDs. Usually reviews supplies the commit;
        # paginate REST only when the latest review is outside that connection.
        if details.get("submittedAt") and not details.get("commit") and details.get("state") in ("APPROVED", "CHANGES_REQUESTED", "COMMENTED"):
            response = gh(["api", "--paginate", "--slurp", f"repos/{OWNER}/{pr['_repo']}/pulls/{pr['number']}/reviews?per_page=100"])
            if response.returncode:
                pr["_review_sync_error"] = "Could not verify the commit covered by your GitHub review. Fetch again to retry."
            else:
                pr["reviews"] = [
                    {"author": r.get("user"), "state": r.get("state"), "submittedAt": r.get("submitted_at"),
                     "commit": {"oid": r.get("commit_id")}}
                    for page in json.loads(response.stdout) for r in page
                ]
                details = my_review_details(pr, me)
        pr["_my_review_details"] = details
        pr["_review_requested"] = any((r.get("login") or "").lower() == me.lower() for r in pr.get("reviewRequests") or [])
        return pr

    with ThreadPoolExecutor(max_workers=8) as ex:
        prs = list(ex.map(fetch, urls))

    errors = [p for p in prs if "_error" in p]
    prs = [p for p in prs if "_error" not in p]

    if args.repo:
        prs = [p for p in prs if p["_repo"].lower() == args.repo.lower()]

    reviewable, skipped = [], []
    for pr in prs:
        reason = triage(pr, me)
        if reason:
            skipped.append(slim(pr, {"reason": reason}))
        else:
            reviewable.append(pr)

    # Cheapest first: the whole point is draining quick wins out of the backlog.
    reviewable.sort(key=lambda p: (p["_churn"], p.get("changedFiles", 0)))

    queue = {
        "me": me,
        "owner": OWNER,
        "captured_at": datetime.now(timezone.utc).isoformat(),
        "total_awaiting_review": len(urls),
        "review": [slim(p) for p in reviewable[:args.limit]],
        "deferred": [slim(p) for p in reviewable[args.limit:]],
        "skipped": skipped,
        "errors": errors,
    }
    payload = json.dumps(queue, indent=1)
    if args.output:
        output = args.output.expanduser()
        output.parent.mkdir(parents=True, exist_ok=True)
        with output.open("w", encoding="utf-8") as file:
            os.chmod(output, 0o600)
            file.write(payload + "\n")
    print(payload)


if __name__ == "__main__":
    main()
