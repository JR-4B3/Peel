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
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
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
// Android moves a preferences file to .bak before it writes a new one and deletes the .bak once
// the new file is complete. ATL is always killed, so a .bak can stay behind beside a half-written
// file, and ATL then loads the .bak. Peel reads it first too.
function prefsText(path: string) {
  for (const file of [`${path}.bak`, path]) { try { return readFileSync(file, "utf8"); } catch {} }
  return undefined;
}

export const runtimeInstalled = () => existsSync(join(atlDirs().runtime, "bin", "android-translation-layer"));
export const appleInstalled = () => !!apks();
// Apple Music records an active subscription once the listener signed in.
export function signedIn() {
  return /<int name="subscription_status" value="1"\s*\/>/.test(prefsText(prefsFile(`${APPLE}.playback_preferences.xml`)) ?? "");
}
// The runtime and Apple Music's native libraries are built for x86_64.
export const atlSupported = () => process.platform === "linux" && process.arch === "x64";
function requireSupported() {
  if (!atlSupported()) throw new Error("Hi-res playback runs on Linux on x86_64 computers.");
}
export const atlReady = () => atlSupported() && runtimeInstalled() && appleInstalled() && signedIn() && !setupRunning();

// peel --hires setup, signin and update start Apple Music themselves. While one runs, hi-res does
// not count as ready, so an open Peel does not start a second Apple Music on the same data.
const setupFile = () => join(atlDirs().state, "setup.pid");
export function setupRunning() {
  try {
    const pid = Number(readFileSync(setupFile(), "utf8"));
    // A process that ended without removing the file, and another that got its number, do not count.
    return Number.isInteger(pid) && pid > 0 && pid !== process.pid && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("--hires");
  } catch { return false; }
}
export async function holdSetup() {
  if (setupRunning()) throw new Error("Another peel --hires command is running. Wait for it to finish.");
  await mkdir(atlDirs().state, { recursive: true, mode: 0o700 });
  writeFileSync(setupFile(), String(process.pid));
  // Only this process's own marker goes.
  return () => { try { if (readFileSync(setupFile(), "utf8") === String(process.pid)) rmSync(setupFile(), { force: true }); } catch {} };
}

// ---- Settings Apple Music must have for bit-perfect hi-res ------------------------------------

// Lossless and Hi-Res Lossless on, no Sound Check, no crossfade, and no bit stream switching:
// with switching on, ExoPlayer starts each song in AAC and moves to ALAC 10 to 20 seconds in.
// The welcome card (key_shown_whats_new) is skipped, and the diagnostics question is answered with
// Don't send, so the sign-in window shows only the sign-in.
// The files are written only while ATL is stopped, since the app keeps its own copy in memory.
const SETTINGS: Record<string, Record<string, string | boolean>> = {
  [`${APPLE}.playback_preferences.xml`]: {
    key_lossless_enabled: true, key_lossless_audio_switch: true, key_high_res_lossless_preference: true,
    key_wifi_audio_quality: "HIGH_RES_LOSSLESS", key_cellular_audio_quality: "HIGH_RES_LOSSLESS",
    key_is_bit_stream_switching_enabled: false, key_enable_crossfade: false, key_crossfade_off_preference: true,
  },
  "preferences.xml": { key_sound_check: false, key_shown_whats_new: true, diagnostics_dialog_shown: true, key_diagnostics_new: false, allow_diagnostics: false },
};
const xmlEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
// Apple Music's start screen opens its sign-in at once while key_signin_interrupted is set, instead
// of loading its main screen, which ATL cannot draw. Sign-in sets it and the player clears it.
export async function applySettings(signingIn = false) {
  const settings = { ...SETTINGS, "preferences.xml": { ...SETTINGS["preferences.xml"], key_signin_interrupted: signingIn } };
  for (const [file, values] of Object.entries(settings)) {
    const path = prefsFile(file);
    let xml = prefsText(path) ?? "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n</map>\n";
    // Android writes an empty map as <map />.
    xml = xml.replace(/<map\s*\/>/, "<map>\n</map>");
    for (const [name, value] of Object.entries(values)) {
      const line = typeof value === "boolean" ? `<boolean name="${name}" value="${value}" />` : `<string name="${name}">${xmlEscape(value)}</string>`;
      const existing = new RegExp(`<(boolean|string) name="${name}"(?: value="[^"]*"\\s*/>|>[^<]*</string>)`);
      xml = existing.test(xml) ? xml.replace(existing, line) : xml.replace("</map>", `    ${line}\n</map>`);
    }
    await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
    await writeFile(`${path}.part`, xml, { mode: 0o600 });
    await rename(`${path}.part`, path);
    // Only once the new file is complete: ATL would load a .bak left beside it instead.
    await rm(`${path}.bak`, { force: true });
  }
}

