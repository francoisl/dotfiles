# Use the `gh` CLI tool to watch checks on a pull request, and merge when tests pass
function wmerge
    argparse 'r/repo=' 'w/watch-only' 'f/full' unsub -- $argv
    or return $status
    argparse --min-args=1 -- $argv
    or begin
        echo "Missing argument: PR number"
        echo "Usage: "(status current-command)" [-r|--repo <org/repo>] [-w|--watch-only] [-f|--full] [--unsub] <prNumber>"
        return 1
    end

    set -l repoArgs
    if set -ql _flag_repo
        echo "Using repo $_flag_repo"
        set repoArgs --repo $_flag_repo
    end

    set -l prNumber $argv[1]

    set -l watchCommand gh pr checks $prNumber $repoArgs
    if not set -ql _flag_full
        set -a watchCommand --fail-fast
    end
    set -a watchCommand --watch -i 4

    echo "👀 Checking PR status - $watchCommand"
    command $watchCommand
    set -l checkStatus $status
    notify "PR #$prNumber checks"

    # Beep a few times to notify checks are done
    for i in (seq 3); echo -n \a; sleep 0.1; end
    if test -f ~/code/dotfiles/misc/sounds/wololo.mp3
        afplay ~/code/dotfiles/misc/sounds/wololo.mp3 &
    end

    if test $checkStatus -ne 0
        echo -e "\n❌ Failed to check PR status"
        return $checkStatus
    end

    echo -e "\n🚀 Checks passed"
    if set -ql _flag_watch_only
        return 0
    end

    set -l mergeCommand gh pr merge $prNumber $repoArgs -m --delete-branch
    echo "Merging command - $mergeCommand"
    command $mergeCommand
    set -l mergeStatus $status
    notify "PR #$prNumber merge"
    if test $mergeStatus -ne 0
        echo -e "\n❌ Failed to merge PR $prNumber"
        return $mergeStatus
    end

    set -l issueUrls
    if set -ql _flag_unsub
        # Skip example links in hidden PR template comments.
        set -l prDetails (command gh pr view $prNumber $repoArgs --json state,body \
            --jq '.state, (.body | gsub("<!--.*?-->"; ""; "m"))')
        or begin
            echo "Couldn't verify PR $prNumber's merge or read its body. Skipped unsubscribing." >&2
            return 1
        end

        if test "$prDetails[1]" != MERGED
            echo "PR $prNumber hasn't merged yet. Skipped unsubscribing." >&2
            return 1
        end

        set -l issueLinkPattern '\$\h*<?(https://github\.com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+/issues/[1-9][0-9]*)(?=/?(?:[?#>),\]]|\.?(?:\s|$)))'
        set issueUrls (printf '%s\n' $prDetails[2..-1] | string match --all --regex --groups-only -- "$issueLinkPattern" | sort -fu)
    end

    echo -e "\n✅ PR $prNumber merged successfully"
    set -l unsubStatus 0
    for issueUrl in $issueUrls
        ghin "$issueUrl" none
        or begin
            set unsubStatus 1
            echo "Couldn't unsubscribe from $issueUrl." >&2
        end
    end
    return $unsubStatus
end


complete -c wmerge -f -s w -l watch-only -d "Watch only, don't merge"
complete -c wmerge -f -s f -l full -d "Wait for all tests to complete, regardless of any one failing"
complete -c wmerge -f -l unsub -d "Unsubscribe from dollar-prefixed issue links after merging"

# Completion for `-r`/`--repo` - lists available git repos as options, and pipes into fzf for convenience
if functions -q list_git_repos; and command -q fzf
    complete -c wmerge -s r -l repo -r -f -a "(list_git_repos | fzf | cat)" -d "Which repo the PR belongs to"
end
