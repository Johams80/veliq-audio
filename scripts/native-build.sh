#!/usr/bin/env bash
# VELIQ native (Tauri) build for macOS.
#   ./scripts/native-build.sh         check tools, run the Rust tests, build, then launch the app
#   ./scripts/native-build.sh build   same, without launching
#   ./scripts/native-build.sh bundle  release build of VELIQ.app (+ .dmg) in src-tauri/target/release/bundle
# Everything is also written to native-build.log so it can be read back later.
set -uo pipefail
cd "$(dirname "$0")/.."
LOG="$PWD/native-build.log"
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1
MODE="${1:-dev}"
step() { printf '\n==== %s ====\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*"; printf 'VELIQ_BUILD_RESULT=fail\n'; exit 1; }

step "VELIQ native build · $(date) · mode=$MODE"
sw_vers 2>/dev/null; uname -m

step "Xcode command-line tools"
if ! xcode-select -p >/dev/null 2>&1; then
  echo "Not installed. A macOS dialog will offer to install them; accept, wait for it to finish, then run this script again."
  xcode-select --install || true
  fail "Xcode command-line tools missing"
fi
xcode-select -p

step "Rust toolchain"
if [ -f "$HOME/.cargo/env" ]; then . "$HOME/.cargo/env"; fi
if ! command -v cargo >/dev/null 2>&1; then
  echo "Rust is not installed. Installing it for your user account only (rustup, no admin rights needed)…"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal || fail "rustup install"
  . "$HOME/.cargo/env"
fi
rustc --version && cargo --version

step "Node packages"
node --version
[ -d node_modules ] || npm install || fail "npm install"

step "App icons"
if [ ! -f src-tauri/icons/icon.icns ]; then
  npx --yes @tauri-apps/cli@^2 icon public/veliq-mark.svg -o src-tauri/icons || fail "icon generation"
else
  echo "present"
fi

step "Engine core tests (Rust)"
cargo test --manifest-path src-tauri/Cargo.toml -p veliq-core --release 2>&1 | grep -E "^test |test result|panicked|error" || true
cargo test --manifest-path src-tauri/Cargo.toml -p veliq-core --release -q >/dev/null 2>&1 || fail "core tests"

step "Compile the app"
if [ "$MODE" = "bundle" ]; then
  npx --yes @tauri-apps/cli@^2 build || fail "bundle"
  ls -la src-tauri/target/release/bundle/macos 2>/dev/null
  printf 'VELIQ_BUILD_RESULT=ok\n'
  exit 0
fi
cargo build --manifest-path src-tauri/Cargo.toml || fail "cargo build"
printf 'VELIQ_BUILD_RESULT=ok\n'

if [ "$MODE" = "dev" ]; then
  step "Launching VELIQ (close the window or press Ctrl+C here to stop)"
  npx --yes @tauri-apps/cli@^2 dev --no-watch
fi
