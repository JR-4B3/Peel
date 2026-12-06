#!/bin/sh
# Installs Peel on Linux and macOS:
#   curl -fsSL https://raw.githubusercontent.com/JR-4B3/Peel/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/JR-4B3/Peel/main/install.sh | sh -s -- --nightly
# It downloads this computer's Peel binary from the newest release on the channel, checks it against
# the release's checksum, and installs it with the release's own installer (peel --install-release).
# Peel has Bun built in. Releases from before that hold only the source; for those it installs Bun
# first and runs src/update.ts install. Releases are built the same way with or without this script.
#
# Everything runs inside main, which is called on the last line. With curl | sh, a download cut off
# part way never reaches that line, so the shell runs nothing.
set -eu

main() {
  repository=${PEEL_REPOSITORY:-JR-4B3/Peel}
  channel=stable
  for argument in "$@"; do
    case $argument in
      --nightly) channel=nightly ;;
      --stable) channel=stable ;;
      *) echo "Unknown option $argument. Use --nightly or --stable." >&2; exit 2 ;;
    esac
  done

  # Peel installs for one account. Under sudo it would land in root's home folder.
  if [ "$(id -u)" = 0 ]; then
    echo "Run Peel's installer as yourself, without sudo. It installs into your home folder." >&2
    exit 1
  fi

  for tool in curl tar; do
    command -v "$tool" >/dev/null 2>&1 || { echo "Peel's installer needs $tool. Install it and run the installer again." >&2; exit 1; }
  done

  case $(uname -s) in Linux) system=linux ;; Darwin) system=darwin ;; *) system= ;; esac
  case $(uname -m) in x86_64 | amd64) cpu=x64 ;; aarch64 | arm64) cpu=arm64 ;; *) cpu= ;; esac
  if [ -n "$system" ] && [ -n "$cpu" ]; then
    case $channel in
      # GitHub's latest release is the newest stable Peel: the engine's and the runtime's releases are not.
      stable) base="https://github.com/$repository/releases/latest/download" ;;
      nightly) base="https://github.com/$repository/releases/download/nightly" ;;
    esac
    name="peel-$system-$cpu.tar.gz"
    work=$(mktemp -d)
    trap 'rm -rf "$work"' EXIT INT TERM
    if curl -fsSL -o "$work/SHASUMS256.txt" "$base/SHASUMS256.txt" && grep -q " $name\$" "$work/SHASUMS256.txt"; then
      curl -fsSL -o "$work/$name" "$base/$name" || { echo "Could not download Peel from GitHub." >&2; exit 1; }
      expected=$(grep " $name\$" "$work/SHASUMS256.txt" | cut -d' ' -f1)
      if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$work/$name" | cut -d' ' -f1); else actual=$(shasum -a 256 "$work/$name" | cut -d' ' -f1); fi
      [ "$actual" = "$expected" ] || { echo "The download did not match its published checksum." >&2; exit 1; }
      mkdir "$work/peel"
      tar -xzf "$work/$name" -C "$work/peel"
      "$work/peel/peel" --install-release --channel "$channel" --archive "$work/$name" --sums "$work/SHASUMS256.txt"
      finish
      return
    fi
    rm -rf "$work"
  fi
  install_with_bun
}

