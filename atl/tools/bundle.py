#!/usr/bin/env python3
"""Builds Peel's ATL runtime: ATL, art_standalone, bionic_translation, headless Weston and every
library they load, copied out of the Alpine build container so they run on any Linux through
Alpine's own musl loader, which the commands in bin/ start with the runtime's library folders.

usage (as root in the build container, after the ATL build is installed to /usr):
    python3 bundle.py OUT
OUT/ then holds the runtime in the container's own layout (OUT/usr/lib/art/libart.so and so on),
bin/ with the commands Peel starts, and manifest.txt.

Libraries ATL links but never calls while it plays (WebKit, FFmpeg, Mesa, speech-dispatcher, and
GTK's GStreamer, CUPS and PDF font parts) are replaced by stubs whose functions return 0, which
keeps about 620 MB of their dependencies out of the runtime. Every ELF file is stripped, and the runtime works from any folder.
"""
import glob, os, re, shutil, stat, subprocess as sp, sys, tempfile

OUT = os.path.abspath(sys.argv[1])
LOADER = "/lib/ld-musl-x86_64.so.1"
# libweston's folder carries its major version, which changes with Alpine's Weston.
WESTON_MODULES = sorted(glob.glob("/usr/lib/libweston-*/headless-backend.so"))[-1].rsplit("/", 1)[0]
SEARCH = ["/usr/lib/art", "/usr/lib", "/lib", "/usr/lib/java/dex/art/natives", "/usr/lib/java/dex/android_translation_layer/natives", "/usr/lib/pipewire-0.3", "/usr/lib/weston", WESTON_MODULES]

# Files that start a process or that something dlopen()s by path.
ROOTS = [
    "/usr/bin/android-translation-layer", "/usr/bin/dex2oat", "/usr/bin/weston",
    f"{WESTON_MODULES}/headless-backend.so", "/usr/lib/weston/kiosk-shell.so",
    "/usr/lib/alsa-lib/libasound_module_pcm_pipewire.so",
    "/usr/lib/spa-0.2/support/libspa-support.so", "/usr/lib/spa-0.2/audioconvert/libspa-audioconvert.so",
    *[f"/usr/lib/pipewire-0.3/libpipewire-module-{m}.so" for m in
      ("protocol-native", "client-node", "client-device", "adapter", "metadata", "rt", "session-manager")],
    *glob.glob("/usr/lib/art/*.so"), *glob.glob("/usr/lib/java/dex/**/*.so", recursive=True),
    *glob.glob("/usr/lib/lib*_bio.so.0"),
]
# Folders copied as they are. ALSA needs none of /usr/share/alsa: it reads only etc/peel/asound.conf.
DATA = ["/usr/lib/java/dex", "/usr/share/atl", "/usr/share/bionic_translation", "/usr/share/X11/xkb",
        "/usr/share/pipewire/client.conf", "/etc/fonts", *glob.glob("/usr/share/icu/*/icudt*.dat")]
# The stubbed libraries by name without the version after ".so.", which changes with Alpine's.
STUB_NAMES = {"libwebkitgtk-6.0", "libjavascriptcoregtk-6.0", "libavcodec", "libswscale",
              "libspeechd", "libEGL", "libGL", "libGLESv2", "libgbm",
              # GTK's video playback, printing and PDF fonts.
              "libgstreamer-1.0", "libgstplay-1.0", "libgstvideo-1.0", "libgstgl-1.0",
              "libgstallocators-1.0", "libcups", "libharfbuzz-subset"}


def stub(name):
    return name.split(".so")[0] in STUB_NAMES


def elf(path):
    with open(path, "rb") as f:
        return f.read(4) == b"\x7fELF"


def needed(path):
    out = sp.run(["readelf", "-dW", path], capture_output=True, text=True).stdout
    return re.findall(r"\(NEEDED\)\s+Shared library: \[(.+?)\]", out)


def find(name):
    for d in SEARCH:
        p = os.path.join(d, name)
        if os.path.exists(p):
            return p
    raise SystemExit(f"{name} not found")


def symbols(path, defined):
    """Dynamic symbols of path: name -> (type, size), the defined ones or the undefined ones."""
    out = sp.run(["readelf", "--dyn-syms", "-W", path], capture_output=True, text=True).stdout
    found = {}
    for line in out.splitlines():
        f = line.split()
        if len(f) < 8 or not f[0].rstrip(":").isdigit():
            continue
        name = f[7].split("@")[0]
        if (f[6] != "UND") == defined and name:
            found[name] = (f[3], int(f[2], 0) if f[2].startswith("0x") else int(f[2]))
    return found


# The libraries the roots load, without what only the stubbed libraries need.
files, queue, stubbed = {}, [r for r in ROOTS if os.path.exists(r)], set()
while queue:
    path = os.path.normpath(queue.pop())
    if path in files:
        continue
    files[path] = True
    for name in needed(path):
        if stub(name):
            stubbed.add(name)
        elif name.startswith("libc.musl"):
            continue
        else:
            queue.append(find(name))

if os.path.exists(OUT):
    shutil.rmtree(OUT)
os.makedirs(OUT)


def place(src, dest=None):
    dest = OUT + (dest or src)
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.copy2(os.path.realpath(src), dest)
    return dest


copied = [place(p) for p in files]
place(LOADER, "/lib/ld-musl-x86_64.so.1")
for d in DATA:
    if os.path.isdir(d):
        shutil.copytree(d, OUT + d, symlinks=False, dirs_exist_ok=True)
    elif os.path.exists(d):
        place(d)