// ---- Reporting to the terminal ------------------------------------------------------------------

// How setup reports: say prints a line, progress (in a terminal only) rewrites one line in place.
export type Say = ((text: string) => void) & { progress?: (text: string) => void; clear?: () => void };
// The reporter for peel --hires commands. A progress line is cleared before the next line prints.
export function terminalSay(): Say {
  const tty = !!process.stdout.isTTY;
  let shown = false;
  const clear = () => { if (shown) { process.stdout.write("\r\x1b[2K"); shown = false; } };
  let last = "";
  const say: Say = (text: string) => { clear(); console.log(text); };
  say.clear = clear;
  // A line that did not change is not written again.
  if (tty) say.progress = (text: string) => { if (shown && text === last) return; process.stdout.write(`\r\x1b[2K${text}`); shown = true; last = text; };
  return say;
}
const megabytes = (bytes: number) => `${Math.round(bytes / (1 << 20))} MB`;
// The bytes of the files in a folder and its subfolders, for download progress.
function folderBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      total += entry.isDirectory() ? folderBytes(path) : (() => { try { return statSync(path).size; } catch { return 0; } })();
    }
  } catch {}
  return total;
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
// say hears what a long start does, such as downloading a new runtime after a Peel update.
export function atlController(say: (text: string) => void = () => {}): Promise<Access> {
  if (atlRunning()) return Promise.resolve(running!.access);
  return starting ??= start(say).finally(() => { starting = undefined; });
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
// Whether this process's player runs and answers, as opposed to starting or stopped.
export const atlRunning = () => !!running && alive(running.atl) && alive(running.weston);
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
    // Only positive IDs: process.kill(0) would signal this process's own group.
    try { return readFileSync(`/proc/${pid}/task/${task}/children`, "utf8").trim().split(/\s+/).map(Number).filter(child => Number.isInteger(child) && child > 0); } catch { return []; }
  }).flatMap(child => [child, ...descendants(child)]);
}
function signal(proc: ChildProcess | number, name: NodeJS.Signals) {
  const pid = typeof proc === "number" ? proc : proc.pid;
  if (!pid || pid <= 0) return;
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

async function start(say: (text: string) => void): Promise<Access> {
  await atlStop();
  const stop = stops;
  const interrupted = () => { if (stops !== stop) throw new Error("The hi-res player was stopped while it started."); };
  killLeftovers();
  stopWithSignals();
  const dirs = atlDirs(), files = apks();
  if (!runtimeInstalled()) throw new Error("The hi-res runtime is not installed. Run: peel --hires setup");
  // A Peel update can bring a new runtime.
  if (RUNTIME.sha256 && !runtimeCurrent()) await installRuntime(say, true);
  interrupted();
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
  await Promise.race([Promise.all(all.map(([proc]) => ended(proc))), sleep(5000, undefined, { ref: false })]);
  for (const [proc] of all) if (alive(proc)) signal(proc, "SIGKILL");
}

// ---- Setup: runtime, Apple Music, sign-in ------------------------------------------------------

// The runtime, built from atl/ by .github/workflows/hires-runtime.yml and published as a release
// asset. Peel trusts only the archive with this SHA-256, so a new runtime comes with a new Peel.
const RUNTIME = { tag: "hires-runtime-3", sha256: "4a98ee5b0b15cc1b53d4b492b4c003dc04b5fe895fa45953346724d39e59290b" };
const RUNTIME_NAME = "peel-hires-runtime-x86_64";
// The SHA-256 of the archive a runtime folder was unpacked from.
const runtimeMark = () => join(atlDirs().runtime, ".peel-runtime");
// A runtime from PEEL_ATL_RUNTIME, as a developer builds it, is always the one to use.
// PEEL_ATL_RUNTIME_URL and PEEL_ATL_RUNTIME_SHA256 name another archive, for tests and trials.
const runtimeSha = () => process.env.PEEL_ATL_RUNTIME_SHA256 || RUNTIME.sha256;
// A marked folder that lost its program counts as outdated, so setup installs it again.
const runtimeCurrent = () => !!process.env.PEEL_ATL_RUNTIME || runtimeInstalled() && (() => { try { return readFileSync(runtimeMark(), "utf8").trim() === runtimeSha(); } catch { return false; } })();

// The files of a tar archive (ustar, with GNU or pax long names), without its top folder, written
// into dest. Only folders and plain files: the runtime has no links.
async function untar(tar: Uint8Array, dest: string) {
  const data = Buffer.from(tar.buffer, tar.byteOffset, tar.byteLength);
  const text = (at: number, length: number) => data.toString("utf8", at, at + length).replace(/\0.*$/s, "");
  let longName: string | undefined;
  for (let at = 0; at + 512 <= data.length;) {
    if (data.subarray(at, at + 512).every(byte => byte === 0)) break;
    const size = parseInt(text(at + 124, 12).trim() || "0", 8), mode = parseInt(text(at + 100, 8).trim() || "644", 8), type = text(at + 156, 1) || "0";
    if (!Number.isInteger(size) || size < 0 || at + 512 + size > data.length) throw new Error("The hi-res runtime archive is damaged.");
    const prefix = text(at + 345, 155), body = data.subarray(at + 512, at + 512 + size);
    let name = longName ?? (prefix ? `${prefix}/${text(at, 100)}` : text(at, 100));
    longName = undefined;
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = body.toString("utf8").replace(/\0.*$/s, ""); continue; }
    if (type === "x") { longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1]; continue; }
    if (type === "g") continue;
    name = name.split("/").slice(1).join("/").replace(/\/$/, "");
    if (!name) continue;
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`The hi-res runtime holds an unsafe path: ${name}`);
    const path = join(dest, name);
    if (type === "5") await mkdir(path, { recursive: true });
    else if (type === "0") { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, body, { mode: mode & 0o755 }); }
    else throw new Error(`The hi-res runtime holds an entry of type ${type}: ${name}`);
  }
}

