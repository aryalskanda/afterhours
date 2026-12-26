#!/bin/sh
# Builds tmux as one file that needs nothing else installed: install.sh and `cq install` put it in
# ~/.afterhours/bin on a computer without tmux. .github/workflows/tmux.yml builds all four for a
# release. By hand (a Mac build on a Mac, a Linux build wherever Docker runs):
#
#   sh scripts/build-tmux.sh darwin-arm64 dist/tmux-darwin-arm64
#   sh scripts/build-tmux.sh linux-x64 dist/tmux-linux-x64
#
# Everything linked in is built from its own release, pinned by SHA-256. To update one, change its
# version and checksum here, and see whether its license in NOTICE changed.
set -eu

TMUX_URL=https://github.com/tmux/tmux/releases/download/3.8a/tmux-3.8a.tar.gz
TMUX_SHA=fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9
LIBEVENT_URL=https://github.com/libevent/libevent/releases/download/release-2.1.13-stable/libevent-2.1.13-stable.tar.gz
LIBEVENT_SHA=f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c
# How wide each character is. The systems' own tables are older than the emoji Claude Code draws.
UTF8PROC_URL=https://github.com/JuliaStrings/utf8proc/releases/download/v2.12.0/utf8proc-2.12.0.tar.gz
UTF8PROC_SHA=a393fbef160835fb315bc3e91ba8d86f7a73a7cec9e6198b6c60b848b498bfeb
# macOS only, and tmux's own choice there: with macOS 26's allocator the server now and then ended, and
# every task with it, when someone scrolled back hours into a run. With this one it never did (tmux
# issue 5385).
JEMALLOC_URL=https://github.com/jemalloc/jemalloc/releases/download/5.4.0/jemalloc-5.4.0.tar.bz2
JEMALLOC_SHA=200776fac271093e7c2f21edd6d62657ecd2be578d9328633f2a86bfa6ef4f1d
# Linux only: macOS has its own, and can't be linked against anything else for its system calls anyway.
# From GNU, not the maintainer's invisible-mirror.net: the same file, but that site answers GitHub's
# runners with something else, so a release stopped at the checksum.
NCURSES_URL=https://ftp.gnu.org/gnu/ncurses/ncurses-6.6.tar.gz
NCURSES_SHA=355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11

fail() {
  printf 'build-tmux: %s\n' "$*" >&2
  exit 1
}

target="${1:-}"
out="${2:-}"
[ -n "$out" ] || fail "usage: sh scripts/build-tmux.sh <darwin|linux>-<arm64|x64> <file>"
os="${target%-*}"
case "$target" in
  darwin-arm64) cpu=arm64 triple=aarch64-apple-darwin page=14 ;;
  darwin-x64) cpu=x86_64 triple=x86_64-apple-darwin page=12 ;;
  # Alpine 3.24's image for each: Docker keeps only one processor's image under a shared digest.
  linux-arm64) platform=linux/arm64 image=alpine@sha256:1829893486be257df5049ab3b7fc95afbd0fc09d89803cbc580bda1ba5386b29 ;;
  linux-x64) platform=linux/amd64 image=alpine@sha256:0f49f331d9212aff11b932863be4eb01cdf962969aa86dab7d1ee21ac6f5f52b ;;
  *) fail "unknown target: $target" ;;
esac
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"

# Linux: this same script again, in a container whose C library (musl) can be linked in completely.
if [ "$os" = linux ] && [ "${BUILD_TMUX_INSIDE:-}" != 1 ]; then
  exec docker run --rm --platform "$platform" -e BUILD_TMUX_INSIDE=1 -e "OWNER=$(id -u):$(id -g)" \
    -v "$(cd "$(dirname "$0")" && pwd):/scripts:ro" -v "$(dirname "$out"):/out" "$image" \
    sh -c 'apk add --quiet build-base bison linux-headers ncurses curl && exec sh /scripts/build-tmux.sh "$0" "$1"' "$target" "/out/$(basename "$out")"
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
libs="$work/libs"
mkdir -p "$libs/include" "$libs/lib"
jobs="$(getconf _NPROCESSORS_ONLN)"

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'; }

# unpack <url> <sha256>: downloads it, checks it, and goes into its folder.
unpack() {
  file="$work/$(basename "$1")"
  curl -fsSL --retry 3 "$1" -o "$file"
  [ "$(sha256 "$file")" = "$2" ] || fail "$(basename "$1") isn't the file it was: its checksum is $(sha256 "$file")"
  name="$(basename "$1")"
  tar -xf "$file" -C "$work"
  cd "$work/${name%.tar.*}"
}

# Runs a build step quietly: its output only matters when it fails.
quietly() {
  "$@" >"$work/log" 2>&1 || {
    tail -n 60 "$work/log" >&2
    fail "failed: $*"
  }
}

