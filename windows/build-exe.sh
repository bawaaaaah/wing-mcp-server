#!/usr/bin/env bash
# Builds windows/build/WingMCPTray.exe (the tray app that runs this checkout's server on Windows) from
# Linux or macOS. Only needs Go. On Windows, use build-exe.ps1.
#
#   windows/build-exe.sh [--repo 'C:/path/to/wing-mcp-server'] [--arch amd64|arm64]
#
# --repo is the checkout's path on the Windows machine, for an .exe kept outside of it.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo=""
arch="amd64"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) repo="${2:?--repo needs a path}"; shift 2 ;;
    --arch) arch="${2:?--arch needs amd64 or arm64}"; shift 2 ;;
    *) sed -n '2,7s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
  esac
done
if [[ "$arch" != amd64 && "$arch" != arm64 ]]; then
  echo "--arch is amd64 or arm64, not $arch" >&2
  exit 2
fi

ldflags="-H=windowsgui -s -w"
if [[ -n "$repo" ]]; then
  if [[ "$repo" == *[\'\"]* ]]; then
    echo "--repo cannot hold a quote; set repoPath in settings.json instead (see windows/README.md)" >&2
    exit 2
  fi
  ldflags+=" -X 'main.bakedRepo=$repo'"
fi

cd "$here"
go run ./tools/resource -arch "$arch"
CGO_ENABLED=0 GOOS=windows GOARCH="$arch" go build -trimpath -ldflags "$ldflags" -o build/WingMCPTray.exe .
echo "Built $here/build/WingMCPTray.exe ($arch)"