// Downloads the pinned runtime when the installed one is missing or another, checks its SHA-256
// and swaps it in. A host starting the player calls it too, so a Peel update brings its runtime.
export async function installRuntime(say: Say = console.log, fromHost = false) {
  requireSupported();
  if (runtimeCurrent()) return false;
  // The host replaces it only while its own player is stopped; anyone else waits for Peel to close.
  if (!fromHost) refuseWhilePlaying();
  if (!runtimeSha()) throw new Error("This Peel has no hi-res runtime to download yet. Build one with atl/tools/build-runtime.sh and set PEEL_ATL_RUNTIME.");
  const dirs = atlDirs(), url = process.env.PEEL_ATL_RUNTIME_URL || `https://github.com/${process.env.PEEL_REPOSITORY ?? "JR-4B3/Peel"}/releases/download/${RUNTIME.tag}/${RUNTIME_NAME}.tar.zst`;
  say("Downloading the hi-res runtime (about 40 MB)...");
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok || !response.body) throw new Error(`Downloading the hi-res runtime failed: HTTP ${response.status}`);
  // Read in chunks, so a slow download reports how far it got.
  const total = Number(response.headers.get("content-length")) || 0, chunks: Uint8Array[] = [], hasher = new Bun.CryptoHasher("sha256");
  let received = 0, shown = 0;
  for await (const chunk of response.body) {
    chunks.push(chunk); hasher.update(chunk); received += chunk.length;
    if (say.progress) { say.progress(`Downloading the hi-res runtime: ${total ? `${Math.floor(received * 100 / total)}%` : megabytes(received)}`); continue; }
    const percent = total ? Math.floor(received * 10 / total) * 10 : 0;
    if (percent > shown && percent < 100) { shown = percent; say(`Downloading the hi-res runtime: ${percent}%`); }
  }
  const sum = hasher.digest("hex");
  if (sum !== runtimeSha()) throw new Error("The downloaded hi-res runtime does not match its pinned SHA-256.");
  say.progress?.("Unpacking the hi-res runtime...");
  // Each process unpacks into folders of its own, so two at once do not mix their files.
  const fresh = `${dirs.runtime}.${process.pid}.new`, old = `${dirs.runtime}.${process.pid}.old`;
  try {
    await rm(fresh, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true, mode: 0o700 });
    const archive = Buffer.concat(chunks); chunks.length = 0;
    await untar(Bun.zstdDecompressSync(archive), fresh);
    if (!existsSync(join(fresh, "bin", "android-translation-layer"))) throw new Error("The downloaded hi-res runtime is incomplete.");
    await writeFile(join(fresh, ".peel-runtime"), sum);
    if (existsSync(dirs.runtime)) await rename(dirs.runtime, old);
    try { await rename(fresh, dirs.runtime); } catch (error) { if (existsSync(old)) await rename(old, dirs.runtime); throw error; }
  } finally { await Promise.all([fresh, old].map(dir => rm(dir, { recursive: true, force: true }))); }
  say("Hi-res runtime installed.");
  return true;
}

