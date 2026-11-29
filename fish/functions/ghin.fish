function ghin --description "Subscribe to or unsubscribe from a GitHub issue by URL"
    if test (count $argv) -ne 2
        echo 'Usage: ghin <issue-url> <all|none>' >&2
        return 2
    end

    set -l subscription_state
    switch $argv[2]
        case all
            set subscription_state SUBSCRIBED
        case none
            set subscription_state UNSUBSCRIBED
        case '*'
            echo 'Use all or none. To set Status, use Customize on the GitHub issue page.' >&2
            return 2
    end

    set -l issue_parts (string match --regex --groups-only -- '^https://github\.com/([A-Za-z0-9-]+/[A-Za-z0-9_.-]+)/issues/([1-9][0-9]*)/?(?:[?#]\S*)?$' "$argv[1]")
    or begin
        echo 'Expected a GitHub issue URL: https://github.com/OWNER/REPO/issues/123' >&2
        return 2
    end

    set -l repo $issue_parts[1]
    set -l issue_number $issue_parts[2]
    set -l issue_id (gh issue view "$issue_number" --repo "github.com/$repo" --json id --jq .id)
    or return $status

    gh api graphql --hostname github.com --silent \
        --raw-field id="$issue_id" \
        --raw-field state="$subscription_state" \
        --raw-field query='
            mutation($id: ID!, $state: SubscriptionState!) {
                updateSubscription(input: {subscribableId: $id, state: $state}) {
                    subscribable { viewerSubscription }
                }
            }'
    or return $status

    printf 'Set notifications to %s for %s issue %s.\n' "$argv[2]" "$repo" "$issue_number"
end
