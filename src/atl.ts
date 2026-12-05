// The hi-res player: Apple Music's Android app under Android Translation Layer (ATL, see atl/).
// ATL runs the app's playback service as an ordinary Linux process, with no window, and writes the
// app's decoded audio to PipeWire through ALSA at each song's own rate. Peel's host (src/hires.ts)
// drives it through PeelControl, a line protocol ATL serves on 127.0.0.1.
//
// Files: the runtime (ATL, its Java runtime and every library, built by atl/tools/bundle.py) in
// the cache, the verified Apple Music APKs and the app's data in Peel's data folder, logs in the
// state folder. GTK needs a Wayland display even without windows, so a headless Weston from the
// runtime runs beside ATL.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inflateRawSync } from "node:zlib";
import { verifyApk } from "./apk-verify";

const APPLE = "com.apple.android.music";
// Apple's signing certificate for Apple Music on Android (CN=Apple Inc).
export const APPLE_CERT = "88:BA:59:0E:C2:E1:EA:33:C4:45:8D:AF:59:48:9F:AE:E2:CE:F2:97:A9:B4:07:1E:18:CF:82:EF:53:11:00:AA";
const SERVICE = "com.apple.android.music.player.MediaPlaybackService";
// apkeep downloads Apple Music. A fixed release is checked against its SHA-256 before each use.
const APKEEP_VERSION = "1.1.0", APKEEP_SHA256 = "badd7ad9fa7d2f32abe01eaf33b7ff086361a95bbc000a33bf44b630d4bf2140";

const xdg = (name: string, fallback: string) => process.env[name] || join(homedir(), fallback);
export function atlDirs() {
  const data = join(xdg("XDG_DATA_HOME", ".local/share"), "peel", "hires"), cache = join(xdg("XDG_CACHE_HOME", ".cache"), "peel", "hires");
  return {
    runtime: process.env.PEEL_ATL_RUNTIME || join(cache, "runtime"),
    apk: join(data, "apk"), app: join(data, "app"),
    // ATL's own caches (compiled app, fonts) stay out of the listener's ~/.cache: ATL's newer
    // fontconfig once wrote cache files there that older applications could not read.
    cache: join(cache, "atl-cache"), downloads: join(cache, "downloads"),
    state: join(xdg("XDG_STATE_HOME", ".local/state"), "peel-hires"),
  };
}

interface Apks { version: string; files: string[] }
function apks(): Apks | undefined {
  try { return JSON.parse(readFileSync(join(atlDirs().apk, "apks.json"), "utf8")); } catch { return undefined; }
}
const prefsFile = (name: string) => join(atlDirs().app, `${APPLE}.apk_`, "shared_prefs", name);

export const runtimeInstalled = () => existsSync(join(atlDirs().runtime, "bin", "android-translation-layer"));
export const appleInstalled = () => !!apks();
// Apple Music records an active subscription once the listener signed in.
export function signedIn() {
  try { return /<int name="subscription_status" value="1"\s*\/>/.test(readFileSync(prefsFile(`${APPLE}.playback_preferences.xml`), "utf8")); } catch { return false; }
}
// The runtime and Apple Music's native libraries are built for x86_64.
export const atlSupported = () => process.platform === "linux" && process.arch === "x64";
export const atlReady = () => atlSupported() && runtimeInstalled() && appleInstalled() && signedIn();

// ---- Settings Apple Music must have for bit-perfect hi-res ------------------------------------

