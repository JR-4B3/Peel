// The parts of the hi-res player (src/atl.ts) that need no runtime: Apple Music's settings, the
// sign-in check, and the guard against a second player beside a running one.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySettings, atlController, atlDirs, atlStatus, atlSupported, compareVersions, dialogWatch, holdSetup, installRuntime, atlReady, newestStable, playerElsewhere, setupRunning, signedIn } from "../src/atl";

const home = mkdtempSync(join(tmpdir(), "peel-atl-"));
// Bun runs every test file in one process, so the folders go back afterwards.
const saved = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "PEEL_ATL_RUNTIME", "PEEL_ATL_RUNTIME_URL", "PEEL_ATL_RUNTIME_SHA256"].map(name => [name, process.env[name]] as const);
afterAll(() => {
  for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  rmSync(home, { recursive: true, force: true });
});
process.env.XDG_DATA_HOME = join(home, "data");
process.env.XDG_STATE_HOME = join(home, "state");
process.env.PEEL_ATL_RUNTIME = join(home, "runtime");
const prefs = () => join(atlDirs().app, "com.apple.android.music.apk_", "shared_prefs");
beforeEach(() => { rmSync(join(home, "data"), { recursive: true, force: true }); rmSync(join(home, "state"), { recursive: true, force: true }); });

test("the settings for bit-perfect hi-res replace the app's own values and keep the rest", async () => {
  mkdirSync(prefs(), { recursive: true });
  const playback = join(prefs(), "com.apple.android.music.playback_preferences.xml");
  writeFileSync(playback, `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name="key_lossless_enabled" value="false" />\n    <string name="key_wifi_audio_quality">HIGH_QUALITY</string>\n    <int name="subscription_status" value="1" />\n</map>\n`);
  await applySettings();
  const xml = readFileSync(playback, "utf8");
  expect(xml).toContain('<boolean name="key_lossless_enabled" value="true" />');
  expect(xml).toContain('<string name="key_wifi_audio_quality">HIGH_RES_LOSSLESS</string>');
  expect(xml).toContain('<boolean name="key_is_bit_stream_switching_enabled" value="false" />');
  expect(xml).toContain('<int name="subscription_status" value="1" />');
  expect(xml.match(/key_lossless_enabled/g)).toHaveLength(1);
  expect(existsSync(`${playback}.bak`)).toBe(false);
  expect(readFileSync(join(prefs(), "preferences.xml"), "utf8")).toContain('<boolean name="key_sound_check" value="false" />');
  const app = readFileSync(join(prefs(), "preferences.xml"), "utf8");
  expect(app).toContain('<boolean name="key_shown_whats_new" value="true" />');
  expect(app).toContain('<boolean name="diagnostics_dialog_shown" value="true" />');
  expect(app).toContain('<boolean name="allow_diagnostics" value="false" />');
  expect(app).toContain('<boolean name="key_diagnostics_new" value="false" />');
  expect(app).toContain('<boolean name="key_signin_interrupted" value="false" />');
  // Applying them again changes nothing.
  await applySettings();
  expect(readFileSync(playback, "utf8")).toBe(xml);
});

// Sign-in opens Apple Music's sign-in at once; the player afterwards starts without it.
test("sign-in sets the interrupted sign-in flag and the player clears it", async () => {
  await applySettings(true);
  expect(readFileSync(join(prefs(), "preferences.xml"), "utf8")).toContain('<boolean name="key_signin_interrupted" value="true" />');
  await applySettings();
  const app = readFileSync(join(prefs(), "preferences.xml"), "utf8");
  expect(app).toContain('<boolean name="key_signin_interrupted" value="false" />');
  expect(app.match(/key_signin_interrupted/g)).toHaveLength(1);
});

// Android moves the file to .bak before it writes a new one. A write that stopped part way leaves
// both, and ATL loads the .bak, so Peel's settings start from it and the .bak goes only after.
test("sign-in follows which of Apple Music's dialogs are open, across log lines split between reads", () => {
  const dialogs = dialogWatch();
  dialogs.feed(" I/Activity(1): - onResume - yay!\n showing the Dialog com.apple.t$i@3ce");
  expect(dialogs.shown).toBe(0);
  // ATL starts some lines with a NUL byte.
  dialogs.feed("707d\n- onCreate - Dialog!\n\0showing the Dialog code@1\n");
  expect([...dialogs.open]).toEqual(["com.apple.t$i@3ce707d", "code@1"]);
  dialogs.feed("dismissing the Dialog code@1\nhiding the Dialog com.apple.t$i@3ce707d\n");
  expect(dialogs.open.size).toBe(0);
  expect(dialogs.shown).toBe(2);
});

