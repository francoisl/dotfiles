function __pbear_members
    set -l cache_home ~/.cache
    if set -q XDG_CACHE_HOME; and test -n "$XDG_CACHE_HOME"
        set cache_home "$XDG_CACHE_HOME"
    end
    set -l cache_dir "$cache_home/pbear"
    set -l cache_file "$cache_dir/expensify-members"

    if not test -s "$cache_file"; or test -z "$(find "$cache_file" -mtime -1 -print 2>/dev/null)"
        mkdir -p "$cache_dir"; or return 1
        set -l temp_file (mktemp "$cache_dir/members.XXXXXX"); or return 1
        if command gh api --paginate 'orgs/Expensify/members?per_page=100' --jq '.[].login' >"$temp_file"; and test -s "$temp_file"
            mv -f "$temp_file" "$cache_file"
        end
        rm -f "$temp_file"
    end

    test -s "$cache_file"; or return 1
    cat "$cache_file"
end

function __pbear_complete_reviewer
    set -l reviewers (__pbear_members); or return 1
    set -l query (commandline -ct)
    set -l prefix
    if string match -q '@*' -- "$query"
        set prefix @
        set query (string sub -s 2 -- "$query")
    end

    if status is-interactive; and command -q fzf
        set -l selection (printf '%s\n' $reviewers | fzf --no-multi --query "$query")
        or return 1
        test -n "$selection"; or return 1
        printf '%s%s\n' "$prefix" "$selection"
    else
        printf '%s\n' $reviewers | string replace -r '^' "$prefix"
    end
end

complete -c pbear -f
complete -c pbear -n 'test (count (commandline -opc)) -eq 2' -a '(__pbear_complete_reviewer)'