async function apkeep(say: (text: string) => void) {
  const dirs = atlDirs(), bin = join(dirs.downloads, "apkeep");
  const valid = async (path: string) => existsSync(path) && new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex") === APKEEP_SHA256;
  if (!await valid(bin)) {
    say(`Downloading apkeep ${APKEEP_VERSION}, the EFF's tool that fetches Android apps...`);
    await mkdir(dirs.downloads, { recursive: true, mode: 0o700 });
    const response = await fetch(`https://github.com/EFForg/apkeep/releases/download/${APKEEP_VERSION}/apkeep-x86_64-unknown-linux-gnu`, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`Downloading apkeep failed: HTTP ${response.status}`);
    // Read in full first: Bun 1.3.14 spins forever in Bun.write(file, response) once an earlier
    // large download (the runtime) ran in the same process.
    await Bun.write(`${bin}.part`, await response.arrayBuffer());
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
  const damaged = () => new Error("The Apple Music download is damaged.");
  let eocd = zip.length - 22;
  // The end record's own comment length must reach the file's end, so a match inside the comment does not count.
  while (eocd >= 0 && !(zip.readUInt32LE(eocd) === 0x06054b50 && eocd + 22 + zip.readUInt16LE(eocd + 20) === zip.length)) eocd--;
  if (eocd < 0) throw new Error("The Apple Music download is not a ZIP file.");
  const entries: { name: string; method: number; size: number; length: number; local: number }[] = [];
  try {
    for (let at = zip.readUInt32LE(eocd + 16), n = zip.readUInt16LE(eocd + 10); n > 0; n--) {
      if (zip.readUInt32LE(at) !== 0x02014b50) throw damaged();
      const nameLength = zip.readUInt16LE(at + 28);
      entries.push({ method: zip.readUInt16LE(at + 10), size: zip.readUInt32LE(at + 20), length: zip.readUInt32LE(at + 24),
        local: zip.readUInt32LE(at + 42), name: zip.toString("utf8", at + 46, at + 46 + nameLength) });
      at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    }
  } catch (error) { throw error instanceof RangeError ? damaged() : error; }
  const names: string[] = [];
  for (const { name, method, size, length, local } of entries) {
    if (!take(name) || name.includes("/") || name.startsWith(".")) continue;
    // An APK is far below 512 MB; a larger size claimed before the signature check is damage.
    if (names.includes(name) || length > 512 << 20) throw damaged();
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw damaged();
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28), data = zip.subarray(start, start + size);
    if (data.length !== size) throw damaged();
    if (method !== 0 && method !== 8) throw new Error(`${name} uses an unsupported compression.`);
    // The recorded size bounds the inflated data, so a damaged entry cannot fill the memory.
    let content = data;
    if (method === 8) try { content = inflateRawSync(data, { maxOutputLength: Math.max(length, 1) }); } catch { throw damaged(); }
    if (content.length !== length) throw damaged();
    await writeFile(join(dest, name), content, { mode: 0o600 });
    names.push(name);
  }
  return names;
}

