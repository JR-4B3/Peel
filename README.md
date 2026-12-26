<p align="center">
  <img src="assets/peel.svg" width="112" alt="Peel's logo, a pixel-art apple with its lower half peeled">
</p>

<h1 align="center">Peel</h1>

<p align="center">
  Apple Music in your terminal, on Linux, macOS and Windows.<br>
  Hi-Res Lossless on Linux. Every Peel on your network is a speaker you can send the music to.
</p>

<p align="center">
  <a href="https://github.com/JR-4B3/Peel/releases"><img src="https://img.shields.io/github/v/release/JR-4B3/Peel?label=download&color=89b4fa" alt="Download"></a>
</p>

Apple Music has no app for Linux. Peel is one: a fast, keyboard-and-mouse player for your library, search, playlists, lyrics and queue that runs in a terminal. You need an Apple Music subscription and nothing else.

## Install

On Linux and macOS, run this in a terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/JR-4B3/Peel/main/install.sh | sh
```

On Windows, run this in PowerShell:

```powershell
irm https://raw.githubusercontent.com/JR-4B3/Peel/main/install.ps1 | iex
```

The installer downloads the newest release for your system and checks it against its published checksum. Peel is one program with its runtime built in, so you install nothing else. It adds the `peel` command and an entry in your application menu, Applications folder or Start menu. At the end it offers to sign you in to Apple Music, which downloads Peel's player (about 110 MB) and opens Apple's sign-in window. You sign in once. Peel updates itself after that.

Each night's build has the newest features and can break. To install it instead of the stable release:

```sh
curl -fsSL https://raw.githubusercontent.com/JR-4B3/Peel/main/install.sh | sh -s -- --nightly
```

In PowerShell, run `$env:PEEL_CHANNEL = 'nightly'` before the installer. You can switch channels in Settings later.

Peel looks best in a terminal that shows images and has [Nerd Font](https://www.nerdfonts.com) symbols built in, such as [Ghostty](https://ghostty.org) or kitty. Other terminals show covers as coloured blocks and the playback buttons in block characters. If symbols show as boxes, choose Plain under Icons in Settings.

| System | Notes |
| --- | --- |
| Linux | Any glibc distribution, such as Fedora, Ubuntu, Debian, Arch or openSUSE. Alpine (musl) isn't supported. On NixOS, use nix-ld. x86-64 and ARM64. |
| macOS | The first start may ask whether your terminal may find devices on the local network. Allow it, or devices won't appear. |
| Windows | Works, but a fresh install on a Windows PC hasn't been tested much yet. Please report anything that goes wrong. |

To run Peel from a git checkout instead, see [docs/development.md](docs/development.md#running-from-source).

## What it does

- **Your library.** Home is the page Apple Music makes for you: Top Picks, playlists made for you, stations, Back in Rotation and more, next to what you played recently. Move or hide each shelf with the ⋯ beside its name, or press Shift+H. New releases shows what your favourite artists put out in the last four months. Favourite Songs, your playlists, All songs, Albums and Artists follow in a sidebar you can reorder and trim.
- **Search.** One field at the top finds songs, albums, artists and playlists. Matches appear while you type.
- **A menu on everything.** `m`, a right-click or the ⋯ opens what you can do with a song, album, playlist or artist: play it next, add it to a playlist or your library, favourite it, go to its album or artist, start a station from it, see its credits, copy its link, or remove it from your library.
- **Stations.** Your own station, moods, and stations for a song or an artist play like any other music. Live radio does not play yet.
- **Lists you can work with.** Every list of songs, albums and artists has a filter: `year 2017-2020`, `artist kanye west`, `genre jazz`, `length <3:00`, or plain words. It suggests what your library has while you type. A list also shows the field you filter or sort by. Sort by title, artist, album, year or length, or show favourites only. A filtered list plays in the order you see. [All fields](docs/interface.md#the-filter).
- **Albums and artists.** Albums and artists are grids of covers, or lists. `v` switches. An artist page has Apple's top songs and rows of albums, singles, playlists, live albums, compilations, guest appearances and similar artists.
- **Queue.** `e` adds a song, album or playlist after the songs you already added. Shift+E plays it next. The Queue lists only what you added, and you can reorder or remove it.
- **Lyrics.** `y` shows the lyrics. Each letter takes colour as it is sung where Apple timed the words, and each line where it timed the lines. Choose a line to play from there.
- **Favourites.** `f` hearts the playing song and `l` the open album or artist. Favourite artists fill the New releases page.
- **Devices.** Every Peel on your network is a device, like Spotify Connect. `d` moves the queue, the song and its position to another computer.
- **Hi-Res Lossless on Linux.** Up to 24-bit/192 kHz, at each song's own sample rate.
- **Your look.** Themes, the layout, the buttons, the columns and every key are yours to change, in Settings or in one file. [docs/interface.md](docs/interface.md) lists it all.
- **Updates.** Peel updates itself.

## Hi-Res Lossless on Linux

Apple's web player streams AAC at 256 kbps, and Apple decrypts Hi-Res Lossless only inside its own apps. On Linux, Peel runs the playback part of Apple Music's Android app without Android, through [Android Translation Layer](https://gitlab.com/android_translation_layer/android_translation_layer), and its audio reaches PipeWire unchanged.

- Each song plays at its own rate, from 44.1 to 192 kHz. `bun scripts/check-hires.ts` checks at 44.1, 48, 96 and 192 kHz that every sample stays on the song's bit-depth grid, which resampling, dither or a volume change would break. PipeWire allows only 48 kHz by default, so setup adds `~/.config/pipewire/pipewire.conf.d/50-peel-hires.conf` with the other rates when they are missing. `peel --hires status` lists the allowed rates.
- Once it's set up, Peel uses it by itself. Search, the queue, lyrics and devices work the same.
- The player runs only while Peel is open. It starts in about 2 seconds, and the first song plays about 2 seconds later. While a song plays it holds about 570 MB.
- No container, no root and no Android image. Peel downloads a 43 MB runtime and Apple Music's APK, and checks Apple's signature on the APK before it runs it.

```sh
peel --hires setup    # download the runtime and Apple Music, then sign in once in a window
peel --hires update   # install a newer Apple Music, and the runtime this Peel pins
peel --hires status   # show what is installed
```

It needs an x86_64 Linux PC with PipeWire. [atl/README.md](atl/README.md) describes the runtime and its patches.

Peel's earlier hi-res ran Android in Waydroid. To remove it, stop its timers and delete its command, then switch Waydroid back to its own images and delete what its installer put in with sudo:

```sh
systemctl --user disable --now peel-hires-watchdog.timer peel-hires-update.timer
rm -f ~/.config/systemd/user/peel-hires-* ~/.local/bin/peel-hires
sudo /usr/local/libexec/peel-hires/peel-hires-root activate stock &&
  sudo rm -r /usr/local/libexec/peel-hires /var/lib/peel-hires /etc/sudoers.d/peel-hires