// Lossless and Hi-Res Lossless on, no Sound Check, no crossfade, and no bit stream switching:
// with switching on, ExoPlayer starts each song in AAC and moves to ALAC 10 to 20 seconds in.
// The files are written only while ATL is stopped, since the app keeps its own copy in memory.
const SETTINGS: Record<string, Record<string, string | boolean>> = {
  [`${APPLE}.playback_preferences.xml`]: {
    key_lossless_enabled: true, key_lossless_audio_switch: true, key_high_res_lossless_preference: true,
    key_wifi_audio_quality: "HIGH_RES_LOSSLESS", key_cellular_audio_quality: "HIGH_RES_LOSSLESS",
    key_is_bit_stream_switching_enabled: false, key_enable_crossfade: false, key_crossfade_off_preference: true,
  },
  "preferences.xml": { key_sound_check: false },
};
const xmlEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
export async function applySettings() {
  for (const [file, values] of Object.entries(SETTINGS)) {
    const path = prefsFile(file);
    let xml = existsSync(path) ? await readFile(path, "utf8") : "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n</map>\n";
    // Android writes an empty map as <map />.
    xml = xml.replace(/<map\s*\/>/, "<map>\n</map>");
    for (const [name, value] of Object.entries(values)) {
      const line = typeof value === "boolean" ? `<boolean name="${name}" value="${value}" />` : `<string name="${name}">${xmlEscape(value)}</string>`;
      const existing = new RegExp(`<(boolean|string) name="${name}"(?: value="[^"]*"\\s*/>|>[^<]*</string>)`);
      xml = existing.test(xml) ? xml.replace(existing, line) : xml.replace("</map>", `    ${line}\n</map>`);
    }
    await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
    // ATL restores a file from a .bak beside it, so none may stay behind.
    await rm(`${path}.bak`, { force: true });
    await writeFile(`${path}.part`, xml, { mode: 0o600 });
    await rename(`${path}.part`, path);
  }
}

// ---- The running player ------------------------------------------------------------------------

export interface Access { host: string; port: number; key: string }
interface Running { weston: ChildProcess; atl: ChildProcess; access: Access; display: string }
let running: Running | undefined;
let starting: Promise<Access> | undefined;

const alive = (child?: ChildProcess) => !!child && child.exitCode === null && child.signalCode === null;
const log = (name: string) => {
  const path = join(atlDirs().state, name);
  // Logs restart with each start, and a log that grew past 20 MB starts over.
  try { if (statSync(path).size > 20 << 20) writeFileSync(path, ""); } catch {}
  return path;
};

async function freePort() {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = server.port; server.stop(true);
  return port;
}

// One request on a connection of its own, for the start's ping.
async function ask(access: Access, command: string, timeout = 2000): Promise<any> {
  let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("no answer")), timeout);
      let buffer = "";
      Bun.connect({ hostname: access.host, port: access.port, socket: {
        open(s) { socket = s; s.write(`${access.key} ${command}\n`); },
        data(_s, data) { buffer += data.toString(); const end = buffer.indexOf("\n"); if (end >= 0) { try { resolve(JSON.parse(buffer.slice(0, end))); } catch (error) { reject(error); } } },
        close() { reject(new Error("closed")); }, error(_s, error) { reject(error); },
      } }).catch(reject);
    });
  } finally { clearTimeout(timer); socket?.end(); }
}

// Returns the address of a running player, starting Weston and ATL when none runs. The first
// start after an update compiles the app, which takes up to a minute; later starts take a second.
export function atlController(): Promise<Access> {
  if (running && alive(running.atl) && alive(running.weston)) return Promise.resolve(running.access);
  return starting ??= start().finally(() => { starting = undefined; });
}

// Every Weston and ATL this process started that still runs, also while they start.
const children = new Map<ChildProcess, "weston" | "atl">();
// Counts the stops, so a start that a stop interrupted ends instead of going on.
let stops = 0;
let displays = 0;

