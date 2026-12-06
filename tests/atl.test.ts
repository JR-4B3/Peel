// The parts of the hi-res player (src/atl.ts) that need no runtime: Apple Music's settings, the
// sign-in check, and the guard against a second player beside a running one.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appleInstalled, applySettings, atlController, atlDirs, atlStatus, atlSupported, installRuntime, atlReady, playerElsewhere, retireWaydroid, signIn, signedIn } from "../src/atl";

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
// A process's start time, field 22 of /proc/<pid>/stat, as Peel records it.
const started = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19];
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
  // Applying them again changes nothing.
  await applySettings();
  expect(readFileSync(playback, "utf8")).toBe(xml);
});

// Android moves the file to .bak before it writes a new one. A write that stopped part way leaves
// both, and ATL loads the .bak, so Peel's settings start from it and the .bak goes only after.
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
  mkdirSync(atlDirs().data, { recursive: true });
  const player = Bun.spawn(["sleep", "30"]), other = Bun.spawn(["sleep", "30"]);
  try {
    expect(playerElsewhere()).toBe(false);
    // A process whose start time is not the recorded one is another program that got the ID.
    writeFileSync(join(atlDirs().data, "player.json"), JSON.stringify({ owner: { pid: 1 }, processes: [{ pid: other.pid, start: "1" }] }));
    expect(playerElsewhere()).toBe(false);
    writeFileSync(join(atlDirs().data, "player.json"), JSON.stringify({ owner: { pid: 1 }, processes: [{ pid: player.pid, start: started(player.pid) }, { pid: other.pid, start: "1" }] }));
    expect(playerElsewhere()).toBe(true);
    // peel --hires status shows it.
    expect(atlStatus().running).toBe(player.pid);
    player.kill(); await player.exited;
    expect(playerElsewhere()).toBe(false);
  } finally { player.kill(); other.kill(); }
});

// The lock is the kernel's flock, and processes are told apart through /proc, so only on Linux.
test.skipIf(process.platform !== "linux")("no player starts while another process holds Apple Music's app data, and a crashed host's player is stopped", async () => {
  mkdirSync(atlDirs().data, { recursive: true });
  mkdirSync(join(home, "runtime", "bin"), { recursive: true });
  for (const name of ["android-translation-layer", "weston"]) writeFileSync(join(home, "runtime", "bin", name), "#!/bin/sh\n", { mode: 0o755 });
  const { dlopen, FFIType } = await import("bun:ffi");
  const { flock } = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols;
  const lock = join(atlDirs().data, "app.lock");
  // A process that holds the lock as ATL does, through the file it got from the Peel that started it.
  // Peel tells the player's processes apart by their start times before it stops one.
  const holder = (kind: string, pid: number, command: string[]) => {
    const fd = openSync(lock, "a");
    expect(flock(fd, 6)).toBe(0);
    const proc = Bun.spawn(command, { stdio: ["ignore", "ignore", "ignore", fd] });
    closeSync(fd);
    writeFileSync(`${lock}.json`, JSON.stringify({ pid, start: "1", kind }));
    return proc;
  };
  // A sign-in window whose Peel is gone keeps the lock until it closes.
  const window = holder("signin", process.pid, ["sleep", "30"]);
  try {
    await expect(atlController()).rejects.toThrow("sign-in window is open");
    // A Peel with another state folder uses the same app data, so the same lock.
    process.env.XDG_STATE_HOME = join(home, "other-state");
    try { await expect(atlController()).rejects.toThrow("sign-in window is open"); } finally { process.env.XDG_STATE_HOME = join(home, "state"); }
    window.kill(); await window.exited;
    await expect(atlController()).rejects.toThrow("Apple Music is not installed");
  } finally { window.kill(); }
  const ended = async (proc: { exited: Promise<number> }) => Promise.race([proc.exited.then(() => "ended"), Bun.sleep(300).then(() => "running")]);
  // A player whose host crashed is stopped through its record, whatever its command line names
  // (another runtime, after PEEL_ATL_RUNTIME changed), and the new host takes the lock.
  const recorded = holder("player", 999999999, [process.execPath, "-e", "await Bun.sleep(30000)", "/elsewhere/bin/player"]);
  writeFileSync(join(atlDirs().data, "player.json"), JSON.stringify({ owner: { pid: 999999999, start: "1" }, processes: [{ pid: recorded.pid, start: started(recorded.pid) }] }));
  try {
    await expect(atlController()).rejects.toThrow("Apple Music is not installed");
    expect(await ended(recorded)).toBe("ended");
  } finally { recorded.kill(); }
  // A host that crashed before it wrote the record leaves an ATL that holds the lock: found by its
  // open lock file. A lock user that is not ATL stays, and the lock counts as held.
  rmSync(join(atlDirs().data, "player.json"), { force: true });
  const other = holder("player", 999999999, [process.execPath, "-e", "await Bun.sleep(30000)", "/elsewhere/bin/other"]);
  try {
    await expect(atlController()).rejects.toThrow("Hi-res plays in an open Peel");
    expect(await ended(other)).toBe("running");
  } finally { other.kill(); await other.exited; }
  const unrecorded = holder("player", 999999999, [process.execPath, "-e", "await Bun.sleep(30000)", "/elsewhere/bin/android-translation-layer"]);
  try {
    await expect(atlController()).rejects.toThrow("Apple Music is not installed");
    expect(await ended(unrecorded)).toBe("ended");
  } finally { unrecorded.kill(); rmSync(join(home, "runtime"), { recursive: true, force: true }); }
}, 15000);