// APKPure lists Apple's betas too, last (5.1.0-beta after 5.0.1 in November 2026), and the nightly
// update would move every machine onto them.
const prerelease = (version: string) => /alpha|beta|preview|(^|[^a-z])rc($|[^a-z])/i.test(version);

// Orders Apple Music versions by their numbers. A prerelease comes before its release.
export function compareVersions(a: string, b: string) {
  const numbers = (version: string) => (version.match(/^\d+(\.\d+)*/)?.[0] ?? "0").split(".").map(Number);
  const x = numbers(a), y = numbers(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return Number(prerelease(b)) - Number(prerelease(a));
}

// The newest stable version in apkeep's listing. Its last line starts with "|" and lists the
// versions, separated by commas.
export function newestStable(listing: string) {
  const line = listing.trim().split("\n").pop()?.trim() ?? "";
  if (!line.startsWith("|")) return undefined;
  const versions = line.slice(1).split(",").map(part => part.trim()).filter(version => /^\d/.test(version));
  return versions.filter(version => !prerelease(version)).sort(compareVersions).pop();
}

// Downloads the newest stable Apple Music, checks Apple's signature on every APK and swaps it in.
// Peel's host starts the new version the next time it starts the player.
export async function updateApple(say: Say = console.log, force = false) {
  requireSupported();
  const dirs = atlDirs(), bin = await apkeep(say);
  say.progress?.("Looking up the newest Apple Music...");
  // apkeep has no timeouts of its own, and a stalled download would hang the update.
  const list = Bun.spawnSync([bin, "-l", "-a", APPLE, "-d", "apk-pure", "-o", "arch=x86_64"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const want = list.exitCode === 0 ? newestStable(list.stdout.toString()) : undefined;
  if (!want || !/^\d[0-9A-Za-z._+-]{0,63}$/.test(want)) throw new Error("Could not read the newest Apple Music version.");
  const installed = apks()?.version;
  if (installed === want && !force) { say(`Apple Music ${want} is current.`); return false; }
  // A machine that already got a beta keeps it until a newer stable release: an older Apple Music
  // may not read the data a newer one wrote. --force installs the stable one anyway.
  if (installed && !force && compareVersions(installed, want) > 0) { say(`Apple Music ${installed} is newer than the newest stable release, ${want}. Keeping it.`); return false; }
  say.clear?.();
  refuseWhilePlaying();
  if (!say.progress) say(`Downloading Apple Music ${want}...`);
  // Beside the APKs, so the new ones move in with a rename: the cache can be on another filesystem.
  const parent = join(dirs.apk, "..");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(parent, "download-"));
  try {
    const got = Bun.spawn([bin, "-a", `${APPLE}@${want}`, "-d", "apk-pure", "-o", "acknowledge_dangers=true,arch=x86_64", work], { stdout: "ignore", stderr: "pipe", timeout: 1_800_000 });
    const stderr = new Response(got.stderr).text();
    while (got.exitCode === null && got.signalCode === null) {
      say.progress?.(`Downloading Apple Music: ${megabytes(folderBytes(work))}`);
      await Promise.race([got.exited, sleep(500)]);
    }
    const xapk = (await readdir(work)).find(name => name.endsWith(".xapk"));
    if (got.exitCode !== 0 || !xapk) throw new Error(`The Apple Music download failed: ${got.signalCode ? "it took longer than 30 minutes" : (await stderr).trim().split("\n").pop() ?? ""}`);
    say.progress?.(`Checking that Apple Music ${want} is signed by Apple...`);
    const unpacked = join(work, "apks");
    await mkdir(unpacked);
    const names = await unzip(join(work, xapk), unpacked, name => name === `${APPLE}.apk` || /^config\.(x86_64|[a-z]*dpi)\.apk$/.test(name));
    if (!names.includes(`${APPLE}.apk`) || !names.includes("config.x86_64.apk")) throw new Error("The Apple Music download lacks its base or x86_64 APK.");
    // The base first: ATL takes the first APK as the app.
    const files = [`${APPLE}.apk`, ...names.filter(name => name !== `${APPLE}.apk`).sort()];
    for (const name of files) verifyApk(join(unpacked, name), APPLE_CERT);
    await writeFile(join(unpacked, "apks.json"), JSON.stringify({ version: want, files } satisfies Apks));
    await atlStop();
    const old = `${dirs.apk}.old`, previous = apks()?.version;
    await rm(old, { recursive: true, force: true });
    if (existsSync(dirs.apk)) await rename(dirs.apk, old);
    await rename(unpacked, dirs.apk);
    // ART compiles a new APK on its first start, which takes about 10 seconds. Starting it once
    // here keeps that wait out of the first song, and shows the new version plays under ATL. If it
    // does not, the old one comes back.
    if (signedIn() && runtimeInstalled()) {
      say(`Preparing Apple Music ${want}...`);
      try { await playerReady(await atlController()); } catch (error) {
        await atlStop();
        if (!existsSync(old)) throw error;
        await rm(dirs.apk, { recursive: true, force: true });
        await rename(old, dirs.apk);
        throw new Error(`Apple Music ${want} did not start (${(error as Error).message}). Kept Apple Music ${previous}.`);
      } finally { await atlStop(); }
    }
    await rm(old, { recursive: true, force: true });
    say(`Apple Music ${want} installed, signed by Apple.`);
    return true;
  } finally { await rm(work, { recursive: true, force: true }); }
}

// Waits until Apple Music's player is ready: the controller answers ping as soon as ATL runs, and
// state only once the app's media session published its first state.
async function playerReady(access: Access) {
  for (const until = Date.now() + 60000; ; await sleep(250)) {
    const state = await ask(access, "state", 2000).catch(() => undefined);
    // Android's playback states, where 7 is STATE_ERROR.
    if (state && !state.error && typeof state.state === "number" && state.state !== 7) return;
    if (Date.now() > until) throw new Error(`its player did not become ready within a minute${state?.error ? ` (${state.error})` : ""}`);
  }
}

// The dialogs ATL shows and closes, read from its log as it grows. ATL logs "showing the Dialog
// <name>" and "dismissing the Dialog <name>" (or "hiding"), one line each.
export function dialogWatch() {
  const open = new Set<string>();
  let rest = "", shown = 0;
  return {
    open, get shown() { return shown; },
    feed(text: string) {
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const match = line.match(/(showing|dismissing|hiding) the Dialog (\S+)/);
        if (match?.[1] === "showing") { open.add(match[2]!); shown++; } else if (match) open.delete(match[2]!);
      }
    },
  };
}

// Opens Apple Music's own sign-in window on the listener's display, and closes it once the
// subscription shows as active. Peel never sees the password: it goes from Apple's form to Apple.
// ATL keeps Apple Music's main screen hidden, so only the sign-in shows.
export async function signIn(say: Say = console.log) {
  const dirs = atlDirs(), files = apks();
  if (!files || !runtimeInstalled()) throw new Error("Set up hi-res first: peel --hires setup");
  if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) throw new Error("Signing in needs a desktop session: run this in a terminal on the desktop.");
  refuseWhilePlaying();
  await atlStop();
  await Promise.all([dirs.state, dirs.cache, dirs.app].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
  await applySettings(true);
  // Signed in already, the listener signs in again or switches accounts, and closes the window.
  const again = signedIn();
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: homedir(), ANDROID_APP_DATA_DIR: dirs.app, XDG_CACHE_HOME: dirs.cache, GSK_RENDERER: "cairo", GTK_A11Y: "none",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent", ATL_HIDE_MAIN_WINDOW: "1" };
  for (const name of ["XDG_RUNTIME_DIR", "WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY", "LANG"]) if (process.env[name]) env[name] = process.env[name]!;
  const logFile = log("signin.log");
  rmSync(logFile, { force: true });
  const out = openSync(logFile, "w", 0o600);
  // The dialogs take most of the window's width, and the window's size sets theirs.
  const app = spawn(join(dirs.runtime, "bin", "android-translation-layer"), ["-w", "600", "-h", "760", "-X", "-Xmx512m", ...files.files.map(name => join(dirs.apk, name))],
    { cwd: dirs.apk, env, stdio: ["ignore", out, out] });
  closeSync(out);
  const exited = new Promise(resolve => app.once("exit", resolve));
  const stop = () => { say.clear?.(); signal(app, "SIGKILL"); process.exit(130); };
  process.once("SIGINT", stop).once("SIGTERM", stop).once("SIGHUP", stop);
  try {
    const dialogs = dialogWatch();
    let read = 0;
    const readLog = () => {
      try {
        const size = statSync(logFile).size;
        if (size <= read) return;
        const fd = openSync(logFile, "r"), chunk = Buffer.alloc(size - read);
        let got = 0;
        try { got = readSync(fd, chunk, 0, chunk.length, read); } finally { closeSync(fd); }
        read += got;
        dialogs.feed(chunk.subarray(0, got).toString("utf8"));
      } catch {}
    };
    if (!say.progress) say("Opening Apple Music's sign-in window...");
    // closedSince: when the last dialog closed. Between the sign-in and the code dialog, Apple
    // Music waits for Apple's servers, so only dialogs gone for 15 seconds mean the listener closed
    // the window. Signed in already, Peel cannot tell a new sign-in from the old one, so it reports
    // what Apple Music shows once the window is closed.
    const done = () => say(again ? "The sign-in window is closed. Apple Music shows an active subscription." : "Signed in to Apple Music.");
    let ticks = 0, closedSince = 0;
    for (const started = Date.now(); ; await sleep(400)) {
      readLog();
      if (!again && signedIn()) {
        // Apple Music saves the rest of the sign-in within a few seconds. It also opens its sign-in
        // again, since the start screen still sees the interrupted sign-in: that ends the wait early.
        for (const shown = dialogs.shown, until = Date.now() + 3000; Date.now() < until && dialogs.shown === shown; await sleep(100)) readLog();
        done(); return;
      }
      if (!alive(app)) {
        if (again && signedIn()) { done(); return; }
        // Cancel in Apple's window closes its dialogs and then the app.
        readLog();
        if (dialogs.shown && !dialogs.open.size) throw new Error("The sign-in was cancelled. Run peel --hires signin to try again.");
        throw new Error("Apple Music closed before the sign-in finished. Run peel --hires signin to try again.");
      }
      if (Date.now() - started > 30 * 60000) throw new Error("Not signed in after 30 minutes. Run peel --hires signin to try again.");
      if (!dialogs.shown) {
        if (Date.now() - started > 120_000) throw new Error(`Apple Music's sign-in window did not open within 2 minutes. Its log is ${logFile}.`);
        say.progress?.(`Opening Apple Music's sign-in window${".".repeat(ticks++ % 3 + 1)}`);
        continue;
      }
      if (ticks >= 0) {
        ticks = -1;
        say("Apple Music's sign-in window is open. Sign in there with your Apple Account.");
        say("Your password goes from Apple's window to Apple only. Peel does not see or store it.");
        say(again ? "Close the window when you are done." : "If Apple asks for a code, it sends one to your Apple devices or by text message. The window closes once you are signed in.");
      }
      if (dialogs.open.size) { closedSince = 0; say.clear?.(); continue; }
      closedSince ||= Date.now();
      if (Date.now() - closedSince < 15_000) { say.progress?.("Waiting for Apple Music..."); continue; }
      if (again && signedIn()) { done(); return; }
      throw new Error("The sign-in window was closed before you signed in. Run peel --hires signin to try again.");
    }
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop).off("SIGHUP", stop);
    signal(app, "SIGKILL");
    // An unreferenced timer, so the command ends as soon as the app has.
    await Promise.race([exited, sleep(5000, undefined, { ref: false })]);
    // With the app gone, its start screen goes back to normal for the player.
    await applySettings();
  }
}

