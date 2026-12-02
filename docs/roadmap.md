# Roadmap

Updated 1 December 2026.

## Where Peel is

Peel started on 1 October 2026. Everything below is on `main` and in the nightly build:

- The terminal app on Linux, macOS and Windows, playing through its own MusicKit engine.
- Home, search, Favourite Songs, playlists, albums and artists, filters and sorting, the queue, lyrics and hearts.
- The interface from the mocks (#102, #103). Search is in a top row, and the player takes four rows with the controls centred. A quality tag names the sample rate. The sidebar has two groups, Library and Playlists. Song lists have a Year column and show their song count. The code is in `src/ui/`, one file per part of the screen.
- Hi-Res Lossless on Linux through Apple Music's Android app in Waydroid, at each song's own sample rate, with nightly updates that test themselves and roll back.
- Hi-res plays playlists of any length, also over about 500 songs, and restarts Apple Music when it plays only silence. Library songs whose catalog ID Apple no longer has play under their second ID, so a click plays the song chosen.
- Hi-res plays songs above 48 kHz on an output that takes only 48 kHz (#104). A rate change between songs no longer leaves about 6 seconds of silence, and the quality tag shows the song's rate, not the mixer's (#118).
- Peel restarts a hi-res host that runs older code than the Peel that uses it (#101). Each recovery leaves a log entry, and a recovered song keeps playing (#107). Shuffled jumps, two updates at once and a late recovery no longer mix up the queue (#131). When the last song ends, the queue stays played instead of starting over (#140).
- Android for hi-res boots in about 6 seconds instead of 37, and hi-res is ready about 9 seconds after Peel opens instead of 14.5 (#132). When the last Peel closes, Android is frozen in standby for up to 24 hours, holding about 290 MB, so the next Peel plays its first song about 2 seconds after the click (#134). After that it stops and holds no memory.
- A song shows a full heart when any version of it is a favourite (#109), and separate masters of a song keep their own hearts (#130).
- A click plays the chosen song also in playlists with songs Apple no longer offers (#136). Long titles end in "…" and leave the duration in its column (#137).
- Devices: pairing, moving the music between computers, and control from any Peel, also away from home through Tailscale.
- Text from other devices, Apple and lyrics websites can no longer send commands to the terminal, covers load only from Apple's image servers, and the hi-res updater runs a pinned apkeep release checked against its SHA-256 (#139).
- `peel --try <number>` downloads a pull request's code and starts it next to the installed Peel, which stays untouched (#119).
- Release installs that update themselves from the nightly or stable channel. v0.1.0 is the first stable release, and nightlies are 0.1.1.
- The mouse wheel over the player changes the volume, and Settings has a Text size row for Peel's Ghostty menu entry and Mac app.
- Settings shows how much memory Peel uses, and system monitors show it as one app.

## In review

No pull requests are open.

## Next

- **Security follow-ups from the December review.** Keys for each device, so that one device can be removed without pairing all the others again. Releases signed apart from where they are downloaded. A separate review of the hi-res root helper, which runs without a password.
- **Hi-res after a reboot ([#116](https://github.com/JR-4B3/Peel/issues/116)).** On a computer with two GPUs, Android can stop booting after a reboot, and the daily update then fails too. This is the only open bug that stops playback, so it comes right after the security follow-ups.
- **Two small bugs.** Turning shuffle off after a shuffled jump in hi-res counts upcoming songs as played, so a move to another device skips them ([#133](https://github.com/JR-4B3/Peel/issues/133)). An unfavourited song stays in Favourite Songs until the list loads again ([#117](https://github.com/JR-4B3/Peel/issues/117)).
- **Polish the terminal layout ([#110](https://github.com/JR-4B3/Peel/issues/110)).** Peel stays a terminal app. It recommends a modern terminal such as Ghostty or kitty and still looks clean in others, and nobody should need a Nerd Font. #110 tracks six issues from a review of the new layout: #111, #112, #113, #114, #115 and #76.
- **The song-list filter.** The filter works, but not the way it should yet. The redesign of how it works is still open.
- **The rest of the mocks.** The mocks also drew an Up next tab that shows what plays after the queued songs, a Recently added shelf (#88), a menu on every row (#83) and filter suggestions. #103 left them out on purpose, because they need new engine or Apple calls.
- **Windows.** Install Peel on a Windows PC from scratch and play a song. Windows has been tested much less than Linux and macOS.
- **Less memory while listening.** Android's container holds about 1.6 GB while hi-res plays, and Apple Music takes 325 to 515 MB of that. Standby holds about 290 MB for up to a day after the last Peel closes ([#72](https://github.com/JR-4B3/Peel/issues/72)).
- **Peel on phones.** A test app showed that an iPhone plays Hi-Res Lossless up to 24-bit/192 kHz through Apple's Music app with a free Apple account ([mobile/apple-hires.md](../mobile/apple-hires.md)). Next comes a cheaper way to keep the app running in the background, a test with a USB DAC, and then the iPhone and iPad app. [mobile/README.md](../mobile/README.md) has the design.

## Open issues by size and importance

Size comes from a code review of each issue. Small means under about 150 changed lines and no new dependency. Large means new Apple API calls, a new dependency, a new playback contract, or work on every platform. Importance is how much the issue brings Peel closer to a complete, light Apple Music player that people other than its author install.

| Issue | Size | Importance | Why |
| --- | --- | --- | --- |
| [#116](https://github.com/JR-4B3/Peel/issues/116) Android stops booting when two GPUs swap numbers | Small to medium, root helper | High | On a computer with two GPUs, hi-res can fail after any reboot, and a crash notification appears every few seconds. The fix checks the saved GPU before Android starts. It changes the root helper, so listeners must reinstall it once. |
| [#73](https://github.com/JR-4B3/Peel/issues/73) bit-perfect test failed once | Small to medium | High | This test decides whether a nightly hi-res release stays or rolls back. A test that fails without a cause can roll back a good release or hide a bad one. #98 added a check for all-zero samples in Android's PipeWire stream, but `peel-hires test` does not use it. |
| [#75](https://github.com/JR-4B3/Peel/issues/75) measure click-to-sound | Large | High | A slow first song is the first thing a listener notices. #132 and #134 cut the wait, but hi-res still reports "playing" while it buffers, so measuring the real first sound needs a new state, not a timer. One shared probe that tells when sound comes out would serve both this issue and #73. |
| [#72](https://github.com/JR-4B3/Peel/issues/72) cheaper hi-res | Large | High | 1.6 GB while listening is too much on an ordinary computer. Removing the home screen app (about 80 MB) and merging Peel's two helpers inside Android are the next steps to try. |
| [#92](https://github.com/JR-4B3/Peel/issues/92) install without Bun | Large | High | Needing Bun and a clone is the biggest hurdle for new users. The updater, the hi-res host and the engine lookup all assume Bun runs the source, so all three change. |
| [#80](https://github.com/JR-4B3/Peel/issues/80) edit playlists | Large | High | Playlists are core to Apple Music. Peel reads them but changes nothing, and the Apple calls for creating, renaming and reordering need checking first. |
| [#82](https://github.com/JR-4B3/Peel/issues/82) add to the library | Large | High | Without it, a song found in search can be played but not kept. Library membership is a different state from a heart, so it needs its own field and calls. |
| [#86](https://github.com/JR-4B3/Peel/issues/86) MPRIS on Linux | Large, new dependency | High | Media keys, the desktop's media panel and headphone buttons on Linux all go through MPRIS. Without it Peel only reacts inside its own window. |
| [#133](https://github.com/JR-4B3/Peel/issues/133) shuffle off counts upcoming songs as played | Small | Medium | Only after a shuffled jump in hi-res, but a move to another device or a recovery then skips songs. #131's tracking of the shuffled order can stay on until Apple's answers settle the order. |
| [#117](https://github.com/JR-4B3/Peel/issues/117) unfavourited song stays in Favourite Songs | Small | Medium | The heart goes away but the row stays until the list loads again. #109 already records removed songs, and the open list can use that record. |
| [#112](https://github.com/JR-4B3/Peel/issues/112) player controls on one row | Medium | Medium | A click meant for a position in the song can land on a button today. One row for all controls, further from the progress bar, fixes that. Part of #110. |
| [#113](https://github.com/JR-4B3/Peel/issues/113) keys help | Medium | Medium | `?` tries to fit every shortcut into the bottom bar, and they don't fit. A popup lists them all, and the bar shows only the keys for what has focus. Part of #110. |
| [#115](https://github.com/JR-4B3/Peel/issues/115) work without a Nerd Font | Medium | Medium | The README requires a Nerd Font, which stops listeners who don't have one. Plain symbols have different widths across fonts, so the fallback needs testing in several terminals. Part of #110. |
| [#88](https://github.com/JR-4B3/Peel/issues/88) Recently added, Radio, Made for you | Large; Recently added alone is small to medium | Medium | Recently added is worth doing on its own soon, and the mocks already draw its shelf on Home. Radio needs a station playback contract that no engine has yet. |
| [#89](https://github.com/JR-4B3/Peel/issues/89) song-change notification | Large | Medium | Useful when Peel is in the background. A plain notification on Linux is small; actions and notifications on macOS and Windows make it large. |
| [#83](https://github.com/JR-4B3/Peel/issues/83) menu on every row | Large | Medium | It helps mouse users, and the mocks draw it, but two of its actions need #80 and #82 first. |
| [#76](https://github.com/JR-4B3/Peel/issues/76) bigger click targets | Medium | Medium | The play controls are small for a mouse. #103 gave them a centred row of their own, but each is still one glyph on one row. Part of #110, where it also covers buttons drawn as images with a glyph fallback. The clipped-button test from #79 guards the layout while it changes. |
| [#111](https://github.com/JR-4B3/Peel/issues/111) one separator, " · " | Small | Low to medium | Peel joins names with `"  /  "`, `" / "` and `" · "` in different places. One separator defined once replaces them. Part of #110. |
| [#114](https://github.com/JR-4B3/Peel/issues/114) line the search field up with the panels | Small | Low to medium | The search field spans the window while the panels below have their own widths, so its edges line up with nothing. Part of #110. |
| [#91](https://github.com/JR-4B3/Peel/issues/91) themes | Medium to large; bundled palettes alone are small | Low to medium | Colours are read once when each part of the screen is built, so switching a theme while Peel runs touches most of the interface. The split in #102 did not change that. |
| [#81](https://github.com/JR-4B3/Peel/issues/81) playlist folders | Large | Low to medium | It is unclear whether Apple's API exposes folders at all. Check that before any interface work. |
| [#84](https://github.com/JR-4B3/Peel/issues/84) Last.fm scrobbling | Large | Low to medium | Popular with some listeners, but it needs sign-in, secure key storage and rules for which of several Peels scrobbles. |
| [#77](https://github.com/JR-4B3/Peel/issues/77) Comfortable density | Medium | Low | Nice for reading, but extra cover downloads and row redraws cost memory and speed, which matter more. |
| [#87](https://github.com/JR-4B3/Peel/issues/87) sidebar sections, pins, width | Large | Low | The sidebar works today, and #103 grouped it into Library and Playlists. Collapsing the groups, pinned albums and artists, the dragged width and the icon-only mode remain. Pins need a new kind of sidebar entry, and the width is fixed in several places. |
| [#85](https://github.com/JR-4B3/Peel/issues/85) Discord presence | Large | Low | It shows others what plays, nothing more. It needs Discord's local socket on three systems. |
| [#78](https://github.com/JR-4B3/Peel/issues/78) text size, larger title | Small (what is left) | Low | The Text size setting shipped. Only the check for a larger now-playing title through kitty's text-sizing protocol in Ghostty is open. |

The order to work in, given size and importance: the security follow-ups first, then #116, because it stops hi-res after a reboot. Then the small bugs #133 and #117, and the small layout issues #111 and #114. The rest of #110 and the filter redesign follow. After that, fix #73 with the shared sound probe that #75 needs too. Recently added from #88 follows, then #86 and #92. #80 and #82 come next as one Apple API investigation, since #83 depends on both.

## Ideas, not scheduled

- Hi-res on macOS through Apple's Music app. The test app in [mobile/apple-hires.md](../mobile/apple-hires.md) started any queue there in Hi-Res Lossless up to 192 kHz. It could not read the queue back, and the Music app does not switch the output's sample rate, so Peel would have to do both.
- Playing the same music in several rooms at once.
- An App Store release. It needs the paid developer program and Apple's review, and makes sense only once the iPhone app works.

## Dropped

- Cider. Peel played through Cider before it had its own engine. Peel's engine and the hi-res host replaced it, and the code was removed in November 2026.