// The processes of the running player, so a host that ended without stopping them (killed, or
// crashed) does not leave a second Apple Music playing beside the next one.
const pidFile = () => join(atlDirs().state, "player.json");
function playerPids(): number[] {
  try {
    const pids: number[] = JSON.parse(readFileSync(pidFile(), "utf8"));
    const runtime = (() => { try { return realpathSync(atlDirs().runtime); } catch { return atlDirs().runtime; } })();
    return pids.filter(pid => { try { const line = readFileSync(`/proc/${pid}/cmdline`, "utf8"); return line.includes(runtime) || line.includes(atlDirs().runtime); } catch { return false; } });
  } catch { return []; }
}
function killLeftovers() {
  for (const pid of playerPids()) signal(pid, "SIGKILL");
}
// A player that another process, the host of an open Peel, started.
export const playerElsewhere = () => !running && playerPids().length > 0;
function refuseWhilePlaying() {
  if (playerElsewhere()) throw new Error("Hi-res plays in an open Peel. Close Peel, then run this again.");
}
// A process and everything it started. ART starts dex2oat, which compiles the app, in a process
// group of its own, so only its parent's list of children leads to it.
function descendants(pid: number): number[] {
  let tasks: string[] = [];
  try { tasks = readdirSync(`/proc/${pid}/task`); } catch { return []; }
  return tasks.flatMap(task => {
    try { return readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").split(" ").filter(Boolean).map(Number); } catch { return []; }
  }).flatMap(child => [child, ...descendants(child)]);
}
function signal(proc: ChildProcess | number, name: NodeJS.Signals) {
  const pid = typeof proc === "number" ? proc : proc.pid!;
  for (const each of [...descendants(pid), pid]) { try { process.kill(each, name); } catch {} }
}
// Weston's sockets, which a killed Weston leaves behind.
const sockets = new Set<string>();
const killPlayer = () => {
  for (const child of children.keys()) signal(child, "SIGKILL");
  for (const socket of sockets) for (const file of [socket, `${socket}.lock`]) rmSync(file, { force: true });
};
process.on("exit", killPlayer);
// A host ended by a signal runs no exit handlers, and the player would play on without it.
let signalsHandled = false;
function stopWithSignals() {
  if (signalsHandled) return;
  signalsHandled = true;
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130], ["SIGHUP", 129]] as const) process.once(signal, () => { killPlayer(); process.exit(code); });
}

function child(kind: "weston" | "atl", command: string, args: string[], options: Parameters<typeof spawn>[2], logName: string) {
  const out = openSync(log(logName), "w");
  const proc = spawn(command, args, { ...options, stdio: ["ignore", out, out] });
  closeSync(out);
  children.set(proc, kind);
  proc.once("exit", () => children.delete(proc));
  return proc;
}