// PipeWire runs a device at 48 kHz unless its allowed rates list more, and then resamples every
// song to that. These are the rates Apple Music's songs come in.
export const SONG_RATES = [44100, 48000, 88200, 96000, 176400, 192000];
// Bun.spawnSync throws for a command that is not installed.
const pwMetadata = () => Bun.which("pw-metadata", { PATH: process.env.PATH ?? "" });
// The rates PipeWire may switch a device to, or undefined without PipeWire.
export function allowedRates(): number[] | undefined {
  const bin = pwMetadata();
  if (!bin) return undefined;
  const read = Bun.spawnSync([bin, "-n", "settings", "0", "clock.allowed-rates"], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
  if (read.exitCode !== 0) return undefined;
  return read.stdout.toString().match(/key:'clock\.allowed-rates' value:'([^']*)'/)?.[1]?.match(/\d+/g)?.map(Number) ?? [];
}
// The configuration file that allows them: PipeWire reads it at its next start, and pw-metadata
// sets the same rates until then.
export function rateConfig(rates: number[]) {
  return `# Written by peel --hires setup. Lets PipeWire run a device at each song's rate instead of resampling it.\ncontext.properties = {\n    default.clock.allowed-rates = [ ${rates.join(" ")} ]\n}\n`;
}
async function allowSongRates(say: (text: string) => void) {
  const current = allowedRates();
  if (current && SONG_RATES.every(rate => current.includes(rate))) return;
  const rates = [...new Set([...current ?? [], ...SONG_RATES])].sort((a, b) => a - b);
  const folder = join(xdg("XDG_CONFIG_HOME", ".config"), "pipewire", "pipewire.conf.d"), file = join(folder, "50-peel-hires.conf");
  await mkdir(folder, { recursive: true });
  await writeFile(file, rateConfig(rates));
  if (current) Bun.spawnSync([pwMetadata()!, "-n", "settings", "0", "clock.allowed-rates", `[ ${rates.join(" ")} ]`], { stdout: "ignore", stderr: "ignore", timeout: 5000 });
  const now = allowedRates();
  if (now && SONG_RATES.every(rate => now.includes(rate))) say(`PipeWire now plays each song at its own rate, from 44.1 to 192 kHz. The setting is in ${file}.`);
  else say(`${file} lets PipeWire play each song at its own rate, from 44.1 to 192 kHz, once it restarts (systemctl --user restart pipewire). Until then songs are resampled.`);
}

