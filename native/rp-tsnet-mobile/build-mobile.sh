#!/usr/bin/env bash
set -euo pipefail

# Build the embedded userspace Tailnet (tsnet) native libraries for the Flutter companion app.
#
# Prerequisites:
#   go install golang.org/x/mobile/cmd/gomobile@latest
#   gomobile init
#   - Android: ANDROID_HOME / ANDROID_NDK_HOME installed
#   - iOS:     macOS with Xcode installed
#
# Usage:
#   native/rp-tsnet-mobile/build-mobile.sh android
#   native/rp-tsnet-mobile/build-mobile.sh ios
#   native/rp-tsnet-mobile/build-mobile.sh all

TARGET="${1:-all}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

if ! command -v gomobile >/dev/null 2>&1; then
  echo "gomobile not found. Install with:" >&2
  echo "  go install golang.org/x/mobile/cmd/gomobile@latest && gomobile init" >&2
  exit 1
fi

cd "$SCRIPT_DIR"

build_android() {
  local out="$REPO_ROOT/apps/companion/android/app/libs/rp_tsnet.aar"
  mkdir -p "$(dirname "$out")"
  echo "[rp-tsnet-mobile] Building Android AAR -> $out"
  gomobile bind -v -target=android -androidapi=26 -javapkg=app.rpchat.rptsnet -o "$out" .
}

build_ios() {
  local out="$REPO_ROOT/apps/companion/ios/Frameworks/RpTsnet.xcframework"
  mkdir -p "$(dirname "$out")"
  rm -rf "$out"
  echo "[rp-tsnet-mobile] Building iOS XCFramework -> $out"
  gomobile bind -v -target=ios -o "$out" .
}

case "$TARGET" in
  android) build_android ;;
  ios) build_ios ;;
  all)
    build_android
    if [[ "$(uname -s)" == "Darwin" ]]; then
      build_ios
    else
      echo "[rp-tsnet-mobile] Skipping iOS build (requires macOS + Xcode)"
    fi
    ;;
  *)
    echo "Usage: $0 [android | ios | all]" >&2
    exit 2
    ;;
esac
