#!/usr/bin/env bash
# Bring the Zed fork up to date: fast-forward `main` to upstream, then merge it into `dev`.
# Works in whichever worktrees have those branches checked out. It never pushes.
#
#   scripts/sync-upstream.sh [FORK]     default: $BENCHPRESS_FORK, else ../Frappe-AI-IDE
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

fail() { echo "sync-upstream: $*" >&2; exit 1; }

here=$(cd "$(dirname "$0")/.." && pwd)
fork=${1:-${BENCHPRESS_FORK:-$here/../Frappe-AI-IDE}}
git -C "$fork" rev-parse --git-dir >/dev/null 2>&1 || fail "$fork is not a git repository"
git -C "$fork" remote get-url upstream >/dev/null 2>&1 \
  || fail "no 'upstream' remote; add it: git -C '$fork' remote add upstream https://github.com/zed-industries/zed.git"
has_ref() { git -C "$fork" show-ref --verify --quiet "$1"; }
has_ref refs/heads/dev || fail "there is no local branch dev"
# `git clone --branch dev` leaves main on origin only.
main=refs/heads/main
if ! has_ref "$main"; then
  main=refs/remotes/origin/main
  has_ref "$main" || fail "there is no main, here or on origin; run: git -C '$fork' fetch origin"
fi

# The folder that has a branch checked out, or nothing.
checkout_of() {
  git -C "$fork" worktree list --porcelain | awk -v ref="branch refs/heads/$1" '
    /^worktree / { dir = substr($0, 10) } $0 == ref { print dir }'
}

require_clean() {
  local changes
  changes=$(git -C "$1" status --porcelain --untracked-files=no) || fail "cannot read the state of $1"
  [ -z "$changes" ] || fail "uncommitted changes or an unfinished merge in $1"
}

# Git overwrites ignored files without asking. Refuse if a path that tree $2 adds to the checkout $1
# is taken by a file git does not track, or lies below one.
require_free_paths() {
  local dir=$1 tree=$2 path parent list
  list=$(mktemp)
  git -C "$dir" diff --name-only --no-renames --diff-filter=A -z HEAD "$tree" >"$list" \
    || { rm -f "$list"; fail "cannot compare $dir with upstream"; }
  while IFS= read -r -d '' path; do
    if [ -d "$dir/$path" ] && [ ! -L "$dir/$path" ]; then
      [ -z "$(git -C "$dir" --literal-pathspecs ls-files --others -- "$path" | head -n 1)" ] || break
    elif [ -e "$dir/$path" ] || [ -L "$dir/$path" ]; then
      break
    fi
    parent=$path
    while [[ $parent == */* ]]; do
      parent=${parent%/*}
      if [ -L "$dir/$parent" ] || { [ -e "$dir/$parent" ] && [ ! -d "$dir/$parent" ]; }; then
        git -C "$dir" --literal-pathspecs ls-files --error-unmatch -- "$parent" >/dev/null 2>&1 || break 2
      fi
    done
    path=
  done <"$list"
  rm -f "$list"
  [ -z "$path" ] || fail "upstream adds '$path', but an untracked or ignored file is in its place in $dir; move it away first"
}

main_dir=$(checkout_of main)
dev_dir=$(checkout_of dev)
[ -n "$dev_dir" ] || fail "dev is not checked out in any worktree; run: git -C '$fork' switch dev"
require_clean "$dev_dir"
[ -z "$main_dir" ] || require_clean "$main_dir"

git -C "$fork" fetch --no-tags upstream "+refs/heads/main:refs/remotes/upstream/main"
old=$(git -C "$fork" rev-parse "$main")
new=$(git -C "$fork" rev-parse refs/remotes/upstream/main)
git -C "$fork" merge-base --is-ancestor "$old" "$new" \
  || fail "main has commits that upstream does not; it must stay a clean mirror. See: git -C '$fork' log upstream/main..main"

# What the merge will write to the dev checkout, conflicts included (exit status 1).
merged=$(git -C "$dev_dir" merge-tree --write-tree --no-messages HEAD "$new") || [ $? -eq 1 ] || fail "cannot merge upstream into dev"
require_free_paths "$dev_dir" "${merged%%$'\n'*}"
[ -z "$main_dir" ] || require_free_paths "$main_dir" "$new"

if [ -n "$main_dir" ]; then
  git -C "$main_dir" merge --quiet --ff-only "$new"
else
  # Unlike update-ref, this refuses while a worktree is rebasing or bisecting main.
  git -C "$fork" branch --no-track --force main "$new" || fail "main is in use; nothing was changed"
fi
echo "main: $(git -C "$fork" rev-list --count "$old..$new") new commits, now at ${new:0:10}"

if ! git -C "$dev_dir" merge --ff --no-edit main; then
  {
    echo "sync-upstream: the merge into dev did not finish. main is up to date; dev is unchanged."
    git -C "$dev_dir" diff --name-only --diff-filter=U | sed 's/^/  conflict: /'
    echo "In $dev_dir, resolve the conflicts and run 'git merge --continue', or go back with 'git merge --abort'."
  } >&2
  exit 1
fi
echo "dev: now at $(git -C "$dev_dir" rev-parse --short=10 HEAD). Nothing was pushed."
