# Hi-res probe

A throwaway app that answers whether Peel can play Hi-Res Lossless on an iPhone or a Mac for free. It has no interface except a log. It asks Apple's Music app to play songs through the MediaPlayer framework's `systemMusicPlayer`, which needs no developer token and so works with a free Apple account.

It listens on TCP port 7846 and announces itself over Bonjour as `_peelprobe._tcp`. It answers one command per line, like the Android controller in `hires/android/control/Control.java`:

| Command | Does |
| --- | --- |
| `auth` | Asks for the Media & Apple Music permission and prints the result |
| `list <index> <id,...>` | Gives the Music app these catalog songs and plays the one at index |
| `add <next\|end> <id,...>` | Adds songs after the playing one or at the end |
| `play`, `pause`, `stop`, `next`, `previous`, `seek <ms>` | Transport |
| `state` | JSON with the playing song's store ID, its index, position, the audio route and the session's sample rate |
| `events` | The log, ending with a line holding `.` |
| `keepalive <on\|off>` | Plays silence mixed with the Music app, so iOS keeps the probe running in the background |

Test songs, with the rates their Hi-Res Lossless streams offer:

| ID | Song | Rate |
| --- | --- | --- |
| 635770202 | Eagles, Hotel California | 192 kHz/24 |
| 1624174098 | Norah Jones, Come Away with Me | 96 kHz/24 |
| 1706428462 | Steely Dan, Aja | 48 kHz/24 |

## On a Mac

`build-mac.sh` builds a Mac Catalyst app with the Command Line Tools, without Xcode. Open `build/PeelProbe.app`, then for example:

```sh
nc localhost 7846 <<< 'auth'
nc localhost 7846 <<< 'list 0 635770202,1624174098,1706428462'
nc localhost 7846 <<< 'state'
```

## On an iPhone

Building for iOS needs Xcode, since the Command Line Tools have no iOS SDK. Sign in to an Apple Account in Xcode's settings, connect the iPhone, and turn on Developer Mode on it. Then build with your free Personal Team's ID, which Xcode saves under `IDEProvisioningTeamByIdentifier` in `~/Library/Preferences/com.apple.dt.Xcode.plist`, and a bundle ID of your own:

```sh
xcodebuild -project PeelProbe.xcodeproj -scheme PeelProbe -configuration Release \
  -destination "id=<iPhone UDID>" -derivedDataPath build/ios \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
  DEVELOPMENT_TEAM=<team ID> PRODUCT_BUNDLE_IDENTIFIER=<your bundle ID> build
xcrun devicectl device install app --device <iPhone UDID> build/ios/Build/Products/Release-iphoneos/PeelProbe.app
```

Run the build in the Mac's desktop session. Over SSH the login keychain is locked, and signing fails with "User interaction is not allowed". `xcrun devicectl list devices` shows the UDID. On the iPhone, trust the profile under Settings > General > VPN & Device Management, open the probe, and send it `auth` to grant Apple Music access. Then send the commands from a computer on the same network to the iPhone's address.

`idevicesyslog` from libimobiledevice streams the iPhone's log to the Mac. The Music app's lines `AUDIO FORMAT SELECTION` and `4.Outcome` name the stream it picked, and `2.Preferences` and `3.Route` say why.

The questions to answer:

1. Does the DAC show 192, 96 and 48 kHz for the three songs, and does the Music app show Hi-Res Lossless?
2. Do `state`'s store ID and index follow the queue through `next`, `previous` and the end of a song?
3. With `keepalive on` and the probe in the background, does `state` still answer, and does the DAC keep each song's rate?
4. Does a computer find the probe over Bonjour (`avahi-browse -r _peelprobe._tcp` or `dns-sd -B _peelprobe._tcp`)?
