# Packaging plan: one installer, no containers

Status: agreed direction (2026-12-04). Steps 1 to 3 are done: releases hold one compiled Peel per system (`scripts/package.ts`), CI builds the runtime (`atl/tools/build-runtime.sh`, `.github/workflows/hires-runtime.yml`), a `hires-runtime-<n>` prerelease holds it, and Peel downloads it. This is the plan to follow when Peel's hi-res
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
   installing Bun. Done (2026-12-06): `scripts/package.ts` cross-compiles `src/main.ts` for
   linux-x64, linux-arm64, darwin-x64, darwin-arm64 and windows-x64 into `peel-<system>-<cpu>.tar.gz`,
   each holding the binary, `engine/`, `assets/`, `version.json` and the launcher scripts. The binary
   also runs the hi-res host (`peel --hires-host`). Releases still carry `peel.tar.gz`, the source
   with a Bun launcher, so installs from before the binary update themselves: their next update
   takes the binary and rewrites the launcher to start it. `install.sh` and `install.ps1` fall back
   to Bun for a release without binaries.
2. **ATL as a separate release asset that Peel downloads itself**, `peel-hires-runtime-x86_64.tar.zst`
   under a `hires-runtime-<n>` prerelease, which Peel's updater ignores:
   - CI builds it inside an Alpine edge container with `atl/tools/build-runtime.sh`, with `atl/patches/` applied.
   - Make it self-contained: ATL, `art_standalone`, `bionic_translation`, their libraries and Alpine's
     musl loader (`ld-musl-x86_64.so.1`), so it runs on any distro without a container. Apple Music
     runs headless, so the host's graphics driver doesn't matter (NVIDIA included).
   - Peel downloads it on `peel --hires setup`, checks it against the SHA-256 that `src/atl.ts` pins
     and unpacks it under `~/.cache/peel/hires/runtime`. `peel --hires update`, and the player's
     start, replace a runtime whose SHA-256 differs from the pinned one.
   - **Never bundle the Apple Music APK.** Keep downloading it on the user's machine.
3. **Isolate ATL's caches.** When Peel starts ATL, set `XDG_CACHE_HOME` to a folder only ATL uses,
   `~/.cache/peel/hires/atl-cache`. Reason: ATL's newer fontconfig (2.18, Alpine) wrote
   `cache-12` files into the shared `~/.cache/fontconfig`. Electron apps (VS Code, Discord)
   then found no fonts and showed blank text. This happened on 2026-12-04, through the `atl_dev`
   container. A Flatpak would avoid it too, but the bundle above fits the opencode model better.

## Checked already (2026-12-04)

- **Relocation works (2026-12-05).** `atl/tools/bundle.py` copies the installed tree out of `atl_dev`
  into one 99 MB folder (41 MB compressed), and Apple Music plays from it on the host through the musl loader,
  bit-perfect at 44.1, 48, 96 and 192 kHz (`scripts/check-hires.ts`). ATL and ART find their files
  relative to `libart.so`, and the commands in the runtime's `bin/` point GTK, ICU, fontconfig,
  ALSA, PipeWire and Weston at the runtime's own files.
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
