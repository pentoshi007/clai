#!/usr/bin/env sh
set -eu

# clai installer for macOS / Linux.
# Downloads a release binary, verifies its SHA256 against the published
# checksums file (clai-bun-<platform>-<arch>.sha256) on the release page,
# and installs it into /usr/local/bin (or $CLAI_BIN_DIR).
#
# Binaries are served from the Cloudflare R2 mirror (fast, global) with
# automatic fallback to GitHub Releases; checksums are fetched from GitHub
# Releases first so a compromised mirror cannot substitute both artifacts.
#
# Skip checksum verification at your own risk by exporting
# CLAI_SKIP_CHECKSUM=1, but the default is to fail closed.
# Override the mirror with CLAI_DOWNLOAD_BASE or disable it with
# CLAI_NO_MIRROR=1.

repo="${CLAI_REPO:-pentoshi007/clai}"
version="${CLAI_VERSION:-latest}"
bin_dir="${CLAI_BIN_DIR:-/usr/local/bin}"
skip_checksum="${CLAI_SKIP_CHECKSUM:-0}"
mirror_base="${CLAI_DOWNLOAD_BASE:-https://downloads.clai.aniketpandey.website}"
mirror_base="${mirror_base%/}"
no_mirror="${CLAI_NO_MIRROR:-0}"

fetch() {
  if command -v curl >/dev/null 2>&1 && curl -fsSL "$1" -o "$2"; then
    return 0
  fi
  command -v wget >/dev/null 2>&1 && wget -q -O "$2" "$1"
}

if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
  echo "clai needs curl or wget to download the release. Install one of them and retry." >&2
  exit 1
fi

os="$(uname -s | tr '[:upper:]' '[:lower:]')"
arch="$(uname -m)"
case "$arch" in
  x86_64|amd64) arch="x64" ;;
  arm64|aarch64) arch="arm64" ;;
  *) echo "Unsupported arch: $arch" >&2; exit 1 ;;
esac

case "$os" in
  darwin) platform="darwin" ;;
  linux) platform="linux" ;;
  *) echo "Unsupported OS: $os. Use install.ps1 for Windows." >&2; exit 1 ;;
esac

if [ "$platform" = "darwin" ] && [ "$arch" = "x64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = "1" ]; then
  arch="arm64"
fi

if [ "$platform" = "linux" ] && ldd --version 2>&1 | grep -qi musl; then
  echo "This system uses musl libc (for example Alpine Linux); clai release binaries need glibc." >&2
  echo "Install the npm package instead (Classic UI on musl): npm i -g @pentoshi/clai" >&2
  exit 1
fi

name="clai-bun-${platform}-${arch}"
sum_name="${name}.sha256"

if [ "$version" = "latest" ]; then
  gh_url="https://github.com/${repo}/releases/latest/download/${name}"
  gh_sum_url="https://github.com/${repo}/releases/latest/download/${sum_name}"
  mirror_url="${mirror_base}/latest/${name}"
  mirror_sum_url="${mirror_base}/latest/${sum_name}"
else
  case "$version" in v*) ;; *) version="v${version}" ;; esac
  gh_url="https://github.com/${repo}/releases/download/${version}/${name}"
  gh_sum_url="https://github.com/${repo}/releases/download/${version}/${sum_name}"
  mirror_url="${mirror_base}/${version}/${name}"
  mirror_sum_url="${mirror_base}/${version}/${sum_name}"
fi

work="$(mktemp -d)"
tmp="$work/clai"
cleanup() {
  rm -f "$tmp" "$work/download.gz" "$work/checksum" 2>/dev/null || true
  rmdir "$work" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

download() {
  if [ "$no_mirror" != "1" ] && fetch "${mirror_url}$1" "$2"; then
    return 0
  fi
  fetch "${gh_url}$1" "$2"
}

checksum() {
  if ! fetch "$1" "$work/checksum"; then
    [ "$no_mirror" != "1" ] && fetch "$2" "$work/checksum" || return 1
  fi
  awk 'NR == 1 && length($1) == 64 && $1 !~ /[^0-9a-fA-F]/ {print tolower($1); ok=1} END {exit !ok}' "$work/checksum"
}

digest() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

download_compressed() {
  command -v gzip >/dev/null 2>&1 || return 1
  compressed="$(checksum "$gh_url.gz.sha256" "$mirror_url.gz.sha256")" || return 1
  download ".gz" "$work/download.gz" || return 1
  [ "$(digest "$work/download.gz")" = "$compressed" ] || return 1
  gzip -dc "$work/download.gz" > "$tmp" || return 1
  [ "$(digest "$tmp")" = "$expected" ]
}

echo "⬇ Downloading clai for ${platform}-${arch}..."
if [ "$skip_checksum" = "1" ]; then
  download "" "$tmp"
else
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    echo "Neither sha256sum nor shasum found; cannot verify checksum." >&2
    exit 1
  fi
  if ! expected="$(checksum "$gh_sum_url" "$mirror_sum_url")"; then
    echo "Could not obtain a valid checksum from ${gh_sum_url}." >&2
    exit 1
  fi
  if ! download_compressed 2>/dev/null; then
    echo "Using the uncompressed executable..."
    rm -f "$work/download.gz"
    download "" "$tmp"
    if [ "$(digest "$tmp")" != "$expected" ]; then
      echo "Checksum mismatch!" >&2
      exit 1
    fi
  fi
  echo "✓ checksum ok ($expected)"
fi

chmod +x "$tmp"

if mkdir -p "$bin_dir" 2>/dev/null && [ -w "$bin_dir" ]; then
  mv "$tmp" "$bin_dir/clai"
elif command -v sudo >/dev/null 2>&1; then
  echo "Installing to $bin_dir (requires sudo)..."
  sudo mkdir -p "$bin_dir"
  sudo mv "$tmp" "$bin_dir/clai"
else
  echo "⚠ $bin_dir is not writable and sudo is not available; installing to \$HOME/.local/bin instead."
  bin_dir="$HOME/.local/bin"
  mkdir -p "$bin_dir"
  mv "$tmp" "$bin_dir/clai"
fi

if installed_version="$("$bin_dir/clai" --version 2>/dev/null)"; then
  echo "✓ Verified: $installed_version"
else
  echo "⚠ Binary installed but could not verify. Try: $bin_dir/clai --version"
fi

echo "✓ Installed clai to $bin_dir/clai"
case ":${PATH:-}:" in
  *":$bin_dir:"*) ;;
  *) echo "  $bin_dir is not on PATH. Add it with: export PATH=\"$bin_dir:\$PATH\"" ;;
esac
echo "  Run 'clai' to get started."
echo "  For help: clai --help  |  Diagnostics: clai doctor"
