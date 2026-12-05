# Packaging plan: one installer, no containers

Status: agreed direction (2026-12-04), not started. This is the plan to follow when Peel's hi-res
backend moves from Waydroid to ATL. Users must never set up a container.

## Benchmark: opencode

Make packaging decisions the way opencode does, since it also uses Bun and OpenTUI.

- It ships one compiled binary per platform (`bun build --compile`). The binary has the Bun runtime
  and the TUI built in and needs only glibc. Users don't install Bun.
- Users get it from GitHub releases with a `curl … | sh` installer. Package managers come later.
- Heavy extras are not in the binary. It downloads them the first time they're needed.

## Plan

1. **Peel as one binary.** In `release.yml`, build `bun build --compile` for each target and upload
   the binaries with SHA-256 sums. `install.sh` and `install.ps1` download the binary and stop
   installing Bun. Today `scripts/package.ts` ships the TypeScript source plus a launcher that needs Bun.
2. **ATL as a separate release asset that Peel downloads itself**, for example
   `peel-hires-atl-linux-x64.tar.zst`:
   - Build it in CI inside the Alpine edge container from `atl/README.md`, with `atl/patches/` applied.
   - Make it self-contained: ATL, `art_standalone`, `bionic_translation`, their libraries and Alpine's
     musl loader (`ld-musl-x86_64.so.1`), so it runs on any distro without a container. Apple Music
     runs headless, so the host's graphics driver doesn't matter (NVIDIA included).
   - Peel downloads it on the first hi-res sign-in, checks it against its SHA-256 sum and unpacks it
     under `~/.cache/peel-hires/`. This works like the Apple Music APK download.
   - **Never bundle the Apple Music APK.** Keep downloading it on the user's machine.
3. **Isolate ATL's caches.** When Peel starts ATL, set `XDG_CACHE_HOME` to a folder only ATL uses,
   for example `~/.cache/peel-hires/atl-cache`. Reason: ATL's newer fontconfig (2.18, Alpine) wrote
   `cache-12` files into the shared `~/.cache/fontconfig`. Electron apps (VS Code, Discord)
   then found no fonts and showed blank text. This happened on 2026-12-04, through the `atl_dev`
   container. A Flatpak would avoid it too, but the bundle above fits the opencode model better.

## Checked already (2026-12-04)

- **Relocation looks feasible from the code, but no test run yet.**
  - ATL finds `api-impl.jar` and `framework-res.apk` relative to where `libart.so` is loaded
    (`dladdr` in `src/main-executable/main.c`).
  - ART finds its root through `ANDROID_ROOT` or `dladdr` (`art/libartbase/base/file_utils.cc`).
  - The `bionic_translation` linker takes `BIONIC_LD_LIBRARY_PATH` and reads its config through `XDG_DATA_DIRS`.
  - Next step: copy the installed tree out of `atl_dev` into a home folder and start Apple Music
    from there on the host through the musl loader.
- **Licenses.**
  - ATL is GPL-3.0. Release builds must come with source, and the patches in `atl/patches/` already cover that.
  - `art_standalone` is AOSP code, mainly Apache-2.0. Its `libcore` comes from OpenJDK under GPL-2.0
    with the Classpath Exception. Ship its NOTICE files.
  - `bionic_translation` has mixed MIT, Apache-2.0 and BSD headers.

## Dev setup until then

ATL is built and run in an Alpine `atl_dev` container. Two guards keep its fontconfig from breaking
Electron apps on the host:

- The container's `/var/cache/fontconfig` is owned by uid 1000, so fontconfig writes there instead
  of the shared home cache. If `atl_dev` is recreated, rerun
  `podman exec --user root atl_dev chown -R 1000:1000 /var/cache/fontconfig`.
- The host's `fontconfig-cache-guard.path` user unit deletes any `cache-12` files that still show
  up in `~/.cache/fontconfig`.