async function start(): Promise<Access> {
  await atlStop();
  const stop = stops;
  const interrupted = () => { if (stops !== stop) throw new Error("The hi-res player was stopped while it started."); };
  killLeftovers();
  stopWithSignals();
  const dirs = atlDirs(), files = apks();
  if (!runtimeInstalled()) throw new Error("The hi-res runtime is not installed. Run: peel --hires setup");
  if (!files) throw new Error("Apple Music is not installed for hi-res. Run: peel --hires setup");
  if (!signedIn()) throw new Error("Apple Music is not signed in. Run: peel --hires signin");
  await Promise.all([dirs.state, dirs.cache, dirs.app].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
  await applySettings();
  interrupted();
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid!()}`;
  // A new name for each Weston, so a new one never meets the socket of one that was killed.
  const display = `peel-hires-${process.pid}-${++displays}`, socket = join(runtimeDir, display);
  const weston = child("weston", join(dirs.runtime, "bin", "weston"), ["--backend=headless", "--renderer=pixman", "--shell=kiosk-shell.so",
    `--socket=${display}`, "--width=1100", "--height=800", "--no-config", "--idle-time=0"],
    { env: { PATH: "/usr/bin:/bin", HOME: homedir(), XDG_RUNTIME_DIR: runtimeDir } }, "weston.log");
  sockets.add(socket);
  weston.once("exit", () => { sockets.delete(socket); for (const file of [socket, `${socket}.lock`]) rmSync(file, { force: true }); });
  for (const until = Date.now() + 10000; !existsSync(socket); await sleep(20)) {
    if (!alive(weston) || Date.now() > until) { signal(weston, "SIGKILL"); interrupted(); throw new Error(`The hi-res display did not start. See ${log("weston.log")}`); }
  }
  const access: Access = { host: "127.0.0.1", port: await freePort(), key: Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("hex") };
  if (stops !== stop) { signal(weston, "SIGTERM"); interrupted(); }
  const keyFile = join(dirs.state, "control-key");
  writeFileSync(keyFile, access.key, { mode: 0o600 });
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin", HOME: homedir(), XDG_RUNTIME_DIR: runtimeDir, WAYLAND_DISPLAY: display,
    ANDROID_APP_DATA_DIR: dirs.app, XDG_CACHE_HOME: dirs.cache, PEEL_CONTROL: `${access.port} ${keyFile}`, PEEL_PLAYBACK_SERVICE: SERVICE,
    // The stream's name in PipeWire, which Peel's silence check and the listener's mixer show.
    PIPEWIRE_PROPS: '{ application.name = "Peel" node.name = "peel-hires" node.description = "Peel hi-res" application.icon-name = "audio-x-generic" }',
    GSK_RENDERER: "cairo", GTK_A11Y: "none",
    // No session bus: Peel has its own media controls, and the app's would show twice.
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent",
  };
  if (process.env.PEEL_HIRES_SINK) env.PIPEWIRE_NODE = process.env.PEEL_HIRES_SINK;
  // -Xmx512m: ExoPlayer buffers about 190 MB of a 192 kHz song, more than ART's default heap.
  const atl = child("atl", join(dirs.runtime, "bin", "android-translation-layer"), ["-X", "-Xmx512m", "--instrument", "android.media.session.PeelPlayback",
    ...files.files.map(name => join(dirs.apk, name))], { cwd: dirs.apk, env }, "atl.log");
  const current: Running = { weston, atl, access, display };
  running = current;
  writeFileSync(pidFile(), JSON.stringify([atl.pid, weston.pid]), { mode: 0o600 });
  // ATL and Weston live and end together.
  atl.once("exit", () => { if (alive(weston)) signal(weston, "SIGTERM"); if (running === current) running = undefined; });
  weston.once("exit", () => { if (alive(atl)) signal(atl, "SIGKILL"); if (running === current) running = undefined; });
  for (const until = Date.now() + 180000; ; await sleep(100)) {
    interrupted();
    if (!alive(atl)) throw new Error(`Apple Music stopped while starting. See ${log("atl.log")}`);
    try { if ((await ask(access, "ping", 1000))?.ok) return access; } catch {}
    if (Date.now() > until) { await atlStop(); throw new Error(`Apple Music did not start within 3 minutes. See ${log("atl.log")}`); }
  }
}

// Stops ATL and Weston, also while they start. ATL is killed: Apple's static destructors can hang
// in exit().
export async function atlStop() {
  stops++;
  running = undefined;
  const all = [...children];
  if (!all.length) return;
  for (const [proc, kind] of all) signal(proc, kind === "atl" ? "SIGKILL" : "SIGTERM");
  const ended = (proc: ChildProcess) => alive(proc) ? new Promise(resolve => proc.once("exit", resolve)) : Promise.resolve();
  await Promise.race([Promise.all(all.map(([proc]) => ended(proc))), sleep(5000)]);
  for (const [proc] of all) if (alive(proc)) signal(proc, "SIGKILL");
}

// ---- Setup: runtime, Apple Music, sign-in ------------------------------------------------------

async function apkeep(say: (text: string) => void) {
  const dirs = atlDirs(), bin = join(dirs.downloads, "apkeep");
  const valid = async (path: string) => existsSync(path) && new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex") === APKEEP_SHA256;
  if (!await valid(bin)) {
    say(`Downloading apkeep ${APKEEP_VERSION}...`);
    await mkdir(dirs.downloads, { recursive: true, mode: 0o700 });
    const response = await fetch(`https://github.com/EFForg/apkeep/releases/download/${APKEEP_VERSION}/apkeep-x86_64-unknown-linux-gnu`);
    if (!response.ok) throw new Error(`Downloading apkeep failed: HTTP ${response.status}`);
    await Bun.write(`${bin}.part`, response);
    if (!await valid(`${bin}.part`)) { await rm(`${bin}.part`, { force: true }); throw new Error("apkeep does not match its pinned SHA-256."); }
    await chmod(`${bin}.part`, 0o700);
    await rename(`${bin}.part`, bin);
  }
  return bin;
}