# For a release from before Peel was compiled, which runs on Bun.
install_with_bun() {
  bun=$(command -v bun 2>/dev/null || true)
  bun_home=${BUN_INSTALL:-$HOME/.bun}
  if [ -z "$bun" ] && [ -x "$bun_home/bin/bun" ]; then bun="$bun_home/bin/bun"; fi
  if [ -z "$bun" ]; then
    echo "Peel runs on Bun. Installing Bun from bun.sh first."
    command -v unzip >/dev/null 2>&1 || { echo "Bun's installer needs unzip. Install it and run the installer again." >&2; exit 1; }
    curl -fsSL https://bun.sh/install | bash >/dev/null
    bun="$bun_home/bin/bun"
    [ -x "$bun" ] || { echo "Bun's installer did not leave bun in $bun_home/bin." >&2; exit 1; }
  fi
  # The release's launcher script looks for bun on PATH, so the bun found here must be there too,
  # as an absolute path: the launcher script runs from another folder.
  # CDPATH is cleared and cd's output dropped, because with CDPATH set cd prints the folder too.
  bun_dir=$(CDPATH='' cd -- "$(dirname "$bun")" >/dev/null && pwd)
  bun="$bun_dir/$(basename "$bun")"
  PATH="$bun_dir:$PATH"
  export PATH

  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT INT TERM

  # Bun reads GitHub's answer, because the stable release is the newest v<version> release that is
  # not a prerelease, and GitHub's "latest" release can be the playback engine's.
  PEEL_REPOSITORY=$repository PEEL_CHANNEL=$channel PEEL_WORK=$work "$bun" -e '
const { PEEL_REPOSITORY: repository, PEEL_CHANNEL: channel, PEEL_WORK: work } = process.env;
const api = `https://api.github.com/repos/${repository}/releases`;
// GitHub allows 60 anonymous API calls an hour per address. CI shares addresses, so it passes its token.
const headers = { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) };
const response = await fetch(channel === "nightly" ? `${api}/tags/nightly` : `${api}?per_page=30`, { headers });
if (!response.ok) { console.error(`GitHub answered HTTP ${response.status} when Peel looked for its ${channel} release. Try again later.`); process.exit(1); }
const answer = await response.json();
const release = Array.isArray(answer) ? answer.find(item => !item.draft && !item.prerelease && /^v\d/.test(item.tag_name ?? "")) : answer;
const asset = name => release?.assets?.find(item => item.name === name)?.browser_download_url;
if (!asset("peel.tar.gz") || !asset("SHASUMS256.txt")) { console.error(`There is no ${channel} release of Peel to install, or it is still uploading. Try again later.`); process.exit(1); }
const [archive, sums] = await Promise.all([fetch(asset("peel.tar.gz")), fetch(asset("SHASUMS256.txt"))]);
if (!archive.ok || !sums.ok) { console.error("Could not download Peel from GitHub."); process.exit(1); }
const bytes = await archive.arrayBuffer(), sumsText = await sums.text();
const expected = sumsText.split("\n").map(line => line.trim().split(/\s+/)).find(([, name]) => name === "peel.tar.gz")?.[0];
if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected) { console.error("The download did not match its published checksum."); process.exit(1); }
await Bun.write(`${work}/peel.tar.gz`, bytes);
await Bun.write(`${work}/SHASUMS256.txt`, sumsText);
'

  mkdir "$work/peel"
  tar -xzf "$work/peel.tar.gz" -C "$work/peel"
  # Releases from before --archive ignore it and download the newest release again.
  "$bun" "$work/peel/src/update.ts" install --channel "$channel" --archive "$work/peel.tar.gz" --sums "$work/SHASUMS256.txt"
  finish
}

finish() {
  launcher="$HOME/.local/bin/peel"
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) echo "Add ~/.local/bin to your PATH to run peel by name. Until then, run $launcher." ;;
  esac

  # Signing in opens Apple's sign-in window, so it needs a person at a desktop. With curl | sh the
  # script's input is the download, so the question goes to the terminal directly.
  if [ -z "${CI:-}" ] && (: </dev/tty) 2>/dev/null && { [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || [ "$(uname -s)" = Darwin ]; }; then
    printf 'Sign in to Apple Music now? This downloads the player, about 110 MB. [Y/n] '
    read -r answer </dev/tty || answer=n
    case $answer in
      [Nn]*) echo "Run peel --connect when you are ready, then peel." ;;
      *) "$launcher" --connect </dev/tty && echo "Open Peel from your applications or run peel." ;;
    esac
  else
    echo "Run peel --connect once at a desktop to sign in, then peel."
  fi
}

main "$@"
