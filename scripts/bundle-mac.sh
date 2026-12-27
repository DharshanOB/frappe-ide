#!/usr/bin/env bash
# Build a local debug Benchpress.app from the Zed fork. Nothing is installed, signed with an
# identity, notarized or uploaded. Upstream's script/bundle-mac is not used: it signs, downloads a
# git binary, embeds Zed's provisioning profile and can write to /Applications.
#
#   scripts/bundle-mac.sh [--no-build]      --no-build packages the binaries that are already there
#
# The app is written to <fork>/target/Benchpress.app and must stay inside the fork: a debug build
# reads its settings, themes and icons from the first folder above it that has a .git.
#
# BENCHPRESS_FORK         the fork (default ../Frappe-AI-IDE)
# CARGO_TARGET_DIR        cargo's target directory (default <fork>/target)
# BENCHPRESS_MIN_FREE_GB  stop before building with less free disk than this (default 15)
set -euo pipefail

fail() { echo "bundle-mac: $*" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] || fail "macOS only"
build=1
case "${1:-}" in
  "") ;;
  --no-build) build= ;;
  *) fail "usage: bundle-mac.sh [--no-build]" ;;
esac

here=$(cd "$(dirname "$0")/.." && pwd)
fork=${BENCHPRESS_FORK:-$here/../Frappe-AI-IDE}
[ -f "$fork/crates/zed/Cargo.toml" ] || fail "no Zed fork at $fork; set BENCHPRESS_FORK"
fork=$(cd "$fork" && pwd)
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$fork/target}
out=$fork/target
resources=$fork/crates/zed/resources

# A key of a [section] in the fork's crates/zed/Cargo.toml.
manifest() {
  awk -v section="[$1]" -v key="$2" '
    /^\[/ { inside = ($0 == section) }
    inside && $1 == key { gsub(/^[^"]*"|".*$/, ""); print; exit }' "$fork/crates/zed/Cargo.toml"
}
[ "$(cat "$fork/crates/zed/RELEASE_CHANNEL")" = dev ] || fail "the fork's release channel is not 'dev'"
name=$(manifest package.metadata.bundle-dev name)
id=$(manifest package.metadata.bundle-dev identifier)
version=$(manifest package version)
[ "$name" = Benchpress ] && [ "$id" = dev.benchpress.ide ] \
  || fail "the fork is branded '$name' ($id), not Benchpress (dev.benchpress.ide); is it on the right branch?"
[ -n "$version" ] || fail "no version in the fork's Cargo.toml"

if [ -n "$build" ]; then
  mkdir -p "$CARGO_TARGET_DIR"
  free=$(df -k "$CARGO_TARGET_DIR" | awk 'END { print int($4 / 1048576) }')
  [ "$free" -ge "${BENCHPRESS_MIN_FREE_GB:-15}" ] || fail "only $free GB free; a first build needs about 50 GB"
  (
    cd "$fork"
    cargo build --locked -p zed --bin benchpress
    # Both packages, so that cargo reuses the dependencies built above.
    cargo build --locked -p zed -p cli --bin cli
  )
fi
for binary in benchpress cli; do
  [ -x "$CARGO_TARGET_DIR/debug/$binary" ] || fail "$CARGO_TARGET_DIR/debug/$binary is missing; run without --no-build"
done

mkdir -p "$out"
work=$(mktemp -d "$out/.bundle.XXXXXX")
trap 'rm -rf "${work:?}"' EXIT
app=$work/$name.app
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$work/icon.iconset"

for binary in benchpress cli; do
  # -c clones on APFS, so the copy takes no extra disk space.
  cp -c "$CARGO_TARGET_DIR/debug/$binary" "$app/Contents/MacOS/" 2>/dev/null \
    || cp "$CARGO_TARGET_DIR/debug/$binary" "$app/Contents/MacOS/"
done

for size in 16 32 128 256 512; do
  for scale in 1 2; do
    suffix=$([ $scale = 2 ] && echo @2x || true)
    sips -z $((size * scale)) $((size * scale)) "$resources/app-icon-benchpress@2x.png" \
      --out "$work/icon.iconset/icon_${size}x${size}$suffix.png" >/dev/null
  done
done
iconutil -c icns "$work/icon.iconset" -o "$app/Contents/Resources/$name.icns"

{
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>CFBundleName</key><string>$name</string>
<key>CFBundleDisplayName</key><string>$name</string>
<key>CFBundleIdentifier</key><string>$id</string>
<key>CFBundleExecutable</key><string>benchpress</string>
<key>CFBundleIconFile</key><string>$name</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>CFBundleVersion</key><string>$version</string>
<key>LSMinimumSystemVersion</key><string>12.0</string>
<key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
<key>NSHighResolutionCapable</key><true/>
PLIST
  # No URL scheme (zed:// stays with Zed), and never the default app for a file type.
  sed -e 's/Zed Text Document/Text Document/' -e 's/<string>Default</<string>Alternate</' \
    -e '/CFBundleTypeIconFile/,/<string>/d' -e "s/in Zed /in $name /" "$resources"/info/*.plist
  echo "</dict></plist>"
} > "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist" >/dev/null || fail "the generated Info.plist is not valid"

rm -rf "${out:?}/$name.app"
mv "$app" "$out/"
echo "$out/$name.app"
echo "A debug build for this Mac: do not move it out of $fork, and do not distribute it."
