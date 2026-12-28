#!/usr/bin/env bash
# Release the next version: ./release.sh (patch), ./release.sh --minor or --major
# Take back a release that failed: ./release.sh --abort
set -euo pipefail

fail() { echo "error: $1" >&2; exit 1; }

# The highest tag, also of those pushed from elsewhere
git fetch --quiet --tags origin
latest=$(git tag --sort=-v:refname | grep -m1 -xE '[0-9]+\.[0-9]+\.[0-9]+')

# Only the tag goes, so that the next release gets its number again; the commits
# stay on main. Not once Mozilla has the version: it takes no number twice.
if [ "${1:-}" = --abort ]; then
  runs="https://api.github.com/repos/tbocek/bookmark-tom/actions/workflows/publish.yml/runs"
  result=$(curl -fsSL "$runs?branch=$latest&head_sha=$(git rev-parse "$latest")&per_page=1" |
    jq -r '.workflow_runs[0] | if . == null then "not started" else .conclusion // "still running" end')
  case "$result" in
    failure|cancelled|timed_out|startup_failure) ;;
    success) fail "$latest is published, there is nothing to abort." ;;
    *) fail "the workflow of $latest has not failed ($result)." ;;
  esac
  mozilla=$(curl -sSL -o /dev/null -w '%{http_code}' \
    "https://addons.mozilla.org/api/v5/addons/addon/tom-s-bookmark-saver/versions/$latest/")
  [ "$mozilla" = 404 ] || fail "Mozilla seems to have $latest already (HTTP $mozilla). Release the next version instead."
  git push --quiet --delete origin "refs/tags/$latest"
  git tag --delete "$latest" >/dev/null
  echo "✓ $latest is taken back."
  exit 0
fi

git diff --quiet HEAD || fail "working tree is not clean. Commit or stash changes first."
[ "$(git branch --show-current)" = main ] || fail "not on main."

# Next version = the highest tag with one part raised
IFS=. read -r major minor patch <<< "$latest"
case "${1:---patch}" in
  --major) new="$((major + 1)).0.0" ;;
  --minor) new="$major.$((minor + 1)).0" ;;
  --patch) new="$major.$minor.$((patch + 1))" ;;
  *) fail "usage: $0 [--patch | --minor | --major | --abort]" ;;
esac

# After each release the workflow commits the version number to main on GitHub.
# That commit has to be here for the push, but is nothing to release.
git merge --quiet --no-edit origin/main
changes=$(git log --oneline --no-merges --invert-grep --grep='^Update version to ' "$latest..HEAD")
[ -n "$changes" ] || fail "nothing to release since $latest. Commit something first."
echo "Releasing $new, since $latest:"
echo "$changes"

# main and the tag together or neither. Not --tags: every tag that reaches
# GitHub is published, also one left over here.
git tag "$new"
if ! git push --quiet --atomic origin main "$new"; then
  git tag --delete "$new" >/dev/null
  fail "push failed, nothing was released."
fi

# The version commit is the workflow's last step, after Mozilla accepted the
# version. If the workflow fails, GitHub sends an email and no commit comes.
echo "Waiting until it is published, usually 3 to 7 minutes ..."
for _ in {1..60}; do
  sleep 15
  git fetch --quiet origin || continue
  if git log --format=%s HEAD..origin/main | grep -qxF "Update version to $new"; then
    git merge --quiet --ff-only origin/main 2>/dev/null || echo "Run git pull before you go on."
    printf '\a✓ %s is published.\n' "$new"
    exit 0
  fi
done
fail "$new is not published after 15 minutes, see https://github.com/tbocek/bookmark-tom/actions
If the workflow failed, ./release.sh --abort takes $new back."
