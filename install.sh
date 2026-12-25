#!/bin/sh
# Installs Afterhours on macOS or Linux. On Windows, install.ps1 runs this inside WSL.
#
#   curl -fsSL https://github.com/{{repo}}/releases/latest/download/install.sh | sh
#
# What it does (all you may be asked is your password, by sudo, or on a Mac to click Install):
#   1. gets what Afterhours needs and doesn't find: tmux from its release, as one file in
#      ~/.afterhours/bin (or else with your package manager); git with Apple's command line tools
#      on a Mac, and with your package manager on Linux;
#   2. installs Claude Code if it isn't there;
#   3. downloads Afterhours for this machine and checks it against the release's checksums;
#   4. runs `cq install` (cq in ~/.afterhours/bin, linked into ~/.local/bin, started in the
#      background: a LaunchAgent on macOS, a systemd user service on Linux);
#   5. runs `cq setup`, which signs Claude Code in and connects your Telegram bot.
#
# What it installs besides Afterhours it notes in ~/.afterhours/added, so that `cq uninstall --all`
# can offer to remove that as well.
#
# Settings, as environment variables:
#   AFTERHOURS_VERSION=v0.6.0   install that release instead of the latest
#   AFTERHOURS_BINARY=./cq      install this binary instead of downloading one
#   AFTERHOURS_REPO=owner/repo  where releases come from
#   AFTERHOURS_BASE_URL=…       download from here instead (for tests)
#   AFTERHOURS_NO_SETUP=1       stop after installing; run `cq setup` yourself later
set -eu

repo="${AFTERHOURS_REPO:-{{repo}}}"
home="${CQ_HOME:-$HOME/.afterhours}"

say() { printf '%s\n' "$*"; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
# One thing this installed that wasn't here before, with the package manager that has it, if one does.
note() { (umask 077 && mkdir -p "$home" && printf '%s\n' "$*" >>"$home/added"); }

# Setup talks to the terminal even when this script arrives through a pipe (curl … | sh).
tty_ok() { [ -r /dev/tty ] && [ -w /dev/tty ] && (: </dev/tty) 2>/dev/null; }

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "Afterhours runs on macOS and Linux. On Windows, run this in PowerShell instead:
  irm https://github.com/$repo/releases/latest/download/install.ps1 | iex" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) fail "There's no Afterhours build for $(uname -m)." ;;
esac

say "Afterhours: line up Claude Code tasks from Telegram; they run on this computer while you're away."

# --- Downloads --------------------------------------------------------------------------------
if [ -z "${AFTERHOURS_BINARY:-}" ]; then
  case "$repo" in
    *'{'*) fail "Set AFTERHOURS_REPO=owner/repo: this copy of the script didn't come with a release." ;;
  esac
fi
if [ -n "${AFTERHOURS_BASE_URL:-}" ]; then
  base="$AFTERHOURS_BASE_URL"
elif [ -n "${AFTERHOURS_VERSION:-}" ]; then
  base="https://github.com/$repo/releases/download/$AFTERHOURS_VERSION"
else
  base="https://github.com/$repo/releases/latest/download"
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# A file of the release, and once the checksums of them all.
download() {
  curl -fsSL "$base/$1" -o "$tmp/$1" && { [ -f "$tmp/SHA256SUMS" ] || curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"; }
}
sha256() { if have sha256sum; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'; }
# Whether a downloaded file is the one its checksum is of.
genuine() {
  expected="$(awk -v f="$1" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")"
  [ -n "$expected" ] && [ "$expected" = "$(sha256 "$tmp/$1")" ]
}

# --- 1. What Afterhours needs -----------------------------------------------------------------
# The heading, once, and only when something is missing.
needs() {
  [ -n "${needed:-}" ] || step "1. What Afterhours needs"
  needed=1
}
# The package manager to install with; nothing without one this knows, or without root for it.
package_manager() {
  if [ "$os" = linux ]; then
    for pm in apt-get dnf yum pacman zypper apk xbps-install; do
      have "$pm" || continue
      if [ "$(id -u)" != 0 ] && ! have sudo; then break; fi
      echo "$pm"
      return
    done
  fi
  if have brew; then echo brew; fi
}
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
install_packages() {
  pm="$(package_manager)"
  [ -n "$pm" ] || return 1
  if [ "$pm" = brew ] || [ "$(id -u)" = 0 ]; then say "Installing $* with $pm."; else say "Installing $* with $pm and sudo: it may ask for your password."; fi
  case "$pm" in
    brew) brew install "$@" ;;
    apt-get) as_root apt-get update -qq && as_root apt-get install -y "$@" ;;
    dnf | yum | zypper) as_root "$pm" install -y "$@" ;;
    pacman) as_root pacman -S --needed --noconfirm "$@" ;;
    apk) as_root apk add "$@" ;;
    xbps-install) as_root xbps-install -Sy "$@" ;;
  esac
}

# A Mac always has a git and a compiler, but without Apple's command line tools all they do is open
# Apple's installer. The tools are there once xcode-select names a folder with git in it.
apple_tools() { tools="$(xcode-select -p 2>/dev/null)" && [ -x "$tools/usr/bin/git" ]; }
if [ "$os" = darwin ] && ! apple_tools; then
  needs
  xcode-select --install >/dev/null 2>&1 || true
  say "Apple's command line tools (git and a compiler) are missing. Apple has opened a window on this Mac's screen: click Install there, then Agree."
  say "It takes a few minutes. This goes on by itself when it's done."
  # The SDK is the last part to arrive, and building Afterhours' launcher takes it. Apple's window
  # stays open until it's done. Half a minute without it: it was closed, or never came.
  gone=0
  until apple_tools && xcrun --show-sdk-path >/dev/null 2>&1; do
    if pgrep -f '[I]nstall Command Line Developer Tools.app' >/dev/null; then gone=0; else gone=$((gone + 1)); fi
    [ "$gone" -lt 15 ] || break
    sleep 2
  done
  if apple_tools; then
    say "Apple's tools are installed."
    note apple-tools
  elif ! [ "$(command -v git)" -ef /usr/bin/git ]; then say "They didn't install. There's another git here, so this goes on without them."
  elif [ -x /Library/Developer/CommandLineTools/usr/bin/git ]; then
    fail "Apple's command line tools are on this Mac, but it's set to use others, which aren't. Put that right with
  sudo xcode-select --reset
