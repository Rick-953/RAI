#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo 'Usage: bash scripts/web-release-install-regression.sh ARTIFACT_DIR EMPTY_INSTALL_DIR' >&2
  exit 1
fi

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
artifacts="$(cd -- "$1" && pwd -P)"
mkdir -p -- "$2"
destination="$(cd -- "$2" && pwd -P)"
version="$(cd -- "$root" && node -p 'require("./package.json").version')"
prefix="rai-v${version}"
compatibility="$artifacts/rai-web-v${version}.tar.gz"
runtime="$artifacts/rai-web-runtime-v${version}.tar.gz"
verification="$artifacts/rai-web-verification-v${version}.tar.gz"

(
  cd -- "$artifacts"
  sha256sum -c SHA256SUMS
  sha256sum -c SHA256SUMS.split
)

shopt -s dotglob nullglob
entries=("$destination"/*)
if [[ ${#entries[@]} -ne 0 ]]; then
  echo 'Install regression needs an empty destination' >&2
  exit 1
fi
mkdir -- "$destination/compatibility" "$destination/split"
tar -xzf "$compatibility" -C "$destination/compatibility"
tar -xzf "$runtime" -C "$destination/split"
compatibility_root="$destination/compatibility/$prefix"
runtime_root="$destination/split/$prefix"

(
  cd -- "$runtime_root"
  test ! -e scripts/security-smoke.js
  printf '\n' >> package-lock.json
  if bash scripts/install-web-verification.sh "$verification" > "$destination/wrong-lock.log" 2>&1; then
    echo 'Accepted a different package-lock.json' >&2
    exit 1
  fi
  grep -F 'package-lock.json does not match runtime commit' "$destination/wrong-lock.log"
  cp -- "$compatibility_root/package-lock.json" package-lock.json
  if bash scripts/install-web-verification.sh "$compatibility" > "$destination/wrong-archive.log" 2>&1; then
    echo 'Accepted an unrelated archive as verification files' >&2
    exit 1
  fi
  grep -F 'Verification archive does not match runtime commit' "$destination/wrong-archive.log"
  test ! -e scripts/security-smoke.js

  npm ci --omit=dev
  node "$root/scripts/web-release-runtime-regression.js" .
  bash scripts/install-web-verification.sh "$verification"
  diff -qr -x .rai-web-release -x node_modules -x uploads -x avatars -x database "$compatibility_root" .
  npm ci
  npm run security:smoke:isolated
  case "$(uname -s)" in
    MINGW*|MSYS*) node -p 'require("./package.json").scripts.check' | bash ;;
  esac
)
(
  cd -- "$compatibility_root"
  npm ci
  node "$root/scripts/web-release-runtime-regression.js" .
  npm run security:smoke:isolated
)
printf '\nBoth Web archive layouts passed the clean install and isolated smoke checks.\n'
