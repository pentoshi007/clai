set -eu
umask 077
version=0.45.1

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

target() {
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=x64 ;;
    *) fail 'No pinned agent-browser binary for this CPU.' ;;
  esac
  case "$(uname -s)" in
    Darwin) printf 'darwin-%s' "$arch" ;;
    Linux)
      libc=gnu
      if ldd --version 2>&1 | grep -qi musl || [ -f "/lib/ld-musl-$(uname -m).so.1" ]; then
        libc=musl
      fi
      printf 'linux-%s-%s' "$arch" "$libc" ;;
    *) fail 'No pinned agent-browser binary for this OS.' ;;
  esac
}

archive_hash() {
  case "$1" in
    darwin-arm64) echo 3b7c1c18aaef89fb0f4c0753a175357e7eec76a0b825db81ba573392095a931d ;;
    darwin-x64) echo 31d7a4e26ff66ca5a88ae8ae524cc96d707f32cfc9cbf8a990523f5666cb2cae ;;
    linux-arm64-gnu) echo 1d3443581d2c1e6d8e25841235c8c32c22e4a6beb14be83df0400f4148e100a0 ;;
    linux-arm64-musl) echo 7698260575166ae3249751eaf886cb3392ed016f14b9370238143c21437383e9 ;;
    linux-x64-gnu) echo 1ef2edd9df1c5522ccc9b2d68ce3469e17815205025ca41929aee6291a74f7a6 ;;
    linux-x64-musl) echo 14585ff785e5cff4ebfc203ebf6a0c88dafbf12062e75e699008c6d2e96611f8 ;;
    *) fail 'Missing agent-browser checksum.' ;;
  esac
}

verify() {
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum < "$1")
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 < "$1")
  else
    fail 'Need sha256sum or shasum to verify agent-browser.'
  fi
  [ "${actual%% *}" = "$2" ] || fail 'agent-browser archive SHA-256 mismatch; not installing.'
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -q -fsS --max-time 120 --max-filesize 33554432 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -T 120 -O "$2" "$1"
  else
    fail 'Need curl or wget to download agent-browser.'
  fi
}

stage_cli() {
  platform=$(target)
  expected=$(archive_hash "$platform")
  package="cli-$platform"
  download "https://registry.npmjs.org/@agent-browser/$package/-/$package-$version.tgz" "$stage/cli.tgz"
  verify "$stage/cli.tgz" "$expected"
  tar -xzOf "$stage/cli.tgz" package/bin/agent-browser > "$stage/agent-browser"
  chmod 700 "$stage/agent-browser"
  [ "$("$stage/agent-browser" --version)" = "agent-browser $version" ] || fail 'agent-browser failed its version check.'
}

install_core() {
  download "https://registry.npmjs.org/agent-browser/-/agent-browser-$version.tgz" "$stage/core.tgz"
  verify "$stage/core.tgz" a53242fcac9709ea795726da14d622a2dcdd11a7aa7c82749ce16511ce430526
  tar -xzf "$stage/core.tgz" -C "$stage" package/skill-data/core
  mkdir -p "$HOME/.agent-browser"
  mv "$stage/package/skill-data" "$data"
}

dir="${HOME:?Missing home directory}/.local/bin"
binary="$dir/agent-browser"
data="$HOME/.agent-browser/skill-data"
existing=$(command -v agent-browser || :)
if [ -n "$existing" ]; then
  printf '%s\n' "$existing"
  exit 0
fi
if [ -e "$binary" ] || [ -L "$binary" ]; then
  [ -f "$binary" ] && [ -x "$binary" ] || fail "Refusing to replace $binary"
  printf '%s\n' "$binary"
  exit 0
fi
mkdir -p "$dir"
stage=$(mktemp -d "$dir/.agent-browser.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
stage_cli
if [ ! -e "$data" ] && [ ! -L "$data" ]; then
  install_core
fi
ln "$stage/agent-browser" "$binary"
printf '%s\n' "$binary"