place("/etc/ssl/certs/java/cacerts", "/usr/share/ssl/certs/java/cacerts")
schemas = OUT + "/usr/share/glib-2.0/schemas"
os.makedirs(schemas)
for x in glob.glob("/usr/share/glib-2.0/schemas/org.gtk.gtk4.*.xml"):
    shutil.copy(x, schemas)
sp.run(["glib-compile-schemas", schemas], check=True)
for x in glob.glob(schemas + "/*.xml"):
    os.remove(x)

# Stubs: every symbol that the runtime imports and that only a stubbed library or a library it
# loads defines returns 0 or is zeroed data. musl resolves symbols across all loaded libraries, so
# ATL also uses symbols of libraries it does not name itself.
imports, kept = {}, set(symbols(LOADER, defined=True))
for p in copied:
    if elf(p):
        imports.update(symbols(p, defined=False))
        kept |= set(symbols(p, defined=True))
missing = set(imports) - kept


def tree(name, seen):
    if name in seen or name.startswith("libc.musl"):
        return {}
    seen.add(name)
    found = dict(symbols(find(name), defined=True))
    for n in needed(find(name)):
        for k, v in tree(n, seen).items():
            found.setdefault(k, v)
    return found


with tempfile.TemporaryDirectory() as tmp:
    for name in sorted(stubbed):
        real = tree(name, set())
        lines = ["/* stub generated by Peel's atl/tools/bundle.py */"]
        for sym in sorted(set(real) & missing):
            missing.discard(sym)
            kind, size = real[sym]
            lines.append(f"char {sym}[{max(size, 8)}] __attribute__((aligned(16)));" if kind == "OBJECT"
                         else f"void *{sym}(void) {{ return 0; }}")
        c = os.path.join(tmp, name + ".c")
        open(c, "w").write("\n".join(lines) + "\n")
        sp.run(["cc", "-shared", "-fPIC", "-O1", "-w", "-o", OUT + "/usr/lib/" + name, f"-Wl,-soname,{name}", c], check=True)
        copied.append(OUT + "/usr/lib/" + name)

# Strip. The libraries are found through the loader's --library-path in the commands below:
# patchelf --set-rpath moves sections, and GTK's built-in resources then no longer load.
lib_dirs = sorted({os.path.dirname(find(n)) for p in files for n in needed(p) if not stub(n) and not n.startswith("libc.musl")} | {"/usr/lib", "/lib"})
for p in copied:
    if elf(p):
        os.chmod(p, os.stat(p).st_mode | stat.S_IWUSR)
        sp.run(["strip", "--strip-unneeded", p], check=True)

# ALSA reads only this file (ALSA_CONFIG_PATH), never the host's /etc/alsa or ~/.asoundrc, whose
# plugins are built for the host's C library.
os.makedirs(OUT + "/etc/peel")
with open(OUT + "/etc/peel/asound.conf", "w") as f:
    f.write("pcm.!default { type pipewire }\nctl.!default { type pipewire }\n")

# Commands. Each one runs its program through the runtime's loader and points the libraries that
# look for files at fixed paths into the runtime. dex2oat is found through PATH when ART compiles
# an app, so the ATL command puts bin/ first in PATH.
icu = os.path.dirname(glob.glob("/usr/share/icu/*/icudt*.dat")[0])
settings = {
    "android-translation-layer": {
        "PATH": "$root/bin:$PATH", "ICU_DATA": "$root" + icu, "XDG_DATA_DIRS": "$root/usr/share",
        "FONTCONFIG_FILE": "$root/etc/fonts/fonts.conf", "GSETTINGS_SCHEMA_DIR": "$root/usr/share/glib-2.0/schemas",
        "GIO_MODULE_DIR": "$root/usr/lib/gio/modules", "ALSA_CONFIG_PATH": "$root/etc/peel/asound.conf",
        "ALSA_PLUGIN_DIR": "$root/usr/lib/alsa-lib", "PIPEWIRE_MODULE_DIR": "$root/usr/lib/pipewire-0.3",
        "SPA_PLUGIN_DIR": "$root/usr/lib/spa-0.2", "PIPEWIRE_CONFIG_DIR": "$root/usr/share/pipewire"},
    "dex2oat": {"ICU_DATA": "$root" + icu},
    "weston": {"XKB_CONFIG_ROOT": "$root/usr/share/X11/xkb",
               "WESTON_MODULE_MAP": f"headless-backend.so=$root{WESTON_MODULES}/headless-backend.so;"
                                    "kiosk-shell.so=$root/usr/lib/weston/kiosk-shell.so"},
}
os.makedirs(OUT + "/bin")
libs = ":".join("$root" + d for d in lib_dirs)
for name, env in settings.items():
    with open(f"{OUT}/bin/{name}", "w") as f:
        f.write('#!/bin/sh\nroot=$(cd "$(dirname "$0")/.." && pwd)\n')
        f.write("".join(f'export {k}="{v}"\n' for k, v in env.items()))
        f.write(f'exec "$root/lib/ld-musl-x86_64.so.1" --library-path "{libs}" "$root/usr/bin/{name}" "$@"\n')
    os.chmod(f"{OUT}/bin/{name}", 0o755)

total = 0
with open(OUT + "/manifest.txt", "w") as m:
    for dirpath, _, names in os.walk(OUT):
        for n in sorted(names):
            p = os.path.join(dirpath, n)
            total += os.path.getsize(p)
            m.write(os.path.relpath(p, OUT) + "\n")
print(f"{len(copied)} ELF and data files, {len(stubbed)} stubs ({', '.join(sorted(stubbed))}), {total / 2**20:.0f} MB")
