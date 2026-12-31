#!/usr/bin/env bash
set -euo pipefail

registry=${1:?registry URL required}
for package in shared sdk; do
  (
    cd "packages/$package"
    name=$(jq -er .name package.json)
    version=$(jq -er .version package.json)
    tag=latest
    if [[ "$version" == *-* || "$GITHUB_REF" == refs/heads/* && "$GITHUB_REF" != refs/heads/main ]]; then
      tag=alpha
    fi

    # Check each registry independently so a partial release can resume.
    if published=$(npm view "$name@$version" version --json --registry="$registry"); then
      jq -e --arg version "$version" '. == $version' <<<"$published" >/dev/null
      echo "Already published $name@$version on $registry"
      exit 0
    elif ! jq -e '.error.code == "E404"' <<<"$published" >/dev/null; then
      echo "Unable to check $name@$version on $registry" >&2
      exit 1
    fi
    pnpm publish --registry="$registry" --tag "$tag" --no-git-checks
  )
done
