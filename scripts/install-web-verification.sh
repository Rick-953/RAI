#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo 'Usage: bash scripts/install-web-verification.sh VERIFICATION_ARCHIVE' >&2
  exit 1
fi

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
{
  read -r commit
  read -r lockfile_checksum
  read -r verification_checksum
} < "$root/.rai-web-release"
if [[ ! "$commit" =~ ^[0-9a-f]{40}$ || ! "$lockfile_checksum" =~ ^[0-9a-f]{64}$ || ! "$verification_checksum" =~ ^[0-9a-f]{64}$ ]]; then
  echo 'Invalid Web runtime release metadata' >&2
  exit 1
fi

sha256() {
  if command -v sha256sum >/dev/null; then
    sha256sum < "$1"
  else
    shasum -a 256 < "$1"
  fi
}

actual_lockfile="$(sha256 "$root/package-lock.json")"
if [[ "${actual_lockfile%% *}" != "$lockfile_checksum" ]]; then
  echo "package-lock.json does not match runtime commit $commit" >&2
  exit 1
fi

actual_verification="$(sha256 "$1")"
if [[ "${actual_verification%% *}" != "$verification_checksum" ]]; then
  echo "Verification archive does not match runtime commit $commit" >&2
  exit 1
fi

tar -xkzf "$1" --strip-components 1 -C "$root"
printf 'Installed Web verification files for %s\n' "$commit"