test.skipIf(process.platform !== "linux")("a running peel --hires command holds hi-res back from an open Peel until it ends", async () => {
  // This process holds it: it does not hold itself back.
  const release = await holdSetup();
  expect(setupRunning()).toBe(false);
  release();
  expect(existsSync(join(atlDirs().state, "setup.pid"))).toBe(false);
  // The shell prints once it runs, so its command line is in /proc by then. Killed, it stops its sleep.
  const other = Bun.spawn(["sh", "-c", 'trap "kill $!; exit" TERM; sleep 30 & echo started; wait', "--hires"], { stdout: "pipe", stderr: "ignore" });
  try {
    await other.stdout.getReader().read();
    writeFileSync(join(atlDirs().state, "setup.pid"), String(other.pid));
    expect(setupRunning()).toBe(true);
    // A second command waits for the first, and does not take its marker.
    await expect(holdSetup()).rejects.toThrow("Another peel --hires command is running");
    other.kill(); await other.exited;
    expect(setupRunning()).toBe(false);
  } finally { other.kill(); }
});

test("a preferences backup that a stopped write left behind counts in place of the file", async () => {
  mkdirSync(prefs(), { recursive: true });
  const playback = join(prefs(), "com.apple.android.music.playback_preferences.xml");
  writeFileSync(`${playback}.bak`, `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <int name="subscription_status" value="1" />\n    <string name="kept">yes</string>\n</map>\n`);
  writeFileSync(playback, `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <boolean name="key_lo`);
  expect(signedIn()).toBe(true);
  await applySettings();
  const xml = readFileSync(playback, "utf8");
  expect(xml).toContain('<int name="subscription_status" value="1" />');
  expect(xml).toContain('<string name="kept">yes</string>');
  expect(xml).toContain('<boolean name="key_lossless_enabled" value="true" />');
  expect(xml).not.toContain("key_lo`");
  expect(existsSync(`${playback}.bak`)).toBe(false);
  expect(signedIn()).toBe(true);
});

test("an empty preferences file, which Android writes as <map />, gets the settings too", async () => {
  mkdirSync(prefs(), { recursive: true });
  writeFileSync(join(prefs(), "preferences.xml"), "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map />\n");
  await applySettings();
  expect(readFileSync(join(prefs(), "preferences.xml"), "utf8")).toContain('<boolean name="key_sound_check" value="false" />');
});

test("Apple Music counts as signed in once it records an active subscription", async () => {
  expect(signedIn()).toBe(false);
  await applySettings();
  expect(signedIn()).toBe(false);
  const playback = join(prefs(), "com.apple.android.music.playback_preferences.xml");
  writeFileSync(playback, readFileSync(playback, "utf8").replace("</map>", '    <int name="subscription_status" value="1" />\n</map>'));
  expect(signedIn()).toBe(true);
  // Without the runtime and the APKs, hi-res is still not set up.
  expect(atlReady()).toBe(false);
});

// The player's processes are found through /proc, so only on Linux.
test.skipIf(process.platform !== "linux")("a player that another process started counts until it ends, and a reused process ID does not", async () => {
  mkdirSync(atlDirs().state, { recursive: true });
  // A process whose command line names the runtime, as the player's do, and one that does not.
  const player = Bun.spawn(["sh", "-c", "sleep 30", join(home, "runtime", "bin", "android-translation-layer")]);
  const other = Bun.spawn(["sleep", "30"]);
  try {
    expect(playerElsewhere()).toBe(false);
    writeFileSync(join(atlDirs().state, "player.json"), JSON.stringify([other.pid]));
    expect(playerElsewhere()).toBe(false);
    writeFileSync(join(atlDirs().state, "player.json"), JSON.stringify([player.pid, other.pid]));
    expect(playerElsewhere()).toBe(true);
    // peel --hires status shows it.
    expect(atlStatus().running).toBe(player.pid);
    player.kill(); await player.exited;
    expect(playerElsewhere()).toBe(false);
  } finally { player.kill(); other.kill(); }
});

test("without PipeWire's tools, the status says so instead of failing", () => {
  const path = process.env.PATH;
  process.env.PATH = join(home, "no-tools");
  try { expect(atlStatus().pipewireRates).toBe("PipeWire not found"); } finally { process.env.PATH = path; }
});

test("starting the player without a runtime says how to set it up", async () => {
  await expect(atlController()).rejects.toThrow("peel --hires setup");
});

