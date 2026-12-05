# ATL Hi-Res Experiment

Status: on `exp/atl-hires`, ATL replaces Waydroid. Peel's hi-res host starts and drives Apple Music under ATL through `src/atl.ts`, and the Waydroid pipeline in `hires/` is gone. `main` keeps Waydroid until this branch merges.

## Goal

Replace Peel's Waydroid container (~796 MB EROFS image, ~1.6 GB RAM while playing, root helper, Weston, `AudioFlinger`, `RateServe`, loudness-effect rebind workaround) with [Android Translation Layer (ATL)](https://gitlab.com/android_translation_layer/android_translation_layer) (~22 MB core stack, no container, no root, direct ALSA/PipeWire audio output).

## Verified findings (Apple Music `5.1.0-beta`, `x86_64`)

1. **Self-contained DRM:** `config.x86_64.apk` ships Apple's entire native stack (`libCoreFP.so`, `libCoreLSKD.so`, `libCoreADI.so`, `libstoreservicescore.so`, `libmediaplatform.so`, `libmedialibrarycore.so`, `libandroidappmusic.so`, `libCoreFoundation.so`, `libdispatch.so`, `libcurl.so`, `libxml2.so`). Across all 19 `.so` files, external Android dependencies are only `libc`, `libm`, `libdl`, `libz`, `libstdc++`, `liblog`, `libandroid`, `libOpenSLES`, and `libjnigraphics` — no Widevine, no `libmediandk`, no `libaaudio`, no `libbinder`.
2. **Framework coverage:** Apple Music references 903 `android.*` framework classes (excluding bundled `androidx.*` / `android.support.*`); ATL `master` already implements 731 (~81%), including `AudioTrack`, `MediaSession` (MPRIS), `MediaCodec`, `WebView`, `AndroidKeyStore`, split-APK loading, and `gstub`.
3. **Live boot proof (ATL + patches):**
   - Adding `bionic___strlcpy_chk` and `bionic___memchr_chk` to `bionic_translation` allows `libmediaplatform.so`, `libCoreADI.so`, `libCoreFP.so`, `libCoreLSKD.so`, `libstoreservicescore.so`, `libdaapkit.so`, and `libmedialibrarycore.so` to link without `LINKER_DIE_AT_RUNTIME=1` (`libandroidappmusic.so` also needs `__register_atfork`, tracked in upstream `bionic_translation!21`).
   - Replacing ATL's placeholder `"_totally_an_androidID"` in `Settings.Secure.getString(..., "android_id")` with a persistent per-app 16-char lowercase hex ID eliminates `KDSetAndroidID() ERROR status: -42650` and `storeservicescore::FairPlayConfig::config() ERROR status: -45001`.
   - `AppleMusicApplication.onCreate()` completes cleanly and launches `SplashActivity`.

## Upstream patches

