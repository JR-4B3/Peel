#!/bin/sh
# Builds Peel's hi-res runtime from source: bionic_translation, art_standalone and ATL at the
# commits below with the patches in atl/patches/, on top of Alpine edge's own packages of them,
# which bring every library they load. Then bundle.py copies it all into one folder, packed as
# peel-hires-runtime-x86_64.tar.zst with its SHA-256 beside it.
#
# usage, in a fresh alpine:edge x86_64 container, with Peel's folder mounted:
#     sh atl/tools/build-runtime.sh OUT
# for example: podman run --rm -v "$PWD:/peel:ro" -v "$PWD/out:/out" alpine:edge sh /peel/atl/tools/build-runtime.sh /out
set -eu -o pipefail
# One command per line: set -e does not stop at a failure inside an && list.

BIONIC=6253dec7f24a57a94039a088cb436d880e92e3be
ART=381138f574985b593eaaa64ad5660cfc4040d4b4
ATL=b87f0455fda749b8138eba52dee45e0105861656

OUT=$(mkdir -p "$1" && cd "$1" && pwd)
PEEL=$(cd "$(dirname "$0")/../.." && pwd)
WORK=/tmp/peel-runtime
NAME=peel-hires-runtime-x86_64

echo https://dl-cdn.alpinelinux.org/alpine/edge/testing >> /etc/apk/repositories
apk add --no-cache \
	android-translation-layer weston weston-backend-headless weston-shell-kiosk pipewire-alsa java-cacerts font-dejavu \
	build-base git meson samurai python3 zip zstd tar bash binutils patch maven \
	openjdk8-jdk openjdk17-jdk \
	bsd-compat-headers elfutils-dev expat-dev icu-dev libandroidfw-dev libbsd-dev libcap-dev libpng-dev libselinux-dev \
	libunwind-dev lz4-dev openssl-dev valgrind-dev wolfssl-jni-dev xz-dev zlib-dev libopensles-standalone-dev \
	pc:alsa pc:egl pc:fontconfig pc:gl pc:glib-2.0 pc:gtk4 pc:gudev-1.0 pc:libavcodec pc:libdrm pc:libportal pc:libsecret-1 \
	pc:libswscale pc:openxr pc:speech-dispatcher pc:sqlite3 pc:vulkan pc:wayland-client pc:wayland-protocols pc:webkitgtk-6.0

fetch() { # name commit
	git init -q "$WORK/$1"
	cd "$WORK/$1"
	git fetch -q --depth 1 "https://gitlab.com/android_translation_layer/$1.git" "$2"
	git checkout -q FETCH_HEAD
	git -c user.name=build -c user.email=build@localhost am -q "$PEEL"/atl/patches/"$1"/*.patch
}

fetch bionic_translation "$BIONIC"
meson setup build --prefix=/usr --buildtype=release
meson compile -C build
meson install -q -C build

fetch art_standalone "$ART"
JAVA_HOME=/usr/lib/jvm/java-1.8-openjdk PATH=/usr/lib/jvm/java-1.8-openjdk/bin:$PATH make -j"$(nproc)" ____PREFIX=/usr ____LIBDIR=lib
make ____PREFIX=/usr ____INSTALL_ETC=/etc ____LIBDIR=lib install

fetch android_translation_layer "$ATL"
export JAVA_HOME=/usr/lib/jvm/java-17-openjdk PATH=/usr/lib/jvm/java-17-openjdk/bin:$PATH
meson setup build --prefix=/usr --buildtype=release -Ddownload_tool_deps=true
meson compile -C build
meson install -q -C build

# The licences of the three projects, and the versions of Alpine's packages the rest comes from.
rm -rf "${OUT:?}/$NAME"
python3 "$PEEL/atl/tools/bundle.py" "$OUT/$NAME"
licences="$OUT/$NAME/usr/share/licenses/peel-hires-runtime"
mkdir -p "$licences"
cp "$WORK/android_translation_layer/LICENSE.txt" "$licences/android_translation_layer.LICENSE.txt"
for f in $(cd "$WORK/art_standalone" && find . -maxdepth 3 \( -name NOTICE -o -name LICENSE -o -name 'MODULE_LICENSE_*' \) | sort); do
	mkdir -p "$licences/art_standalone/$(dirname "$f")"
	cp "$WORK/art_standalone/$f" "$licences/art_standalone/$f"
done
# bionic_translation has no licence file: its sources carry MIT, Apache-2.0 and BSD headers, and NOTE names their origin.
cp "$WORK/bionic_translation/NOTE" "$licences/bionic_translation.NOTE"
{
	echo "bionic_translation $BIONIC, art_standalone $ART, android_translation_layer $ATL, with Peel's atl/patches."
	echo "Every other file comes from these Alpine edge packages (sources: https://gitlab.alpinelinux.org/alpine/aports):"
	apk info -v | sort
} > "$licences/SOURCES.txt"

cd "$OUT"
tar --sort=name --owner=0 --group=0 --numeric-owner -cf - "$NAME" | zstd -19 -T0 -q > "$NAME.tar.zst"
sha256sum "$NAME.tar.zst" > "$NAME.tar.zst.sha256"
cat "$NAME.tar.zst.sha256"