// The entries of a ZIP file (an XAPK) that the filter takes, written into dest. Stored and
// deflated entries only, which is what XAPKs hold.
async function unzip(file: string, dest: string, take: (name: string) => boolean) {
  const zip = Buffer.from(await Bun.file(file).arrayBuffer());
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("The Apple Music download is not a ZIP file.");
  const count = zip.readUInt16LE(eocd + 10), names: string[] = [];
  for (let at = zip.readUInt32LE(eocd + 16), n = 0; n < count; n++) {
    const method = zip.readUInt16LE(at + 10), size = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28);
    const extra = zip.readUInt16LE(at + 30), comment = zip.readUInt16LE(at + 32), local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extra + comment;
    if (!take(name) || name.includes("/") || name.startsWith(".")) continue;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28), data = zip.subarray(start, start + size);
    if (method !== 0 && method !== 8) throw new Error(`${name} uses an unsupported compression.`);
    await writeFile(join(dest, name), method === 8 ? inflateRawSync(data) : data, { mode: 0o600 });
    names.push(name);
  }
  return names;
}

// Downloads the newest Apple Music, checks Apple's signature on every APK and swaps it in. Peel's
// host starts the new version the next time it starts the player.
export async function updateApple(say: (text: string) => void = console.log, force = false) {
  const dirs = atlDirs(), bin = await apkeep(say);
  const list = Bun.spawnSync([bin, "-l", "-a", APPLE, "-d", "apk-pure", "-o", "arch=x86_64"], { stdout: "pipe", stderr: "pipe" });
  const want = list.stdout.toString().trim().split("\n").pop()?.split(",").map(part => part.replace(/^[ |]*/, "").trim()).filter(Boolean).pop();
  if (!want || !/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(want)) throw new Error("Could not read the newest Apple Music version.");
  if (apks()?.version === want && !force) { say(`Apple Music ${want} is current.`); return false; }
  refuseWhilePlaying();
  say(`Downloading Apple Music ${want}...`);
  await mkdir(dirs.downloads, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(dirs.downloads, "apple-"));
  try {
    const got = Bun.spawnSync([bin, "-a", `${APPLE}@${want}`, "-d", "apk-pure", "-o", "acknowledge_dangers=true,arch=x86_64", work], { stdout: "ignore", stderr: "pipe" });
    const xapk = (await readdir(work)).find(name => name.endsWith(".xapk"));
    if (got.exitCode !== 0 || !xapk) throw new Error(`The Apple Music download failed: ${got.stderr.toString().trim().split("\n").pop() ?? ""}`);
    const unpacked = join(work, "apks");
    await mkdir(unpacked);
    const names = await unzip(join(work, xapk), unpacked, name => name === `${APPLE}.apk` || /^config\.(x86_64|[a-z]*dpi)\.apk$/.test(name));
    if (!names.includes(`${APPLE}.apk`) || !names.includes("config.x86_64.apk")) throw new Error("The Apple Music download lacks its base or x86_64 APK.");
    // The base first: ATL takes the first APK as the app.
    const files = [`${APPLE}.apk`, ...names.filter(name => name !== `${APPLE}.apk`).sort()];
    for (const name of files) verifyApk(join(unpacked, name), APPLE_CERT);
    await writeFile(join(unpacked, "apks.json"), JSON.stringify({ version: want, files } satisfies Apks));
    await atlStop();
    await mkdir(join(dirs.apk, ".."), { recursive: true, mode: 0o700 });
    await rm(`${dirs.apk}.old`, { recursive: true, force: true });
    if (existsSync(dirs.apk)) await rename(dirs.apk, `${dirs.apk}.old`);
    await rename(unpacked, dirs.apk);
    await rm(`${dirs.apk}.old`, { recursive: true, force: true });
    say(`Apple Music ${want} installed.`);
    // ART compiles a new APK on its first start, which takes about 10 seconds. Starting it once
    // here keeps that wait out of the first song.
    if (signedIn() && runtimeInstalled()) {
      say("Preparing it...");
      // The update is installed either way; the first song then waits for the compile instead.
      try { await atlController(); } catch (error) { say(`Could not prepare it: ${(error as Error).message}`); } finally { await atlStop(); }
    }
    return true;
  } finally { await rm(work, { recursive: true, force: true }); }
}