test.skipIf(process.platform !== "linux")("an APK update that stopped before the new APKs played gives the old ones back on the next start, if they are all there", async () => {
  mkdirSync(join(home, "runtime", "bin"), { recursive: true });
  for (const name of ["android-translation-layer", "weston"]) writeFileSync(join(home, "runtime", "bin", name), "#!/bin/sh\n", { mode: 0o755 });
  const apk = atlDirs().apk;
  const set = (dir: string, version: string, complete = true) => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "apks.json"), JSON.stringify({ version, files: ["com.apple.android.music.apk", "config.x86_64.apk"] }));
    writeFileSync(join(dir, "com.apple.android.music.apk"), "base");
    if (complete) writeFileSync(join(dir, "config.x86_64.apk"), "split");
  };
  try {
    // Both sets: the new APKs never played.
    set(`${apk}.old`, "5.0"); set(apk, "5.1");
    await expect(atlController()).rejects.toThrow("not signed in");
    expect(atlStatus().apple).toBe("5.0");
    expect(existsSync(`${apk}.old`)).toBe(false);
    // Only the moved-aside set: the swap stopped between its two renames. It still counts as installed.
    rmSync(apk, { recursive: true }); set(`${apk}.old`, "5.0");
    expect(appleInstalled()).toBe(true);
    await expect(atlController()).rejects.toThrow("not signed in");
    expect(atlStatus().apple).toBe("5.0");
    // A backup missing a file is not restored over a working set, and a committed one being deleted is cleared.
    set(apk, "5.1"); set(`${apk}.old`, "5.0", false); set(`${apk}.done.123`, "4.9");
    await expect(atlController()).rejects.toThrow("not signed in");
    expect(atlStatus().apple).toBe("5.1");
    expect(existsSync(`${apk}.old`)).toBe(false);
    expect(existsSync(`${apk}.done.123`)).toBe(false);
    // A backup whose list names a folder is not complete either.
    set(`${apk}.old`, "5.0"); mkdirSync(join(`${apk}.old`, "folder.apk")); writeFileSync(join(`${apk}.old`, "folder.apk", "x"), "x");
    writeFileSync(join(`${apk}.old`, "apks.json"), JSON.stringify({ version: "5.0", files: ["com.apple.android.music.apk", "folder.apk"] }));
    await expect(atlController()).rejects.toThrow("not signed in");
    expect(atlStatus().apple).toBe("5.1");
    // A damaged list counts as no APKs, and a damaged backup is not restored.
    writeFileSync(join(apk, "apks.json"), "{}");
    expect(appleInstalled()).toBe(false);
    set(apk, "5.1"); set(`${apk}.old`, "5.0"); writeFileSync(join(`${apk}.old`, "apks.json"), JSON.stringify({ version: "5.0", files: ["../escape.apk"] }));
    await expect(atlController()).rejects.toThrow("not signed in");
    expect(atlStatus().apple).toBe("5.1");
  } finally { rmSync(join(home, "runtime"), { recursive: true, force: true }); }
});

test("without PipeWire's tools, the status says so instead of failing", () => {
  const path = process.env.PATH;
  process.env.PATH = join(home, "no-tools");
  try { expect(atlStatus().pipewireRates).toBe("PipeWire not found"); } finally { process.env.PATH = path; }
});

test.skipIf(process.platform === "win32")("a rate PipeWire forces on every device shows in the status", () => {
  const bin = join(home, "pw-bin"), path = process.env.PATH;
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pw-metadata"), `#!/bin/sh\ncase "$4" in\n  clock.allowed-rates) echo "update: id:0 key:'clock.allowed-rates' value:'[ 44100 48000 96000 ]' type:''" ;;\n  clock.force-rate) echo "update: id:0 key:'clock.force-rate' value:'48000' type:''" ;;\nesac\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  try { expect(atlStatus().pipewireRates).toBe("44100 48000 96000 (forced to 48000 Hz)"); } finally { process.env.PATH = path; }
});