then run this again."
  else fail "Apple's command line tools didn't install, and Afterhours needs the git in them. Run this again and click Install."
  fi
fi

if [ "$os" = linux ]; then
  missing=""
  for tool in git curl; do have "$tool" || missing="$missing $tool"; done
  if [ -n "$missing" ]; then
    needs
    # shellcheck disable=SC2086 # the list is meant to split into words
    install_packages $missing || true
    for tool in $missing; do if have "$tool"; then note "$tool" "$pm"; fi; done
    have curl || fail "curl isn't here and couldn't be installed, and everything else is downloaded with it. Install it, then run this again."
    have git || say "There's no git, and it couldn't be installed. Afterhours works without it, but tasks then change your files directly instead of on a branch of their own. Install git later to change that, or ask whoever looks after this computer."
  fi
fi

# tmux runs the tasks. The release has it as one file, which takes no password and no Homebrew.
if ! have tmux && [ ! -x "$home/bin/tmux" ]; then
  needs
  tmux="tmux-$os-$arch"
  say "Downloading tmux, which runs the tasks…"
  if { download "$tmux" && genuine "$tmux" && chmod 755 "$tmp/$tmux" && "$tmp/$tmux" -V; } >/dev/null 2>&1; then
    # It goes in place with cq itself, once that's here and checked too.
    mv "$tmp/$tmux" "$tmp/tmux"
  elif [ -n "$(package_manager)" ]; then
    say "That didn't work, so your package manager gets it."
    if install_packages tmux; then note tmux "$pm"; fi
  fi
  have tmux || [ -f "$tmp/tmux" ] || fail "tmux couldn't be downloaded from $base, or installed with a package manager. Check your connection, or install tmux yourself, then run this again."
fi

# --- 2. Claude Code ---------------------------------------------------------------------------
claude_path() {
  if have claude; then command -v claude
  elif [ -x "$HOME/.local/bin/claude" ]; then echo "$HOME/.local/bin/claude"
  else return 1
  fi
}
if ! claude_path >/dev/null; then
  step "2. Claude Code"
  say "Afterhours runs Claude Code, Anthropic's coding assistant, with your own Claude account. Installing it with its official installer, from claude.ai…"
  curl -fsSL https://claude.ai/install.sh | bash
  claude_path >/dev/null || fail "Claude Code didn't install. See https://claude.com/claude-code, then run this again."
  note claude
fi

# --- 3. Afterhours ----------------------------------------------------------------------------
step "3. Afterhours"
asset="cq-$os-$arch"
if [ -n "${AFTERHOURS_BINARY:-}" ]; then
  cp "$AFTERHOURS_BINARY" "$tmp/cq"
else
  say "Downloading ${asset}…"
  download "$asset"
  genuine "$asset" || fail "The download doesn't match its checksum. Nothing was installed."
  mv "$tmp/$asset" "$tmp/cq"
fi

chmod 755 "$tmp/cq"
"$tmp/cq" version >/dev/null 2>&1 || fail "That build doesn't run on this system ($os $arch)."
say "Installing Afterhours $("$tmp/cq" version)…"
mkdir -p "$HOME/.local/bin"
if [ -f "$tmp/tmux" ]; then
  # Only yours, as cq makes it.
  (umask 077 && mkdir -p "$home/bin")
  mv "$tmp/tmux" "$home/bin/tmux"
fi
"$tmp/cq" install

# `cq` in new terminals: ~/.local/bin on the PATH, added to your shell's startup file if it isn't.
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *)
    case "${SHELL:-}" in
      */zsh) rc="$HOME/.zshrc" ;;
      */bash) if [ "$os" = darwin ]; then rc="$HOME/.bash_profile"; else rc="$HOME/.bashrc"; fi ;;
      */fish) rc="" ;;
      *) rc="$HOME/.profile" ;;
    esac
    if [ -n "$rc" ] && ! grep -qs '.local/bin' "$rc"; then
      printf '\n# Afterhours (cq)\nexport PATH="$HOME/.local/bin:$PATH"\n' >>"$rc"
      say "Added ~/.local/bin to your PATH in ${rc#"$HOME"/} (new terminals get it)."
    elif [ -z "$rc" ]; then
      say "Add ~/.local/bin to your PATH: fish_add_path ~/.local/bin"
    fi
    ;;
esac

# --- 4. Setup ---------------------------------------------------------------------------------
cq="$home/bin/cq"
[ -x "$cq" ] || cq="$tmp/cq"
if [ "${AFTERHOURS_NO_SETUP:-}" = 1 ] || ! tty_ok; then
  say ""
  say "Installed. Finish setting up (sign Claude in, connect your Telegram bot) with:"
  say "  cq setup"
  say "To see in your browser what's left to do, with every handy command ready to copy:"
  say "  cq web"
  exit 0
fi
step "4. Setting up (signing Claude in, your Telegram bot)"
"$cq" setup </dev/tty