export async function atlSetup(say: Say = console.log) {
  requireSupported();
  if (!signedIn()) {
    say("Hi-res plays Apple Music's Android app inside Peel.");
    say("Setup downloads Peel's hi-res runtime from GitHub and Apple Music from APKPure, checks that Apple signed the app, and opens Apple's own sign-in window.");
  }
  await installRuntime(say);
  await updateApple(say);
  if (!signedIn()) {
    await signIn(say);
    // A first start compiles the app, which takes about 10 seconds, and shows it plays under ATL.
    say("Preparing Apple Music for its first song...");
    try { await playerReady(await atlController()); } catch (error) {
      throw new Error(`You are signed in, but Apple Music's player did not start: ${(error as Error).message}. Its logs are in ${atlDirs().state}.`);
    } finally { await atlStop(); }
  }
  // A player that runs keeps its own copy; it writes the settings itself at its next start.
  if (!playerElsewhere()) await applySettings();
  await allowSongRates(say);
  say("Hi-res is set up. Peel now plays Apple Music in lossless and Hi-Res Lossless. An open Peel offers the switch under Audio quality in Settings.");
}

export function atlStatus() {
  const dirs = atlDirs();
  return {
    runtime: runtimeInstalled() ? `${dirs.runtime}${runtimeCurrent() ? "" : " (outdated)"}` : "missing", apple: apks()?.version ?? "missing", signedIn: signedIn(),
    running: running && alive(running.atl) ? running.atl.pid : playerPids()[0], logs: dirs.state,
    // Rates missing here reach the device resampled. peel --hires setup adds them.
    pipewireRates: allowedRates()?.join(" ") ?? "PipeWire not found",
  };
}
