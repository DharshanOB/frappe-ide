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
for branch in main dev; do
  git -C "$fork" show-ref --verify --quiet "refs/heads/$branch" || fail "there is no local branch $branch"
done

# The folder that has a branch checked out, or nothing.
checkout_of() {
  git -C "$fork" worktree list --porcelain | awk -v ref="branch refs/heads/$1" '
    /^worktree / { dir = substr($0, 10) } $0 == ref { print dir }'
}

require_clean() {
  [ -z "$(git -C "$1" status --porcelain --untracked-files=no)" ] \
    || fail "uncommitted changes or an unfinished merge in $1"
}

main_dir=$(checkout_of main)
dev_dir=$(checkout_of dev)
[ -n "$dev_dir" ] || fail "dev is not checked out in any worktree; run: git -C '$fork' switch dev"
require_clean "$dev_dir"
[ -z "$main_dir" ] || require_clean "$main_dir"

git -C "$fork" fetch --no-tags upstream "+refs/heads/main:refs/remotes/upstream/main"
old=$(git -C "$fork" rev-parse refs/heads/main)
new=$(git -C "$fork" rev-parse refs/remotes/upstream/main)
git -C "$fork" merge-base --is-ancestor "$old" "$new" \
  || fail "main has commits that upstream does not; it must stay a clean mirror. See: git -C '$fork' log upstream/main..main"

if [ -n "$main_dir" ]; then
  git -C "$main_dir" merge --quiet --ff-only "$new"
else
  git -C "$fork" update-ref -m "sync-upstream: fast-forward" refs/heads/main "$new" "$old"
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