test.skipIf(!Bun.which("tar") || !atlSupported())("the runtime downloads, must match its SHA-256, and unpacks with long paths and executable commands", async () => {
  // An archive laid out as atl/tools/build-runtime.sh packs it, made with GNU tar.
  const source = join(home, "source", "peel-hires-runtime-x86_64"), deep = join(source, "usr", "lib", "java", "dex", "android_translation_layer", "natives", "a-rather-long-folder-name");
  mkdirSync(join(source, "bin"), { recursive: true }); mkdirSync(deep, { recursive: true });
  writeFileSync(join(source, "bin", "android-translation-layer"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(deep, "libtranslation_layer_main_with_a_long_name.so"), "library");
  const tar = Bun.spawnSync(["tar", "-C", join(home, "source"), "-cf", "-", "peel-hires-runtime-x86_64"]).stdout;
  const archive = Bun.zstdCompressSync(tar);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(new Uint8Array(archive)) });
  try {
    delete process.env.PEEL_ATL_RUNTIME;
    process.env.XDG_CACHE_HOME = join(home, "cache");
    process.env.PEEL_ATL_RUNTIME_URL = server.url.toString();
    // Another SHA-256: nothing is installed.
    process.env.PEEL_ATL_RUNTIME_SHA256 = "0".repeat(64);
    await expect(installRuntime(() => {})).rejects.toThrow("pinned SHA-256");
    expect(existsSync(atlDirs().runtime)).toBe(false);
    process.env.PEEL_ATL_RUNTIME_SHA256 = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
    const said: string[] = [];
    expect(await installRuntime(text => said.push(text))).toBe(true);
    expect(said[0]).toStartWith("Downloading the hi-res runtime");
    expect(said.at(-1)).toBe("Hi-res runtime installed.");
    // Nothing of the unpacking stays beside the runtime.
    expect(readdirSync(join(atlDirs().runtime, "..")).filter(name => name.startsWith("runtime."))).toEqual([]);
    const runtime = atlDirs().runtime;
    expect(statSync(join(runtime, "bin", "android-translation-layer")).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(runtime, "usr", "lib", "java", "dex", "android_translation_layer", "natives", "a-rather-long-folder-name", "libtranslation_layer_main_with_a_long_name.so"), "utf8")).toBe("library");
    // The same runtime again is not downloaded.
    expect(await installRuntime(() => {})).toBe(false);
    // A marked runtime that lost its program installs again.
    rmSync(join(runtime, "bin", "android-translation-layer"));
    expect(await installRuntime(() => {})).toBe(true);
    expect(existsSync(join(runtime, "bin", "android-translation-layer"))).toBe(true);
  } finally {
    server.stop(true);
    process.env.PEEL_ATL_RUNTIME = join(home, "runtime");
    delete process.env.PEEL_ATL_RUNTIME_URL; delete process.env.PEEL_ATL_RUNTIME_SHA256;
  }
});

// apkeep's listing for Apple Music on APKPure in December 2026. Betas sit among the releases, and the last entry is one.
const listing = "Versions available for com.apple.android.music on APKPure:\n| 4.0.0, 4.1.1, 4.2.0, 4.2.0-beta, 4.5.0, 4.8.0, 4.8.0-beta, 4.9.0-beta, 4.9.3, 4.9.7.2, 5.0.0, 5.0.0-beta, 5.0.1, 5.1.0-beta\n";

test("the update takes the newest stable Apple Music, never a beta", () => {
  expect(newestStable(listing)).toBe("5.0.1");
  expect(newestStable("| 5.0.1, 5.1.0 Beta 2, 5.1.0-rc1, 5.1.0-alpha, 5.1.0-preview")).toBe("5.0.1");
  expect(newestStable("| 5.1.0, 5.1.0-rc.1, 5.1.0 RC 1, 5.1.0-rc")).toBe("5.1.0");
  // APKPure's order is not strictly ascending.
  expect(newestStable("| 5.0.1, 4.9.7.2, 4.10.0")).toBe("5.0.1");
  expect(newestStable("| 5.1.0-beta")).toBeUndefined();
  expect(newestStable("")).toBeUndefined();
  // Output that is not a version list gives no version, so the update stops instead of comparing against it.
  expect(newestStable("Versions available for com.apple.android.music on APKPure:\n")).toBeUndefined();
  expect(newestStable("Error: failed, retry\n")).toBeUndefined();
});

test("Apple Music versions order by their numbers, with a beta before its release", () => {
  expect(compareVersions("5.1.0-beta", "5.0.1")).toBeGreaterThan(0);
  expect(compareVersions("5.1.0-beta", "5.1.0")).toBeLessThan(0);
  expect(compareVersions("5.1.0", "5.1.0-beta")).toBeGreaterThan(0);
  expect(compareVersions("4.9.7.2", "4.9.7")).toBeGreaterThan(0);
  expect(compareVersions("4.10.0", "4.9.7.2")).toBeGreaterThan(0);
  expect(compareVersions("5.0.1", "5.0.1")).toBe(0);
});
