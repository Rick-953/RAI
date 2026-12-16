#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'Usage: bash scripts/package-web-release.sh COMMIT OUTPUT_DIR' >&2
  exit 1
fi

commit="$(git rev-parse --verify --end-of-options "$1^{commit}")"
output="$2"
version="$(git cat-file blob "$commit:package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$ ]]; then
  echo 'Invalid release version in package.json' >&2
  exit 1
fi

prefix="rai-v${version}/"
compatibility="rai-web-v${version}.tar.gz"
runtime="rai-web-runtime-v${version}.tar.gz"
verification="rai-web-verification-v${version}.tar.gz"
release_paths=(
  .env.example LICENSE README.md README.zh-CN.md docs resources/tokenizers/deepseek-v4
  agent lib workers public scripts skills server.js user-session-token.js package.json package-lock.json
  experiments/fip1/verify.js experiments/fip1/connection-worker.js experiments/fip1/reference
)
audit_paths=(
  .github/workflows/security.yml .github/workflows/local-agent-release.yml
  browser-extension rai-agent src-tauri rust-toolchain.toml install.sh install.ps1
  CRF-FORMAT.md crf-signature.js verify.js
  experiments/fip1/test experiments/fip1/identity-check.js experiments/fip1/verify-worker.js
  experiments/fip1/README.md experiments/fip1/index.html experiments/fip1/lab.js experiments/fip1/lab.css
)
audit_script_globs=(
  'scripts/**/*-regression.*' 'scripts/**/*-selftest.js' 'scripts/**/*-smoke*.js'
  'scripts/package-web-release.sh'
)
audit_scripts=()
runtime_excludes=()
for pattern in "${audit_script_globs[@]}"; do
  audit_scripts+=(":(glob)$pattern")
  runtime_excludes+=(":(exclude,glob)$pattern")
done
for release_path in "${release_paths[@]}" "${audit_paths[@]}"; do
  git cat-file -e "$commit:$release_path"
done

mkdir -p -- "$output"
# Archive the same bytes even in a checkout that uses CRLF.
archive_command=(git -c core.autocrlf=false -c core.eol=lf archive --format=tar --prefix="$prefix")
"${archive_command[@]}" "$commit" -- "${audit_paths[@]}" "${audit_scripts[@]}" \
  | gzip -n > "$output/$verification"

lockfile_checksum="$(git cat-file blob "$commit:package-lock.json" | sha256sum)"
verification_checksum="$(sha256sum < "$output/$verification")"
metadata="$(printf '%s\n%s\n%s' "$commit" "${lockfile_checksum%% *}" "${verification_checksum%% *}")"$'\n'
"${archive_command[@]}" --add-virtual-file="${prefix}.rai-web-release:$metadata" \
  "$commit" -- "${release_paths[@]}" "${runtime_excludes[@]}" | gzip -n > "$output/$runtime"
"${archive_command[@]}" "$commit" -- "${release_paths[@]}" "${audit_paths[@]}" \
  | gzip -n > "$output/$compatibility"

(
  cd -- "$output"
  for archive in "$compatibility" "$runtime" "$verification"; do
    gzip -t -- "$archive"
    tar -tzf "$archive" > /dev/null
  done
  sha256sum --text -- "$compatibility" > SHA256SUMS
  sha256sum --binary -- "$runtime" "$verification" > SHA256SUMS.split
)