```

If `activate stock` fails because the helper's `prune` deleted Waydroid's own images, nothing is removed. Download them again with `sudo waydroid init -f -s VANILLA`, which also points Waydroid back at them, then run the `rm` line. Remove Waydroid itself only if nothing else uses it.

## Devices

Open Peel on two computers on the same network and press `d` on both. Choose the other computer under nearby devices, and check that both screens show the same six-digit code. You pair once, and a third computer joins the whole group with one more pairing.

After that, `d` lists your devices and what each one plays. Choose one to move the music there. The queue, the playing song and its position move, and the computer that played stops. Every open Peel controls whichever device plays.

Away from home, install [Tailscale](https://tailscale.com) on both computers, and paired devices find each other through it. [docs/remote-play.md](docs/remote-play.md) explains how pairing and the connection work.

## Keys

Everything also works with the mouse. `?` opens a window with every key, first the ones for what you are looking at. Keys at the bottom in Settings shows those in a line below the player. You can [change every key](docs/interface.md#keys).

| Action | Key |
| --- | --- |
| Search | `/` or Ctrl+F, then Enter. Escape leaves search |
| Play or pause | Space, or Ctrl+P while typing |
| Previous, next | `p`, `n` |
| Seek ten seconds | Left, Right. Shift+Left and Shift+Right on covers |
| Volume | `-`, `+`, or the mouse wheel over the player |
| Shuffle, repeat | `s`, `r` |
| Back and forward | Alt+Left, Alt+Right, or the thumb buttons of a mouse |
| Move around | Tab and Shift+Tab, arrow keys, Enter. Page Up, Page Down, Home, End in long lists. The mouse wheel goes one row a click, and further when turned fast |
| Menu | `m`, right-click, or ⋯ |
| Back | Escape or Backspace |
| Large cover | `c` |
| Lyrics | `y` |
| Heart the song, the album | `f`, `l` |
| Add to the queue, play next | `e`, Shift+E |
| Show the queue | `u` |
| Move or remove a queued song | Shift+Up, Shift+Down (or `K`, `J`), `x` |
| Devices | `d` |
| Filter, sort, reverse, favourites only | Shift+F, `o`, Shift+O, `*` |
| Covers or a list | `v` on Albums and Artists |
| Arrange the sidebar | `e` with the sidebar focused, or right-click |
| Settings | `,` |
| Help, quit | `?`, `q` or Ctrl+C |

## Settings

The last entry in the sidebar.

| Setting | Choices |
| --- | --- |
| Audio quality | High (256 kbps) or Standard (64 kbps, a quarter of the data). With hi-res, Apple Music's own setting chooses. |
| Look | The theme, the size of the playback buttons and covers, covers or lists, the sidebar's place, icons for fonts without Nerd Font symbols, and keys at the bottom. Everything else is in `interface.json`, see [docs/interface.md](docs/interface.md). |
| Updates | Stable or Nightly, and a row that checks now and restarts into a new version. |
| Hearts in Favourite Songs | Show the heart on every row there, or hide it. |
| Text size | Ghostty's font size when Peel opens from its menu entry or app, on Linux and macOS. A menu entry installed before 0.1.1 needs `peel --install-launcher` once. |
| Memory | On Linux, how much memory Peel uses, the hi-res player included. |
| Devices | Pair a device, or forget the paired ones. |

## Good to know

- Peel isn't made by Apple. It uses the same token as Apple's web player at music.apple.com, which Apple could change or block.
- Your settings and sign-in are in `~/.config/peel` on Linux, `~/Library/Application Support/peel` on macOS, and `%APPDATA%\peel` on Windows.
- `PEEL_PLAYER=web` plays through the web player even where hi-res is set up. `PEEL_DEVICES=off` keeps a Peel off the network.
- Peel on phones is planned. [docs/roadmap.md](docs/roadmap.md) has what's next.
