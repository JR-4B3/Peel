# ATL Hi-Res Experiment

Status: **Experimental — isolated on `exp/atl-hires`**. Waydroid remains the production hi-res backend on `main` until ATL matches or beats it on stability, bit-perfect playback, and sample-rate switching.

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
| `bionic_translation` | `libc-chk.c: implement __strlcpy_chk and __memchr_chk` (`libc/libc-chk.c` + `tests/expected_to_pass/{common,glibc_all_common}.txt`) | Open: [bionic_translation!30](https://gitlab.com/android_translation_layer/bionic_translation/-/merge_requests/30) (signed off by Opus 5.5 High & Sol 6.2 XHigh) |
| `bionic_translation` | `__register_atfork` | Already open upstream in [bionic_translation!21](https://gitlab.com/android_translation_layer/bionic_translation/-/merge_requests/21) (do not duplicate) |
| `android_translation_layer` | `Settings.Secure: return a persistent random android_id` (`Settings.java`, `RandomAccessFile` + `FileLock`, interrupt-safe) | Open: [android_translation_layer!367](https://gitlab.com/android_translation_layer/android_translation_layer/-/merge_requests/367) (signed off by Opus 5.5 High & Sol 6.2 XHigh) |

## Status (2026-12-03)

A matching ATL `master` build (native library and `api-impl.jar` from the same tree) with the patches in [atl/](../atl/README.md) runs Apple Music `5.1.0-beta` on an x86_64 Wayland desktop:

- `SplashActivity`, the background services and the Compose main screen start without crashing.
- Apple Music opens HTTPS connections to Apple's servers and shows its welcome and privacy screen.
- Sign-in and playback are not tested yet.

## Next milestones

1. Sign in and start playback. Fix the gaps this exposes. Stubs in patch 0002 return defaults, so some gaps will show up as wrong behaviour instead of crashes.
2. Add 24-bit and float PCM (`ENCODING_PCM_FLOAT`, `ENCODING_PCM_24BIT_PACKED`, `ENCODING_PCM_32BIT`) to ATL's `AudioTrack.java` and `android_media_AudioTrack.c`, which hardcode 16-bit output today. Until then, ATL playback is not hi-res.
3. Verify bit-perfect 44.1 to 192 kHz ALAC output to PipeWire, and compare memory, latency and stability against Waydroid before considering any switch on `main`.
4. Replace generated stubs with real implementations where Apple Music needs behaviour, and send the generic ones upstream as focused MRs.
