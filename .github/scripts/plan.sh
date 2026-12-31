#!/usr/bin/env bash
# Decides whether a change needs the test suite. Expects a checkout of depth 2, where HEAD^1 is the base.
set -euo pipefail

if [ "${FULL-}" = true ]; then
  echo tests=true
  exit 0
fi

tests=true
changed=$(git diff --name-only --no-renames HEAD^1 HEAD) || changed=

if [ "$GITHUB_EVENT_NAME" = push ]; then
  # Only main's caches reach pull requests, so a new lockfile still runs here.
  if ! grep -qxF bun.lock <<<"$changed" &&
    [ "$(bash "$(dirname "$0")/tested-tree.sh" check || echo false)" = true ]; then
    tests=false
  fi
elif [ -n "$changed" ]; then
  tests=false
  while IFS= read -r path; do
    case $path in
      # The overlay's token test reads the design sketches.
      docs/design/sketches/*) tests=true ;;
      docs/* | .github/ISSUE_TEMPLATE/*) ;;
      */*) tests=true ;;
      *.md | LICENSE) ;;
      *) tests=true ;;
    esac
  done <<<"$changed"
fi

printf 'tests=%s\n' "$tests"
