#!/bin/sh
# CastCode installer: curl -fsSL https://github.com/izevo/castcode/releases/latest/download/install.sh | sh
# Puts castcode in ~/.castcode/bin and adds that folder to PATH in your shell's startup file
# (skip with --no-modify-path). No sudo. CASTCODE_VERSION picks a release (default: latest).
set -eu

fail() { echo "CastCode install failed: $1" >&2; exit 1; }

if [ -n "${CASTCODE_VERSION:-}" ]; then BASE="https://github.com/izevo/castcode/releases/download/v${CASTCODE_VERSION#v}"
else BASE="https://github.com/izevo/castcode/releases/latest/download"; fi

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "unsupported system $(uname -s) (Windows: use install.ps1)" ;;
esac
case "$(uname -m)" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) fail "unsupported CPU $(uname -m)" ;;
esac
# Rosetta: an Apple-silicon Mac running this script as x64 should still get the native build.
[ "$os-$arch" = darwin-x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = 1 ] && arch=arm64
name="castcode-$os-$arch"
# Builds exist for CPUs without AVX2 ("baseline") and for musl libc (Alpine).
if [ "$arch" = x64 ]; then
  if [ "$os" = linux ]; then grep -qw avx2 /proc/cpuinfo 2>/dev/null || name="$name-baseline"
  else sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -qw AVX2 || name="$name-baseline"; fi
fi
[ "$os" = linux ] && { [ -f /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; } && name="$name-musl"

modify_path=1
for a do [ "$a" = --no-modify-path ] && modify_path=0; done

if command -v curl >/dev/null 2>&1; then
  get() { curl -fsSL --retry 3 "$1" -o "$2"; }
elif command -v wget >/dev/null 2>&1; then
  get() { wget -q "$1" -O "$2"; }
else
  fail "need curl or wget"
fi
if command -v sha256sum >/dev/null 2>&1; then
  sum() { sha256sum "$1" | cut -d ' ' -f 1; }
elif command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else
  fail "need shasum or sha256sum to check the download"
fi

tmp="$(mktemp -d)" || fail "cannot make a temporary folder"
trap 'rm -rf "$tmp"' EXIT INT TERM

get "$BASE/SHA256SUMS" "$tmp/SHA256SUMS" 2>/dev/null || fail "cannot download $BASE/SHA256SUMS"
echo "Downloading CastCode (about 240 MB)..."
get "$BASE/$name" "$tmp/$name" || fail "cannot download $BASE/$name"

want="$(awk -v f="$name" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")"
[ -n "$want" ] || fail "$name is not listed in SHA256SUMS"
[ "$(sum "$tmp/$name")" = "$want" ] || fail "checksum mismatch for $name, nothing was installed"

dir="$HOME/.castcode/bin"
mkdir -p "$dir" || fail "cannot create $dir"
chmod +x "$tmp/$name"
mv -f "$tmp/$name" "$dir/castcode" || fail "cannot write $dir/castcode"

case "$name" in *-musl) [ -e /usr/lib/libstdc++.so.6 ] || echo "CastCode needs two system libraries first. Run: apk add libstdc++ libgcc (as root)" ;; esac

# PATH, so `castcode` works in new terminals. One line, added once.
case ":$PATH:" in *":$dir:"*) modify_path=0 ;; esac
if [ "$modify_path" = 1 ]; then
  case "$(basename "${SHELL:-sh}")" in
    zsh) rc="${ZDOTDIR:-$HOME}/.zshrc"; line="export PATH=\"$dir:\$PATH\"" ;;
    bash) rc="$HOME/.bashrc"; [ "$os" = darwin ] && rc="$HOME/.bash_profile"; line="export PATH=\"$dir:\$PATH\"" ;;
    fish) rc="$HOME/.config/fish/config.fish"; line="fish_add_path $dir" ;;
    *) rc="$HOME/.profile"; line="export PATH=\"$dir:\$PATH\"" ;;
  esac
  if ! grep -qsF "$dir" "$rc"; then
    mkdir -p "$(dirname "$rc")" && printf '\n# CastCode\n%s\n' "$line" >> "$rc" && echo "Added $dir to PATH in $rc."
  fi
fi

rm -rf "$tmp"
trap - EXIT INT TERM
echo
echo "CastCode $("$dir/castcode" --version 2>/dev/null | awk '{print $NF}') is installed."
case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Open a new terminal first (or run: exec \$SHELL)." ;;
esac
echo "Next: open TokenCast on your phone and run  castcode pair"
