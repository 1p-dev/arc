#!/usr/bin/env bash
#
# Refuses a release build whose commit is not on main.
#
#   scripts/ci/release-on-main.sh <sha> [<tag>]
#
# Exit 0 when <sha> is an ancestor of origin/main (or main's tip itself), 1
# with a GitHub ::error:: line naming the tag when it is not, 2 when the
# answer cannot be read. Every tag-triggered build calls this first, through
# .github/workflows/release-on-main.yml, before it builds or publishes
# anything.
#
# Why: pushing a version tag starts the image builds and the npm publish, and
# until 2026-11-19 nothing checked where the tag pointed. v4.0.32, v4.0.33,
# v4.0.34 and v4.0.37 were built from commits that are not on main (task
# T-65fe0b1790f9). A release must be something main already holds, so a
# rollback, a later release and the source a tenant runs all agree.
#
# main is fetched fresh, not read from the checkout: a checkout made before a
# merge would answer for an older main and refuse a commit that just landed.
set -euo pipefail

sha="${1:?usage: release-on-main.sh <sha> [<tag>]}"
tag="${2:-$sha}"

if ! git fetch --quiet --no-tags origin "+refs/heads/main:refs/remotes/origin/main"; then
  echo "::error::release-on-main: could not fetch origin/main, so ${tag} cannot be checked; refusing to build" >&2
  exit 2
fi
if ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then
  echo "::error::release-on-main: commit ${sha} (${tag}) is not in this checkout; refusing to build" >&2
  exit 2
fi

main="$(git rev-parse refs/remotes/origin/main)"
if git merge-base --is-ancestor "$sha" "$main"; then
  echo "release-on-main: ${tag} (${sha}) is on main (origin/main ${main})"
  exit 0
fi

echo "::error::${tag} points at ${sha}, which is not on main (origin/main is ${main}). A release tag must name a commit already merged to main: land the change through a pull request, then tag the merged commit. Nothing was built or published." >&2
exit 1
