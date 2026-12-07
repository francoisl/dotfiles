function __git_worktree_handoff_paths
    for field in (command git worktree list --porcelain -z 2>/dev/null | string split0)
        set -l parts (string split -m 1 ' ' -- "$field")
        if test "$parts[1]" = worktree
            printf '%s\0' "$parts[2]"
        end
    end
end

function __git_worktree_handoff_is_checkout --argument-names checkout git_dir
    test "$(command git -C "$checkout" rev-parse --show-toplevel 2>/dev/null)" = "$checkout"
    and test "$(command git -C "$checkout" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$git_dir"
end

function __git_worktree_handoff_check_stash --argument-names stash
    # Stash apply can overwrite ignored files, including a file that blocks a new directory.
    set -l local_paths (
        command git ls-files --others --directory --no-empty-directory -z | string split0
        test "$pipestatus[1]" = 0
    )
    or return $status
    if not set -q local_paths[1]
        return 0
    end

    set -l incoming_paths
    for tree in "$stash" "$stash^2" "$stash^3"
        # The stash's untracked snapshot is a root commit.
        set -l base "$stash^1"
        if test "$tree" = "$stash^3"
            set base
        end
        set -a incoming_paths (
            command git diff-tree --root --no-commit-id -r --name-only --no-renames --diff-filter=AT -z $base "$tree" | string split0
            test "$pipestatus[1]" = 0
        )
        or return $status
    end

    set -l match_args --quiet --regex
    if test "$(command git config --bool core.ignoreCase)" = true
        set -a match_args --ignore-case
    end
    for incoming in $incoming_paths
        set -l incoming_prefix "$(string escape --style=regex -- "$incoming")"
        for local_path in $local_paths
            set local_path "$(string trim --right --chars=/ -- "$local_path")"
            set -l local_prefix "$(string escape --style=regex -- "$local_path")"
            if string match $match_args -- "^$local_prefix(/|\$)" "$incoming"; or string match $match_args -- "^$incoming_prefix(/|\$)" "$local_path"
                printf 'An incoming change would overlap a local file or directory: %s\n' "$local_path" >&2
                return 1
            end
        end
    end
    return 0
end

function git-worktree-handoff --description 'Bring a linked Git worktree into the original checkout'
    argparse --name git-worktree-handoff --max-args 1 h/help -- $argv
    or return $status

    if set -q _flag_help
        printf '%s\n' \
            'Usage: git-worktree-handoff [<branch-or-worktree-path>]' \
            'Check out the linked worktree’s branch (or detached commit) in the original checkout.' \
            'With no argument, use the current linked worktree.' \
            'The original checkout must be clean. The linked checkout stays in place, detached.' \
            'Moves staged, unstaged, and untracked changes, and keeps a recovery stash.' \
            'Ignored files stay in their respective checkouts.'
        return 0
    end

    set -l current "$(command git rev-parse --show-toplevel 2>/dev/null)"
    or begin
        echo 'Run git-worktree-handoff from a Git checkout.' >&2
        return 1
    end

    set -l worktrees (__git_worktree_handoff_paths | string split0)
    set -l main "$worktrees[1]"
    set -l source "$current"
    if set -q argv[1]
        set source "$(path resolve -- "$argv[1]")"
        set -l ref "refs/heads/$argv[1]"
        if command git show-ref --verify --quiet "$ref"
            set -l branch_path "$(command git for-each-ref --format='%(worktreepath)' -- "$ref")"
            if contains -- "$branch_path" $worktrees[2..-1]
                set source "$branch_path"
            end
        end
    end

    if not contains -- "$source" $worktrees[2..-1]
        echo 'Choose a linked worktree by branch or path. Press Tab to see the options.' >&2
        return 1
    end

    set -l git_dir "$(command git rev-parse --path-format=absolute --git-common-dir)"
    or return $status
    for checkout in "$main" "$source"
        if not __git_worktree_handoff_is_checkout "$checkout" "$git_dir"
            printf 'Git checkout is missing or belongs to a different repository: %s\n' "$checkout" >&2
            return 1
        end
    end

    set -l status_args --porcelain --untracked-files=normal --ignore-submodules=none
    set -l main_changes "$(command git -C "$main" status $status_args)"
    or return $status
    if test -n "$main_changes"
        printf 'The original checkout has local changes: %s\n%s\n' "$main" "$main_changes" >&2
        return 1
    end

    set -l head (command git -C "$source" rev-parse --verify HEAD)
    or return $status
    set -l branch "$(command git -C "$source" branch --show-current)"
    or return $status
    set -l switch_args --no-guess --no-recurse-submodules --no-overwrite-ignore
    set -l target --detach "$head"
    if test -n "$branch"
        command git -C "$source" switch $switch_args --detach "$head"
        or return $status
        set target -- "$branch"
    end

    if not command git -C "$main" switch $switch_args $target
        if test -n "$branch"
            command git -C "$source" switch $switch_args -- "$branch"
        end
        return 1
    end
    cd -- "$main"
    or return $status

    set -l source_changes "$(command git -C "$source" status $status_args)"
    or return $status
    if test -n "$source_changes"
        set main_changes "$(command git -C "$main" status $status_args)"
        or return $status
        if test -n "$main_changes"; or test "$head" != "$(command git -C "$main" rev-parse --verify HEAD)"
            printf 'The original checkout changed during the handoff. Edits are still in %s.\n' "$source" >&2
            return 1
        end

        # Stashes are shared across worktrees. Find this one by its own message.
        set -l marker "git-worktree-handoff $fish_pid-"(random)
        command git -C "$source" stash push --include-untracked --message "$marker: "(string escape -- "$source")
        or return $status
        set -l stash (command git -C "$source" stash list --format=%H --fixed-strings --grep="$marker:" -n 1)
        if test -z "$stash"
            printf 'Git could not stash the edits in %s.\n' "$source" >&2
            return 1
        end
        printf 'Kept a recovery stash: %s\n' "$stash"

        if not __git_worktree_handoff_check_stash "$stash"
            echo 'Could not apply the edits safely. They are saved in the recovery stash.' >&2
            return 1
        end
        if test "$head" != "$(command git rev-parse --verify HEAD)"; or test "$branch" != "$(command git branch --show-current)"
            echo 'The original checkout changed during the handoff. Edits are saved in the recovery stash.' >&2
            return 1
        end

        command git -C "$main" stash apply --index "$stash"
        or return $status
        set source_changes "$(command git -C "$source" status $status_args)"
        or return $status
        if test -n "$source_changes"
            printf 'Git could not move these changes; they are still in %s:\n%s\n' "$source" "$source_changes" >&2
            return 1
        end
    end

    printf 'Now in %s\n' "$main"
end