// Opens Apple Music in a window on the listener's display to sign in, and closes it once the
// subscription shows as active.
export async function signIn(say: (text: string) => void = console.log) {
  const dirs = atlDirs(), files = apks();
  if (!files || !runtimeInstalled()) throw new Error("Set up hi-res first: peel --hires setup");
  if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) throw new Error("Signing in needs a desktop session: run this in a terminal on the desktop.");
  refuseWhilePlaying();
  await atlStop();
  await Promise.all([dirs.state, dirs.cache, dirs.app].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
  await applySettings();
  // Signed in already, the listener signs in again or switches accounts, and closes the window.
  const again = signedIn();
  say(again ? "Opening Apple Music. Sign in again there, then close its window." : "Opening Apple Music. Sign in there; the window closes once your subscription shows as active.");
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: homedir(), ANDROID_APP_DATA_DIR: dirs.app, XDG_CACHE_HOME: dirs.cache, GSK_RENDERER: "cairo", GTK_A11Y: "none", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
  for (const name of ["XDG_RUNTIME_DIR", "WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY", "LANG"]) if (process.env[name]) env[name] = process.env[name]!;
  const out = openSync(log("signin.log"), "w");
  const app = spawn(join(dirs.runtime, "bin", "android-translation-layer"), ["-w", "1100", "-h", "800", "-X", "-Xmx512m", ...files.files.map(name => join(dirs.apk, name))],
    { cwd: dirs.apk, env, stdio: ["ignore", out, out] });
  closeSync(out);
  const stop = () => { signal(app, "SIGKILL"); process.exit(130); };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  try {
    for (const until = Date.now() + 15 * 60000; ; await sleep(2000)) {
      if (!again && signedIn()) { await sleep(3000); say("Signed in."); return; }
      if (!alive(app)) {
        if (again && signedIn()) { say("Signed in."); return; }
        throw new Error("Apple Music closed before the sign-in finished. Run peel --hires signin again.");
      }
      if (!again && Date.now() > until) throw new Error("Not signed in after 15 minutes.");
    }
  } finally { process.off("SIGINT", stop).off("SIGTERM", stop); signal(app, "SIGKILL"); }
}

export async function atlSetup(say: (text: string) => void = console.log) {
  if (!atlSupported()) throw new Error("Hi-res playback runs on Linux on x86_64 computers.");
  if (!runtimeInstalled()) throw new Error(`The hi-res runtime is missing in ${atlDirs().runtime}. Build it with atl/tools/bundle.py, or set PEEL_ATL_RUNTIME.`);
  await updateApple(say);
  if (!signedIn()) await signIn(say);
  await applySettings();
  say("Hi-res is set up. Peel plays through it from its next start.");
}

export function atlStatus() {
  const dirs = atlDirs();
  return {
    runtime: runtimeInstalled() ? dirs.runtime : "missing", apple: apks()?.version ?? "missing", signedIn: signedIn(),
    running: running && alive(running.atl) ? running.atl.pid : playerPids()[0], logs: dirs.state,
  };
}
