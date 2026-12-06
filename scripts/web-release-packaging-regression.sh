#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 3 ]]; then
  echo 'Usage: bash scripts/web-release-packaging-regression.sh COMMIT PRIMARY_DIR REBUILD_DIR' >&2
  exit 1
fi

commit="$(git rev-parse --verify --end-of-options "$1^{commit}")"
version="$(git cat-file blob "$commit:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
compatibility="rai-web-v${version}.tar.gz"
runtime="rai-web-runtime-v${version}.tar.gz"
verification="rai-web-verification-v${version}.tar.gz"
archives=("$compatibility" "$runtime" "$verification")
products=("${archives[@]}" SHA256SUMS SHA256SUMS.split)

shopt -s dotglob nullglob
for build in "$2" "$3"; do
  (
    cd -- "$build"
    entries=(*)
    if [[ ${#entries[@]} -ne ${#products[@]} ]]; then
      echo 'Unexpected Web release artifact count' >&2
      exit 1
    fi
    for name in "${products[@]}"; do
      [[ -f "$name" && ! -L "$name" ]]
    done
    cmp -- SHA256SUMS <(sha256sum --binary -- "$compatibility")
    cmp -- SHA256SUMS.split <(sha256sum --binary -- "$runtime" "$verification")
    for archive in "${archives[@]}"; do
      # Drain the stream so the gzip CRC is checked after Git reads the pax header.
      source_commit="$(gzip -dc -- "$archive" | { git get-tar-commit-id && cat >/dev/null; })"
      if [[ "$commit" != "$source_commit" ]]; then
        echo "$archive names source commit $source_commit, expected $commit" >&2
        exit 1
      fi
    done
  )
done

for name in "${products[@]}"; do
  cmp -- "$2/$name" "$3/$name"
done

(
  cd -- "$2"
  printf '### Reproducible Web release\n\nSource commit `%s`\n\n' "$commit"
  printf '| Archive | Compressed bytes | SHA-256 |\n| --- | ---: | --- |\n'
  for archive in "${archives[@]}"; do
    checksum="$(sha256sum < "$archive")"
    printf '| `%s` | %s | `%s` |\n' "$archive" "$(wc -c < "$archive")" "${checksum%% *}"
  done
  printf '| Runtime and verification total | %s | |\n' "$(( $(wc -c < "$runtime") + $(wc -c < "$verification") ))"
) | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