if [ "$os" = darwin ]; then
  # The oldest macOS that cq itself runs on. A newer SDK has functions that one lacks, and configure
  # only sees that they're there: tmux would build fine and not start. These are the ones it looks
  # for; the compiler stops at any other that Apple has dated.
  export MACOSX_DEPLOYMENT_TARGET=13.0
  export ac_cv_func_pipe2=no ac_cv_func_strchrnul=no ac_cv_func_tiparm=no ac_cv_func_tiparm_s=no
  CC="clang -arch $cpu"
  CFLAGS="-O2 -Werror=unguarded-availability-new"
  # Both the same, so configure doesn't call it a cross build: on Apple Silicon, Rosetta runs Intel's checks.
  host="--build=$triple --host=$triple"
else
  CC=gcc
  CFLAGS=-O2
  host=""
fi
export CC CFLAGS
# Nothing of this computer's own: every library is named below.
export PKG_CONFIG=false

echo "libevent"
unpack "$LIBEVENT_URL" "$LIBEVENT_SHA"
# shellcheck disable=SC2086 # $host is two arguments, or none
quietly ./configure $host --prefix="$libs" --disable-shared --enable-static --disable-openssl --disable-mbedtls --disable-samples --disable-libevent-regress --disable-debug-mode
quietly make -j"$jobs" install

echo "utf8proc"
unpack "$UTF8PROC_URL" "$UTF8PROC_SHA"
quietly make -j"$jobs" CC="$CC" CFLAGS="$CFLAGS" libutf8proc.a
cp utf8proc.h "$libs/include/"
cp libutf8proc.a "$libs/lib/"

if [ "$os" = darwin ]; then
  echo "jemalloc"
  unpack "$JEMALLOC_URL" "$JEMALLOC_SHA"
  # shellcheck disable=SC2086
  quietly ./configure $host --prefix="$libs" --disable-shared --enable-static --disable-cxx --disable-doc --with-lg-page="$page"
  quietly make -j"$jobs" install_lib_static install_include
  # It takes over from macOS's allocator by itself, in a function nothing calls: the linker has to be
  # told to keep that.
  export JEMALLOC_CFLAGS="-I$libs/include" JEMALLOC_LIBS="$libs/lib/libjemalloc.a -Wl,-u,_je_zone_register"
  static=--enable-jemalloc
else
  echo "ncurses"
  unpack "$NCURSES_URL" "$NCURSES_SHA"
  # Terminal descriptions: where each distribution keeps them, and the usual ones built in for a
  # computer without any.
  quietly ./configure --prefix="$libs" --without-shared --without-debug --without-ada --without-cxx --without-cxx-binding --without-manpages --without-progs --without-tests --enable-widec --disable-db-install \
    --with-default-terminfo-dir=/usr/share/terminfo --with-terminfo-dirs=/etc/terminfo:/lib/terminfo:/usr/share/terminfo:/usr/lib/terminfo:/usr/local/share/terminfo \
    --with-fallbacks=xterm-256color,xterm,tmux-256color,screen-256color,screen,linux,vt100
  quietly make -j"$jobs" libs
  quietly make install.libs install.includes
  export LIBNCURSESW_CFLAGS="-I$libs/include/ncursesw -I$libs/include" LIBNCURSESW_LIBS="$libs/lib/libncursesw.a"
  static=--enable-static
fi

echo "tmux"
unpack "$TMUX_URL" "$TMUX_SHA"
export LIBEVENT_CORE_CFLAGS="-I$libs/include" LIBEVENT_CORE_LIBS="$libs/lib/libevent_core.a"
export LIBUTF8PROC_CFLAGS="-I$libs/include" LIBUTF8PROC_LIBS="$libs/lib/libutf8proc.a"
# shellcheck disable=SC2086
quietly ./configure $host "$static" --enable-utf8proc --with-TERM=screen-256color --disable-dependency-tracking
quietly make -j"$jobs"
cp tmux "$out"
strip "$out"
chmod 755 "$out"

if [ "$os" = darwin ]; then
  codesign --force --sign - --identifier dev.afterhours.tmux "$out"
  others="$(otool -L "$out" | tail -n +2 | awk '{ print $1 }' | grep -v '^/usr/lib/' || true)"
  [ -z "$others" ] || fail "it needs libraries that aren't on every Mac: $others"
else
  if readelf -l "$out" | grep -q INTERP; then fail "it isn't static"; fi
  chown "$OWNER" "$out"
fi

# It starts a server, runs a program there and reads its screen.
tmux() { "$out" -S "$work/s" -f /dev/null "$@"; }
tmux new-session -d -x 80 -y 24 'echo it runs; sleep 60'
sleep 1
screen="$(tmux capture-pane -p)"
tmux kill-server
case "$screen" in *'it runs'*) ;; *) fail "it doesn't show what a program in it says: $screen" ;; esac
echo "$("$out" -V) for $target: $out ($(($(wc -c <"$out") / 1024)) KB)"