| Repo | Patch | Status |
| --- | --- | --- |
| `bionic_translation` | `libc-chk.c: implement __strlcpy_chk and __memchr_chk` (`libc/libc-chk.c` + `tests/expected_to_pass/{common,glibc_all_common}.txt`) | Open: [bionic_translation!30](https://gitlab.com/android_translation_layer/bionic_translation/-/merge_requests/30) |
| `bionic_translation` | `__register_atfork` | Already open upstream in [bionic_translation!21](https://gitlab.com/android_translation_layer/bionic_translation/-/merge_requests/21) (do not duplicate) |
| `android_translation_layer` | `Settings.Secure: return a persistent random android_id` (`Settings.java`, `RandomAccessFile` + `FileLock`, interrupt-safe) | Closed: [android_translation_layer!367](https://gitlab.com/android_translation_layer/android_translation_layer/-/merge_requests/367). The maintainer wants a uniquely identifying ID to be opt-in through an environment variable. It stays a local patch. |

## Status (2026-12-05)

A matching ATL `master` build (native library and `api-impl.jar` from the same tree) with the patches in [atl/](../atl/README.md) runs Apple Music `5.1.0-beta` on an x86_64 Linux desktop:

- Sign-in works and persists.
- Hi-Res Lossless is bit-perfect at 44.1, 48, 96 and 192 kHz, and the output device follows each song's rate (see below).
- It runs headless on a Weston `--backend=headless` socket, and Peel drives it through `PeelControl` with the same line protocol as Waydroid's `Control.java`. Every command `src/hires.ts` sends works.
- Memory stays flat over three hours of playback. The process uses about 560 to 720 MB, depending on the song's rate: ExoPlayer buffers about 190 MB of a 192 kHz song in the Java heap. The Java heap needs 512 MB (`-X -Xmx512m`).
- A wolfssljni leak (`art_standalone` 0004) cost about 100 MB an hour of playback and 1.2 MB per seek. It is fixed.
- The UI patches from the windowed experiment (themes, dialogs, view state) were dropped, since Peel runs the app headless.

## Hi-res plan

Waydroid reached bit-perfect 96 and 192 kHz only after two fixes below the app: an audio HAL that opens the requested format instead of 48 kHz S16, and an audio policy that runs Android's mixer in float at 192 kHz (`hires/docs/phase-one.md` in the history before this branch removed it). ATL has no Android mixer. Apple Music's `AudioTrack` goes straight to ATL, which writes to ALSA, and ALSA goes to PipeWire. The same fixes therefore land in one place, ATL's `AudioTrack`, and the output can follow each song's rate without a rate controller.

What the app does today, from the decompiled player:

- `MediaPlaybackPreferences.isLosslessEnabled()` reads `key_lossless_enabled`, default `false`. Without it, Wi-Fi quality is capped at `HIGH_QUALITY`, which is AAC. The setting is per app, not a device check.
- `SVAudioRendererV2.initializeAudioSink()` configures ExoPlayer's `DefaultAudioSink` with `ENCODING_PCM_24BIT` when Apple's ALAC decoder reports 24 bits per channel. `DefaultAudioSink` converts high-resolution integer PCM to float when float output is supported, otherwise to 16-bit.
- Sound Check is on (`soundCheckGain` 0.33 on the test track). Any gain other than 1.0 moves samples off the 24-bit grid.

Steps 1 to 5 are done. Step 3 needed no change: `DefaultAudioSink` already picks float for 24-bit ALAC under ATL. Measured on 2026-12-03 with the four songs `scripts/check-hires.ts` plays, started with `playid`, each stream captured for 3 seconds:

| Song | Apple's stream | ATL opens ALSA | Output device | Samples exact? |
| --- | --- | --- | --- | --- |
| Daft Punk, "Get Lucky" (1445215790) | ALAC 44.1 kHz / 16-bit | S16_LE 44.1 kHz | 44.1 kHz | yes, all on the 16-bit grid |
| Pink Floyd, "Time" (1065973706) | ALAC 96 kHz / 24-bit | FLOAT_LE 96 kHz | 96 kHz | yes, 575,487 of 575,487 on the 24-bit grid |
| Eagles, "Hotel California" live (1521729317) | ALAC 48 kHz / 24-bit | FLOAT_LE 48 kHz | 48 kHz | yes, 287,744 of 287,744 |
| Miles Davis, "So What" (268443097) | ALAC 192 kHz / 24-bit | FLOAT_LE 192 kHz | 192 kHz | yes, 1,151,483 of 1,151,483 |

The run passed twice in a row. Only about 0.4% of the 24-bit samples fall on the 16-bit grid, so the audio is not truncated. Each song had one ATL stream, and the device switched rate between songs without another controller. What it needs:

- Lossless on, Wi-Fi quality `HIGH_RES_LOSSLESS`, Sound Check off.
- `key_is_bit_stream_switching_enabled=false` in `shared_prefs/com.apple.android.music.playback_preferences.xml`, written while the app is stopped. With switching on, ExoPlayer starts each song on AAC and moves to ALAC 10 to 20 seconds in.
- `clock.allowed-rates` in PipeWire covering the device's rates, the stream and device volume at 100%, and no other stream on the device.
- ATL patch 0006 (`AudioTrack`), which opens ALSA on a track's first write, so tracks the app never plays do not hold the device's rate.

1. **Turn on lossless.** Set Lossless and Hi-Res Lossless in Settings > Audio Quality, or write `key_lossless_enabled` and the Wi-Fi quality preference directly. Turn off Sound Check, crossfade and EQ. Confirm with `dumpf ExoPlayerImplInternal renderers.0.inputFormat` that the track is `audio/alac` and with `.decoderOutputSampleRate` and `.bitsPerChannel` that the decoder outputs 24-bit at the source rate.
2. **24-bit and float in ATL's `AudioTrack`.** Accept `ENCODING_PCM_FLOAT`, `ENCODING_PCM_24BIT_PACKED`, `ENCODING_PCM_32BIT` and `ENCODING_PCM_8BIT` in the constructor and `AudioTrack.Builder`. Open ALSA with the matching format (`FLOAT_LE`, `S24_3LE`, `S32_LE`) at the requested rate up to 192 kHz. Compute frame sizes from the encoding instead of the hardcoded 2 bytes. Add `write(float[])` and format-aware `write(ByteBuffer)`. Make `getMinBufferSize()` honour the encoding and rate. Skip volume scaling at unity, and scale in the right sample format otherwise.
3. **Report the capability.** Check what `DefaultAudioSink.supportsOutput()` and `AudioCapabilities` see under ATL. Make `AudioManager.getDevices()`, `getProperty(PROPERTY_OUTPUT_SAMPLE_RATE)` and `AudioTrack.getNativeOutputSampleRate()` describe a float-capable output, so the sink picks float instead of converting to 16-bit.
4. **Keep PipeWire from resampling.** Each ALSA stream from ATL becomes a PipeWire stream at the song's rate. Route it to the DAC (target node or `PIPEWIRE_NODE`), keep its volume at 100% and allow the DAC's rates in `default.clock.allowed-rates`, so the graph switches rate per song. Another stream on the same DAC at a different rate forces resampling, the same limit as on Waydroid.
5. **Prove it.** Play "So What" (192 kHz/24-bit) and "Time" (96 kHz/24-bit) and capture the PipeWire stream. Every sample must be on the 24-bit grid, which `scripts/check-hires.ts` now checks. Also log the format ATL opens ALSA with.
6. **Compare with Waydroid.** Memory, start-up time, rate-switch gaps and stability over an album, before any change to `main`.

## Next milestones

1. A soak of several hours in service mode on the relocatable runtime: Java heap, native memory and log size.
2. Build the runtime in CI and publish it as a release asset with its SHA-256 ([packaging.md](packaging.md), step 2).
3. Replace generated stubs with real implementations where Apple Music needs behaviour, and send the generic ones upstream as focused MRs.
