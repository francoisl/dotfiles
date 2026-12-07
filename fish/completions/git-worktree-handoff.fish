function __git_worktree_handoff_complete
    functions --query git-worktree-handoff
    or return

    set -l worktrees (__git_worktree_handoff_paths | string split0)
    set -l git_dir "$(command git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
    or return

    for checkout in $worktrees[2..-1]
        if not __git_worktree_handoff_is_checkout "$checkout" "$git_dir"
            continue
        end

        set -l branch "$(command git -C "$checkout" branch --show-current)"
        or continue
        if test -n "$branch"
            printf '%s\t%s\n' "$branch" "$checkout"
            printf '%s\tBranch: %s\n' "$checkout" "$branch"
        else
            printf '%s\tDetached worktree\n' "$checkout"
        end
    end
end

complete -c git-worktree-handoff -f
complete -c git-worktree-handoff -s h -l help -d 'Show usage'
complete -c git-worktree-handoff -n __fish_use_subcommand -a '(__git_worktree_handoff_complete)'
