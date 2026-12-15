function git-clean-branches --description 'Delete merged branches and their clean linked worktrees'
    set -l main_ref refs/heads/(mainBranch)
    set -l merged_refs (command git for-each-ref --merged="$main_ref" --format='%(refname)' refs/heads)
    or return $status

    set -l worktree_fields (
        command git worktree list --porcelain -z | string split0
        test "$pipestatus[1]" -eq 0
    )
    or return $status

    set -l primary_worktree_field "$worktree_fields[1]"
    set -l current_ref (command git symbolic-ref --quiet HEAD)
    set -l worktree_field
    set -l checked_out_refs
    set -l submodule_worktrees
    set -l result 0

    for field in $worktree_fields
        switch "$field"
            case 'worktree *'
                set worktree_field "$field"
            case 'branch *'
                set -l ref (string split -m 1 -f 2 ' ' -- "$field")
                if test "$worktree_field" != "$primary_worktree_field"
                    and not contains -- "$ref" "$main_ref" "$current_ref"
                    and contains -- "$ref" $merged_refs
                    set -l worktree_path (string split -m 1 -f 2 ' ' -- "$worktree_field")
                    if set -l removal_output (LC_ALL=C command git -c status.showUntrackedFiles=normal worktree remove -- "$worktree_path" 2>&1)
                        if set -q removal_output[1]
                            printf '%s\n' $removal_output >&2
                        end
                        continue
                    end

                    # Git uses the same exit code for several worktree removal failures.
                    if contains -- 'fatal: working trees containing submodules cannot be moved or removed' $removal_output
                        set -a submodule_worktrees "$worktree_path"
                    else
                        printf '%s\n' $removal_output >&2
                        set result 1
                    end
                end
                set -a checked_out_refs "$ref"
        end
    end

    if set -q submodule_worktrees[1]
        printf 'Skipped merged worktrees with submodules:\n'
        printf '  %s\n' $submodule_worktrees
    end

    set -l branches_to_delete
    for ref in $merged_refs
        if not contains -- "$ref" "$main_ref" $checked_out_refs
            set -a branches_to_delete "$ref"
        end
    end
    if set -q branches_to_delete[1]
        printf '%s\0' (string replace 'refs/heads/' '' -- $branches_to_delete) | command xargs -0 git branch -d --
        or set result 1
    end

    if contains -- --prune $argv
        command git prune --progress
        or set result 1
        command git remote prune origin
        or set result 1
    end

    return $result
end
