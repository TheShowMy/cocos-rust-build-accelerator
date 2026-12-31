#!/bin/bash
# Rebuild the two macOS modules in a working copy with Creator closed.
set -euo pipefail
cd "$(dirname "$0")"
[ "$(uname -s)" = Darwin ] || { echo '请在 macOS 运行' >&2; exit 1; }
export MACOSX_DEPLOYMENT_TARGET=11.0
target="$PWD/native/target"
cargo test --locked --release --manifest-path native/Cargo.toml --target-dir "$target"
for triple in aarch64-apple-darwin x86_64-apple-darwin; do
    cargo build --locked --release --manifest-path native/Cargo.toml --target "$triple" --target-dir "$target"
done
combine() {
    lipo -create "$target/aarch64-apple-darwin/release/$1" "$target/x86_64-apple-darwin/release/$1" -output "$target/$2"
    # Some Xcode versions only accept one architecture per verification.
    lipo "$target/$2" -verify_arch arm64
    lipo "$target/$2" -verify_arch x86_64
    codesign --force --sign - --timestamp=none "$target/$2"
    codesign --verify --strict --all-architectures "$target/$2"
    cp "$target/$2" "$2"
}
combine libcocos_stage_bench.dylib stage-darwin.node
combine resources resources
chmod 755 resources