test("starting the player without a runtime says how to set it up", async () => {
  await expect(atlController()).rejects.toThrow("peel --hires setup");
});

// The lock is the kernel's flock, so only on Linux.
test.skipIf(process.platform !== "linux")("signing in again with an Apple Music that cannot start says so instead of reporting success", async () => {
  mkdirSync(join(home, "runtime", "bin"), { recursive: true });
  // Present, but not a program that can run.
  for (const name of ["android-translation-layer", "weston"]) writeFileSync(join(home, "runtime", "bin", name), "", { mode: 0o644 });
  const apk = atlDirs().apk;
  mkdirSync(apk, { recursive: true });
  writeFileSync(join(apk, "apks.json"), JSON.stringify({ version: "5.0", files: ["com.apple.android.music.apk"] }));
  writeFileSync(join(apk, "com.apple.android.music.apk"), "base");
  mkdirSync(prefs(), { recursive: true });
  writeFileSync(join(prefs(), "com.apple.android.music.playback_preferences.xml"), `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n    <int name="subscription_status" value="1" />\n</map>\n`);
  const display = process.env.WAYLAND_DISPLAY;
  process.env.WAYLAND_DISPLAY = "peel-test-none";
  try {
    await expect(signIn(() => {})).rejects.toThrow("could not open");
    // One that starts but fails at once, before any window, too.
    writeFileSync(join(home, "runtime", "bin", "android-translation-layer"), "#!/bin/sh\necho 'Could not open display' >&2\nexit 1\n");
    chmodSync(join(home, "runtime", "bin", "android-translation-layer"), 0o755);
    await expect(signIn(() => {})).rejects.toThrow("could not open");
  }
  finally {
    if (display === undefined) delete process.env.WAYLAND_DISPLAY; else process.env.WAYLAND_DISPLAY = display;
    rmSync(join(home, "runtime"), { recursive: true, force: true });
  }
}, 15000);

test("setup removes the timers and command of the earlier Waydroid hi-res, and leaves other files", async () => {
  const fake = join(home, "fake-home"), units = join(fake, ".config", "systemd", "user"), bin = join(fake, ".local", "bin");
  mkdirSync(units, { recursive: true }); mkdirSync(bin, { recursive: true });
  for (const unit of ["peel-hires-watchdog.timer", "peel-hires-update.service", "other.service"]) writeFileSync(join(units, unit), "");
  writeFileSync(join(bin, "peel-hires"), "#!/bin/sh\n# Runs peel-hires from the Peel release that /x/current names.\n");
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, PATH: process.env.PATH };
  // No systemctl on PATH, so the test cannot stop this computer's own units.
  Object.assign(process.env, { HOME: fake, XDG_CONFIG_HOME: join(fake, ".config"), PATH: join(home, "no-tools") });
  try {
    const said: string[] = [];
    await retireWaydroid(text => said.push(text));
    expect(readdirSync(units)).toEqual(["other.service"]);
    expect(existsSync(join(bin, "peel-hires"))).toBe(false);
    expect(said[0]).toContain("sudo rm -r /usr/local/libexec/peel-hires");
    // Nothing left: nothing to say. Another program's peel-hires stays.
    writeFileSync(join(bin, "peel-hires"), "#!/bin/sh\necho mine\n");
    said.length = 0;
    await retireWaydroid(text => said.push(text));
    expect(said).toEqual([]);
    expect(existsSync(join(bin, "peel-hires"))).toBe(true);
  } finally { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
});

test("a runtime missing Weston counts as not installed", async () => {
  mkdirSync(join(home, "runtime", "bin"), { recursive: true });
  writeFileSync(join(home, "runtime", "bin", "android-translation-layer"), "#!/bin/sh\n", { mode: 0o755 });
  try { await expect(atlController()).rejects.toThrow("peel --hires setup"); } finally { rmSync(join(home, "runtime"), { recursive: true, force: true }); }
});

test.skipIf(!Bun.which("tar") || !atlSupported())("the runtime downloads, must match its SHA-256, and unpacks with long paths and executable commands", async () => {
  // An archive laid out as atl/tools/build-runtime.sh packs it, made with GNU tar.
  const source = join(home, "source", "peel-hires-runtime-x86_64"), deep = join(source, "usr", "lib", "java", "dex", "android_translation_layer", "natives", "a-rather-long-folder-name");
  mkdirSync(join(source, "bin"), { recursive: true }); mkdirSync(deep, { recursive: true });
  for (const name of ["android-translation-layer", "weston"]) writeFileSync(join(source, "bin", name), "#!/bin/sh\n", { mode: 0o755 });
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
