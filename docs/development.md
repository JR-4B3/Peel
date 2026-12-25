# Developing Peel

## Layout

| Folder | What is there |
| --- | --- |
| `src/` | The terminal app: interface (`ui/`, one file per part of the screen), state (`model.ts`), menus (`menu.ts`), the filter (`filter.ts`), lyrics (`lyrics.ts`), Apple Music API (`apple.ts`), engine client (`engine.ts`), devices (`devices.ts`, `link.ts`, `remote.ts`), SSH helper (`remote-host.ts`), hi-res host (`hires.ts`), updates (`update.ts`) |
| `engine/` | The playback engine: MusicKit JS in castlabs' Electron, controlled over a local HTTP interface with a private key |
| `atl/` | The Linux hi-res player: patches to Android Translation Layer, ART and bionic_translation, and `tools/bundle.py`, which builds the runtime Peel downloads |
| `tests/` | Bun tests. `fixture.ts` is a stand-in for Apple's API and for Peel's engine |
| `scripts/` | Launcher scripts, release packaging, engine signing, and checks that need real hardware |
| `docs/` | How devices work, how to change the interface or build another one ([interface.md](interface.md)), this page, and the roadmap |
| `mobile/` | The phone design and plan |

## Words

The code and its comments use these words in one sense each.

| Word | Meaning |
| --- | --- |
| engine | A player process that Peel sends commands to: the web engine in `engine/`, or the hi-res host. |
| hi-res host | `src/hires.ts` running as its own process, the `peel-hires-host` service where systemd runs. It speaks the engine's protocol and drives Apple Music under ATL (`src/atl.ts`). |
| SSH host | The computer `peel --remote <ssh-host>` controls. `DevicePlayer.sshHost` holds its name. |
| remote Peel | A Peel that controls another computer, over SSH or through the devices popup. |
| controller | Only `PeelControl`, the socket inside ATL (ATL patch 0007) that the hi-res host sends playback commands to. |
| owner | A Peel process that keeps an engine running. When the last one exits, the engine stops. |
| claim | The shared record of which device plays, with a generation number. The highest generation wins. |

## Running from source

```sh
bun install --frozen-lockfile
bun run connect
bun start
```

`bun src/update.ts install [--channel nightly]` installs the newest release from a checkout, the same way `install.sh` and `install.ps1` in the project folder do after they download it. `bash scripts/install-local.sh` (Windows: `scripts\install-local.ps1`) adds a launcher and menu entry that run the checkout instead of a release. A checkout updates through git, not through Peel's updater. `bun run engine` runs the playback engine in the terminal with its log visible, and `PEEL_ENGINE_SHOW=1` shows its window.

On Linux with a systemd user session, the engine runs as the `peel-engine` user unit and the hi-res host as `peel-hires-host`, both in `app-peel.slice`. Without systemd, the engine runs as a detached process and logs to `engine.log` in its profile folder.

## Trying a pull request

`peel --try 118` starts Peel from the code of pull request #118 without a checkout and without changing the installed Peel. `peel --try` without a number takes the open pull request that changed last, and `peel --try main` takes the newest commit on `main` before the nightly release has it. Other options, such as `--local`, pass through to the test build.

`--try` needs an installed Peel that has it. Check that `peel --help` lists `--try`, and update Peel if it does not. An older Peel ignores the option and opens the installed Peel, which looks the same as a test build. A test build shows `#118 be400a9` at the top left of the window and `Test build #118 be400a9` in the terminal's title. Without that label, the installed Peel runs.

`peel --try` runs only pull requests whose branch is in this repository. It refuses a pull request from a fork, and without a number it skips pull requests from forks, since it runs the downloaded code on your computer.

Peel downloads each commit from GitHub once into a `try` folder beside its versions (on Linux `~/.local/share/peel/try`), runs `bun install`, and starts it in the same terminal. It keeps the three test builds used last, every test build that still runs, and the one whose code the hi-res host runs. A new push to the pull request is a new commit, so the same command picks it up. A test build never updates itself, and its version ends in `-try.pr118.<commit>`. Closing it and running `peel` returns to the installed Peel.

With hi-res playback, `peel --try` starts only while no other Peel uses the hi-res host on this computer. Close the other Peel windows first, also Peels that control this computer from another one. A Peel window of a version from before `--try` would otherwise take the hi-res host back from the test build, or keep the test build's code running after it closed.

While a test build runs, `peel --try` keeps a record of it in the `try` folder of the hi-res host's settings (`~/.config/peel-hires-host/try` on Linux). Before the test build starts, `peel --try` restarts the hi-res host with the test build's code, also for a branch older than the installed release. The installed Peel's windows leave that host alone while the record says the test build runs. When the test build closes, `peel --try` stops that host, also when a Peel window opened meanwhile still uses it. That window starts the installed code's host with its next command. When the terminal closed or crashed, the installed Peel's next command restarts the host with the installed code. A test build that controls another computer over SSH uses the Peel installed there.

