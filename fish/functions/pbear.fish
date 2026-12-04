function pbear --description "Wait for Codex to review a PR, then request a review from the PullerBear team (or another handle) if Codex left no unanswered comments"
    if test (count $argv) -lt 1; or test (count $argv) -gt 2
        echo "Usage: pbear <PR number or URL> [gh_handle]" >&2
        return 1
    end

    set -l handle (string replace -r '^@' '' -- (string trim -- "$argv[2]"))
    set -l reviewer Expensify/pullerbear
    test -n "$handle"; and set reviewer $handle

    set -l url (gh pr view $argv[1] --json url --jq .url)
    or return 1
    set -l parts (string match -r '^https://github\.com/([^/]+/[^/]+)/pull/(\d+)' -- $url)
    set -l repo $parts[2]
    set -l number $parts[3]

    set -l is_codex '.user.login == "chatgpt-codex-connector[bot]"'
    set -l is_summary '(.body | contains("Codex Review Summary"))'
    # Prints the heading status of each summary comment, for example "✅ Completed" or "🔄 Running"
    set -l summary_filter ".[] | select($is_codex and $is_summary) | .body | (capture(\"Codex Review Summary(</strong>)?: *(?<s>[^<]+)\").s // \"unknown\") | gsub(\"[[:space:]]+\"; \" \")"

    set -l interval 10
    set -l max_wait 1800
    set -l started (date +%s)
    set -l last_state

    while true
        set -l summaries (gh api "repos/$repo/issues/$number/comments" --paginate --jq $summary_filter 2>/dev/null)
        set -l fetch_status $status

        if test $fetch_status -ne 0
            echo "⚠️  Could not load the comments on PR #$number, retrying in $interval seconds..." >&2
        else if not set -q summaries[1]
            test "$last_state" = missing; or echo "⏳ Waiting for Codex to start reviewing PR #$number..."
            set last_state missing
        else if string match -qi '*running*' -- $summaries[-1]
            test "$last_state" = running; or echo "🔄 Codex is reviewing PR #$number..."
            set last_state running
        else if string match -qi '*completed*' -- $summaries[-1]
            break
        else
            echo "❓ Unexpected Codex review status on PR #$number: $summaries[-1]"
            echo $url
            _fl_notify "PR #$number" "Unexpected Codex review status: $summaries[-1]"
            return 1
        end

        if test (math (date +%s) - $started) -ge $max_wait
            echo "⌛ Codex didn't finish reviewing PR #$number within "(math $max_wait / 60)" minutes, giving up."
            echo $url
            _fl_notify "PR #$number" "Codex review didn't finish in time ⌛"
            return 1
        end

        sleep $interval
    end

    set -l threads_query 'query($url: URI!, $endCursor: String) {
        resource(url: $url) {
            ... on PullRequest {
                reviewThreads(first: 100, after: $endCursor) {
                    pageInfo { hasNextPage endCursor }
                    nodes { id isResolved comments(last: 1) { nodes { author { login } } } }
                }
            }
        }
    }'
    # Prints the ID of each unresolved review thread where Codex wrote the latest comment.
    # Unlike the REST API, GraphQL reports the Codex login without the "[bot]" suffix.
    set -l unanswered_threads (gh api graphql --paginate -f query=$threads_query -f url=$url --jq '.data.resource.reviewThreads.nodes[] | select((.isResolved | not) and .comments.nodes[0].author.login == "chatgpt-codex-connector") | .id')
    or return 1
    set -l other_comments (gh api "repos/$repo/issues/$number/comments" --paginate --jq ".[] | select($is_codex and ($is_summary | not)) | .id")
    or return 1

    if set -q unanswered_threads[1]; or set -q other_comments[1]
        echo "💬 Codex left feedback on PR #$number (unanswered inline comments: "(count $unanswered_threads)", other comments: "(count $other_comments)"), so no review was requested."
        echo $url
        _fl_notify "PR #$number" "Codex left comments 💬"
        return 1
    end

    echo "✅ Codex finished reviewing PR #$number and has no unanswered comments. Requesting a review from @$reviewer..."
    if not gh pr edit $url --add-reviewer $reviewer
        _fl_notify "PR #$number" "Couldn't request a review from @$reviewer ❌"
        return 1
    end

    echo "🐻 Requested a review from @$reviewer on $url"
    _fl_notify "PR #$number" "Requested a review from @$reviewer 🐻"
end
