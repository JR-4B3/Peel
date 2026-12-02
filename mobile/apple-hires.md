# Hi-res on iPhone and Mac

Tested 8 November 2026 with the probe in [`probe/`](probe/), on an iPhone with iOS 27 and a Mac with macOS 27.

Peel can play Hi-Res Lossless on an iPhone and on a Mac without the paid Apple Developer Program. It can't play the audio itself, because MusicKit gives third-party apps AAC at 256 kbps only. Instead, Peel hands its queue to Apple's Music app, which plays it in Hi-Res Lossless.

## How it works

The MediaPlayer framework's `MPMusicPlayerController.systemMusicPlayer` takes catalog song IDs and plays them in the Music app. It needs no developer token, only the Media & Apple Music permission, so a free Apple account can sign the app. MusicKit for Swift does need the paid program, because its token needs the MusicKit service turned on for the app ID, and free accounts can't turn it on.

The probe gives the Music app three songs and reads the Music app's own log to see which stream it plays:

| Song | Highest stream | iPhone played |
| --- | --- | --- |
| Eagles, Hotel California (635770202) | ALAC 24-bit/192 kHz | ALAC 24-bit/192 kHz (`tier: HighResolutionLossless`) |
| Norah Jones, Come Away with Me (1624174098) | ALAC 24-bit/96 kHz | Dolby Atmos, because Atmos was on "Automatic" |
| Steely Dan, Aja (1706428462) | ALAC 24-bit/48 kHz | ALAC 24-bit/48 kHz |

Each song starts as AAC for a fast start, and the Music app switches to ALAC within a few seconds. The Mac's Music app also switched up to the 192 kHz ALAC stream for a queue the probe started.

## What works

| | iPhone | Mac |
| --- | --- | --- |
| Signing | Free Personal Team. The profile lasts 7 days | Self-signed, built with the Command Line Tools without Xcode, as a Mac Catalyst app |
| Start any song, album or queue Peel picks | Yes | Yes |
| Hi-Res Lossless | Yes, up to 24-bit/192 kHz | Yes, up to 24-bit/192 kHz |
| `next`, `pause` | Yes | Yes |
| `add`, `seek`, `previous` | Not tested | Not tested |
| Read back the playing song's store ID, queue index, position and state | Yes | No. `systemMusicPlayer` reports "stopped". AppleScript gives the title, artist, duration and position |
| Answer another device over Wi-Fi | Yes | Not tested |
| Found over Bonjour without Apple's multicast entitlement | Yes | Yes |
| Answer in the background and with the screen locked | Only with the silent keep-alive. With it, all 48 checks over 4 minutes answered. Without it, the probe stopped answering within 5 seconds of leaving the screen, while the Music app played on | Not needed |

## What Peel has to handle

- **The listener's settings decide the format.** The Music app plays Hi-Res Lossless only when Settings > Music > Audio Quality is set to Hi-Res Lossless. With plain Lossless, the iPhone played the 192 kHz song at 48 kHz. With Dolby Atmos on "Automatic", songs that have an Atmos mix play as Atmos, also on a phone's speaker. Peel can't change these settings, so it should name them in its setup.
- **iOS stops the app's listener when it suspends the app.** The probe's `NWListener` failed with `DefunctConnection` when the probe went to the background without the keep-alive, and stayed failed after it came back. Peel must start a new listener when the old one fails and when the app returns to the foreground.
- **The keep-alive.** The Music app plays the audio, so iOS suspends Peel even while music plays. The probe plays silence mixed with other audio (`AVAudioSession` category `.playback` with `.mixWithOthers`), and iOS then keeps it running in the background and with the screen locked, as Spotify's app stays running while it plays. Without the silence, iOS froze the probe within 5 seconds of leaving the screen, and the Music app played on. While paused, the silence would keep the audio hardware on by itself, so Peel should stop it some minutes after the music pauses. The phone then drops off the device network until Peel is opened again, as Spotify's phone does.

## What the keep-alive costs

Measured on the test iPhone with the screen locked, the same 8-song queue playing through the speaker at volume zero, and the battery at 96%. The battery's `RemainingCapacity` was read over USB at the start and end of each block:

| Block | Battery used | Time | Average current | Share of a full charge per hour |
| --- | --- | --- | --- | --- |
| With keep-alive | 48 mAh | 21.5 min | 134 mA | 5.6% |
| Without keep-alive | 29 mAh | 21.5 min | 81 mA | 3.4% |

The keep-alive added about 53 mA, so playback used about 65% more battery: roughly 2.2% of a full charge per hour. This is one run of each, read in steps of 1 mAh, so treat it as about ±10 mA. One possible distortion: with the keep-alive on, the Music app once switched a song to Dolby Atmos, which costs more to decode, and Atmos was on "Automatic" during both blocks.

The silence is a full audio stream that the app renders and the system mixes, so it is not free.

## Ways to cut that cost

iOS keeps an app running in the background only for a few reasons. Push notifications would wake Peel on demand, but they need the paid program, so they are out. These are free:

1. **A cheaper keep-alive.** The probe renders silence at 44.1 kHz in buffers of about 20 ms, which wakes the CPU about 50 times a second. iOS only needs audio to be playing. Larger buffers, up to about 0.5 s, and a lower rate should cost much less. Measure it with the same two 20-minute blocks. This is the first thing to try, because it keeps remote control working.
2. **A handover instead of a keep-alive.** When Peel leaves the screen, iOS still gives it a few seconds. Peel sends the queue, the position and the time to the other devices. A computer can then show what the phone plays and take the music over at the right place, and Apple's one stream per account stops the phone's Music app. That costs no battery while playing. A frozen phone can't be paused or skipped from a computer, and the state goes stale if someone skips on the lock screen.
3. **Bluetooth wake-up.** An app may use Bluetooth LE in the background without a paid entitlement. If a computer is connected to the phone over Bluetooth LE and sends it a message, iOS wakes Peel for about 10 seconds to handle it. That allows pause and skip from a computer at home with almost no battery cost. Desktop Peel needs Bluetooth code on Linux, macOS and Windows for this, and it works only within Bluetooth range.

The plan is to try option 1 first, keep option 2 as the fallback for a frozen phone in any case, and build option 3 only if remote control of a locked phone at home matters enough.
- **The queue lives in the Music app.** On the iPhone, Peel keeps its own copy of the queue it handed over and compares it with the store ID and index the player reports. If someone edits Up Next in the Music app, the playing song stops matching and Peel can tell.
- **The first start of the Music app.** On the Mac, the first queue the probe started right after the Music app opened hidden played as AAC with `preferLossyEncodings:YES`. Every later start was lossless. Peel should check the format after starting, or open the Music app before the first song.
- **The Mac doesn't switch the output rate.** The Mac's Music app plays every song at the output device's current rate. For bit-perfect playback through a DAC, Peel sets the device's rate through CoreAudio for each song, as the rate helper does on Linux.
- **Discovery.** iOS apps need Apple's multicast entitlement, which needs the paid program, to send or receive the UDP broadcasts Peel uses now. Desktop Peel should also announce itself over Bonjour, which iOS browses without the entitlement.

## Still open

- **A USB DAC on the iPhone.** The test used the phone's speaker. The Music app chose the 192 kHz stream there, and iOS normally runs a USB DAC at the stream's rate, but no DAC was attached to confirm that.
- **The keep-alive and Dolby Atmos.** With the keep-alive on, Hotel California first chose 192 kHz ALAC and then switched to Atmos. Without it, the song stayed on ALAC. Repeat with Dolby Atmos off, to see whether the keep-alive or the Atmos setting caused the switch, and whether the silence changes a DAC's rate.
- **Apple's one stream per account on the iPhone.** The handover above depends on the phone's Music app stopping when a computer starts playing. That is known for computers, but not yet tested with the iPhone.
- **Signing for everyday use.** A free profile lasts 7 days. SideStore can re-sign the app on the phone, as [README.md](README.md#sideloading) describes. This was not tested.

## Building the probe

The probe's [README](probe/README.md) has the commands. Two steps needed care:

- Xcode accepts only a signed-in Apple Account for signing. `xcodebuild` then registers the phone and creates the free profile with `-allowProvisioningUpdates -allowProvisioningDeviceRegistration`, once Developer Mode is on.
- Over SSH, the login keychain is locked and signing fails with "User interaction is not allowed". The build has to run in the Mac's desktop session, for example in Terminal.