## Files and variables

| System | Settings and sign-in | Cache | Engine profile |
| --- | --- | --- | --- |
| Linux | `~/.config/peel` | `~/.cache/peel` | `~/.config/peel-engine` |
| macOS | `~/Library/Application Support/peel` | `~/Library/Caches/peel` | `~/Library/Application Support/peel-engine` |
| Windows | `%APPDATA%\peel` | `%LOCALAPPDATA%\peel` | `%LOCALAPPDATA%\peel-engine` |

Release installs live in `~/.local/share/peel`, `~/Library/Application Support/Peel` or `%LOCALAPPDATA%\Peel`, one folder per version under `versions/`, with `current` naming the one the launcher starts.

| Variable | Effect |
| --- | --- |
| `PEEL_PLAYER` | `web` plays through the web engine where hi-res is set up, `hires` forces hi-res. |
| `PEEL_DEVICES=off` | Keeps a Peel off the device network. |
| `PEEL_DEVICE_PORT`, `PEEL_DISCOVERY_PORT` | The device ports, TCP 10770 and UDP 10771. |
| `PEEL_CONFIG_DIR`, `PEEL_CACHE_DIR`, `PEEL_ENGINE_HOME` | Move the folders above. On Linux, `XDG_CONFIG_HOME` and `XDG_CACHE_HOME` do too. |
| `APPLE_MUSIC_USER_TOKEN` | An Apple Music user token instead of the saved one. |
| `PEEL_ENGINE_SHOW=1` | Shows the engine's window. |

`peel --remote <ssh-host>` controls another computer's player over SSH without moving the music, and `peel --local` returns to this computer. [remote-play.md](remote-play.md#ssh) has the details.

Peel reads the library from `api.music.apple.com` with the developer token from the script of Apple's web player, cached in `apple-developer-token.json` until a day before it expires. Apple doesn't document this use and can change or revoke it.

## Tests

```sh
bun run check
bun test
```

The tests drive the real interface through OpenTUI's test renderer. They feed it the same mouse and keyboard sequences a terminal sends and read back the rendered cells. Playback runs against `tests/fixture.ts`, which keeps a queue the way `engine/engine.js` does and records each engine method Peel calls. Apple Music's API is a local server with fixed answers. Nothing reaches Apple, starts a real engine or plays sound.

`tests/hires-host.test.ts` runs the real hi-res host against a simulated controller. `tests/apk-verify.test.ts` signs small APKs with throwaway certificates and checks that a changed byte or another signer fails.

Checks that need real machines:

- `bun scripts/capture-ui.ts` saves the rendered interface at 48, 80, 120 and 160 columns to `evidence/`, with fixture data.
- `bun scripts/verify-devices.ts wait` on one computer and `bun scripts/verify-devices.ts pair` on another pair two real computers over the network and move a queue between stand-in engines. Neither computer's music changes.
- `bun scripts/check-hires.ts` on a computer where `peel --hires setup` ran starts the real hi-res host on a copy of the setup, plays four songs at 44.1, 96, 48 and 192 kHz into a silent sink, and checks that every sample reaches PipeWire unchanged. Then it checks pause, seek and quit.

## Releases

GitHub Actions runs the type check and tests on Linux, macOS and Windows for every pull request and every push to `main` (`.github/workflows/ci.yml`).

- `nightly.yml` runs at 02:17 UTC. When `main` changed, it tests it and publishes it as the `nightly` prerelease. Start it from the Actions tab to build at once.
- `release.yml` runs for a tag such as `v0.2.0`. The tag must match the version in `package.json`. It tests the tag and publishes a stable release.

Both publish `peel.tar.gz`, `SHASUMS256.txt` and `version.json`. `bun scripts/package.ts --channel nightly` builds them locally. One archive serves every system, because Peel runs on Bun and each machine installs its own packages after unpacking. Only the playback engine differs per system, and Peel downloads it itself.

A release install checks its channel when Peel opens, at most every six hours. A newer build downloads, is checked against its checksum, and installs beside the running one. It starts when Peel next opens, or at once from the update row in Settings. The version before it stays until the following update.

GitHub turns off scheduled workflows in a repository without activity for 60 days. A push or a manual run turns the nightly back on.

## Signing the engine

Widevine on macOS and Windows plays only in a player signed through castlabs' EVS service. The maintainer signs castlabs' Electron once per Electron version and publishes it as the `engine-v<version>` release, so listeners need no castlabs account.

`bun scripts/sign-engine.ts` does it. It explains what it needs and prints how long the signature stays valid. Sign and publish again before that date. Peel compares its copy with the release's checksums once a day and downloads a renewed one by itself. If that download fails, Peel keeps the copy it has.

Only one publication can change the release at a time. The script holds a `publishing.lock` file on the release while it runs, and stops without uploading if it can't read the checksums already published. If a publication stopped without finishing, delete `publishing.lock` from the release before running it again.

Linux uses castlabs' build directly, without a signature.
