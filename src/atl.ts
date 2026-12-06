// The hi-res player: Apple Music's Android app under Android Translation Layer (ATL, see atl/).
// ATL runs the app's playback service as an ordinary Linux process, with no window, and writes the
// app's decoded audio to PipeWire through ALSA at each song's own rate. Peel's host (src/hires.ts)
// drives it through PeelControl, a line protocol ATL serves on 127.0.0.1.
//
// Files: the runtime (ATL, its Java runtime and every library, built by atl/tools/bundle.py) in
// the cache, the verified Apple Music APKs and the app's data in Peel's data folder, logs in the
// state folder. GTK needs a Wayland display even without windows, so a headless Weston from the
// runtime runs beside ATL.
import { FFIType, dlopen } from "bun:ffi";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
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
    // The app lock and the player's process IDs sit beside the app data they guard, so two Peels
    // with different state folders still meet at one lock.
    data, apk: join(data, "apk"), app: join(data, "app"),
    // ATL's own caches (compiled app, fonts) stay out of the listener's ~/.cache: ATL's newer
    // fontconfig once wrote cache files there that older applications could not read.
    cache: join(cache, "atl-cache"), downloads: join(cache, "downloads"),
    state: join(xdg("XDG_STATE_HOME", ".local/state"), "peel-hires"),
  };
}

interface Apks { version: string; files: string[] }
function apks(dir = atlDirs().apk): Apks | undefined {
  try {
    const list = JSON.parse(readFileSync(join(dir, "apks.json"), "utf8"));
    // A damaged list counts as none: the files must be names in the folder.
    const valid = typeof list?.version === "string" && Array.isArray(list.files) && list.files.length > 0
      && list.files.every((name: unknown) => typeof name === "string" && /\.apk$/.test(name) && !/[\\/]/.test(name));
    return valid ? list : undefined;
  } catch { return undefined; }
}
// A folder of APKs whose list names files that are all there, as a backup must be to come back.
function completeApks(dir: string) {
  const list = apks(dir);
  return !!list && list.files.every(name => { try { const file = statSync(join(dir, name)); return file.isFile() && file.size > 0; } catch { return false; } });
}
const prefsFile = (name: string) => join(atlDirs().app, `${APPLE}.apk_`, "shared_prefs", name);
// Android moves a preferences file to .bak before it writes a new one and deletes the .bak once
// the new file is complete. A .bak left behind means a write stopped part way, and ATL loads the
// .bak in place of the file, so Peel reads it first too.
function prefsText(path: string) {
  for (const file of [`${path}.bak`, path]) { try { return readFileSync(file, "utf8"); } catch {} }
  return undefined;
}

export const runtimeInstalled = () => ["android-translation-layer", "weston"].every(name => existsSync(join(atlDirs().runtime, "bin", name)));
// The APKs an update moved aside count too: the next start puts them back (recoverApks).
export const appleInstalled = () => completeApks(atlDirs().apk) || completeApks(`${atlDirs().apk}.old`);
// Apple Music records an active subscription once the listener signed in.
export function signedIn() {
  return /<int name="subscription_status" value="1"\s*\/>/.test(prefsText(prefsFile(`${APPLE}.playback_preferences.xml`)) ?? "");
}
// The runtime and Apple Music's native libraries are built for x86_64.
export const atlSupported = () => process.platform === "linux" && process.arch === "x64";
function requireSupported() {
  if (!atlSupported()) throw new Error("Hi-res playback runs on Linux on x86_64 computers.");
}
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

// ---- The running player ------------------------------------------------------------------------

export interface Access { host: string; port: number; key: string }
interface Running { weston: ChildProcess; atl: ChildProcess; access: Access; display: string }
let running: Running | undefined;
let starting: Promise<Access> | undefined;

// A command that could not start (a runtime missing a file) never exits, so it counts as ended.
const failedToStart = new WeakSet<ChildProcess>();
const alive = (child?: ChildProcess) => !!child && child.exitCode === null && child.signalCode === null && !failedToStart.has(child);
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

// The processes of the running player and the Peel that started it, so a host that ended without
// stopping them (killed, or crashed) does not leave a second Apple Music playing beside the next one.
const pidFile = () => join(atlDirs().data, "player.json");
type Owner = { pid: number; start?: string };
// With owner, only the processes of that Peel's player: a player another Peel started since does
// not count as left over. Each process counts while its start time matches, so a process ID used
// again by another program does not.
function playerPids(owner?: Owner): number[] {
  try {
    const record: { owner?: Owner; processes: { pid: number; start?: string }[] } = JSON.parse(readFileSync(pidFile(), "utf8"));
    if (owner && (record.owner?.pid !== owner.pid || record.owner?.start !== owner.start)) return [];
    return (Array.isArray(record.processes) ? record.processes : [])
      .filter(each => Number.isInteger(each?.pid) && each.pid > 0 && !!each.start && processStart(each.pid) === each.start).map(each => each.pid);
  } catch { return []; }
}
function killLeftovers(owner?: Owner) {
  for (const pid of playerPids(owner)) signal(pid, "SIGKILL");
  // A Peel that crashed between starting ATL and writing player.json leaves an ATL that holds the
  // lock with no record: the processes with app.lock open whose command is ATL. Only while the lock
  // note still names that Peel: a new holder writes its note before it starts its own ATL.
  const crashed = () => { const note = holder(); return !!owner && note?.pid === owner.pid && note.start === owner.start; };
  if (crashed()) for (const pid of lockUsers()) {
    // Checked again before each one, as another Peel may have taken over in between.
    try { if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("android-translation-layer") && crashed()) signal(pid, "SIGKILL"); } catch {}
  }
}
function lockUsers(): number[] {
  let lock: string;
  try { lock = realpathSync(lockFile()); } catch { return []; }
  return readdirSync("/proc").filter(name => /^\d+$/.test(name) && Number(name) !== process.pid).map(Number).filter(pid => {
    try { return readdirSync(`/proc/${pid}/fd`).some(fd => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === lock; } catch { return false; } }); } catch { return false; }
  });
}
// Whether this process's player runs and answers, as opposed to starting or stopped.
export const atlRunning = () => !!running && alive(running.atl) && alive(running.weston);
// A player that another process, the host of an open Peel, started.
export const playerElsewhere = () => !running && playerPids().length > 0;

// One process at a time uses Apple Music's app data, APKs and runtime: a host's player, the
// sign-in window, or an update. The kernel holds the lock (flock on app.lock) while any process
// has the locked file open. Every ATL gets it as file descriptor 3, so the lock lasts until the
// last ATL that uses the data ended, also when the Peel that started it crashed. The lock nests
// within a process. app.lock.json names the holder for the messages.
type LockKind = "player" | "signin" | "update";
const lockFile = () => join(atlDirs().data, "app.lock"), holderFile = () => `${lockFile()}.json`;
const busy: Record<LockKind, string> = {
  player: "Hi-res plays in an open Peel. Close Peel, then run this again.",
  signin: "Apple Music's sign-in window is open. Finish signing in or close it, then try again.",
  update: "Peel is updating Apple Music for hi-res. Try again once that finished.",
};
let flock: ((fd: number, operation: number) => number) | undefined;
// LOCK_EX | LOCK_NB: take the lock if it is free, without waiting. ATL runs only on Linux, so
// elsewhere there is nothing to lock.
function tryLock(fd: number) {
  if (process.platform !== "linux") return true;
  flock ??= dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock as (fd: number, operation: number) => number;
  return flock(fd, 6) === 0;
}
const processStart = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19]; } catch { return undefined; } };
function holder(): { pid: number; start?: string; kind: LockKind } | undefined {
  try { return JSON.parse(readFileSync(holderFile(), "utf8")); } catch { return undefined; }
}
let lockFd: number | undefined, lockDepth = 0;
// Takes the lock on fd, or answers who holds it. A lock whose Peel ended while its player plays
// on belongs to a host, or an APK update checking new APKs, that crashed: Peel stops that player
// (player.json names it) and takes the lock. A sign-in window stays until the listener closes it.
async function takeLock(fd: number): Promise<LockKind | undefined> {
  for (const until = Date.now() + 5000; !tryLock(fd); await sleep(100)) {
    const held = holder();
    if (held && held.kind !== "signin" && processStart(held.pid) !== held.start && Date.now() < until) { killLeftovers(held); continue; }
    return held?.kind ?? "player";
  }
  return undefined;
}
async function lockApp(kind: LockKind) {
  if (lockDepth > 0) { lockDepth++; return; }
  mkdirSync(atlDirs().data, { recursive: true, mode: 0o700 });
  const fd = openSync(lockFile(), "a", 0o600);
  const held = await takeLock(fd);
  if (held) { closeSync(fd); throw new Error(busy[held] ?? busy.player); }
  // The lock counts as this process's only once the note is written, so a full disk gives it back.
  try { writeFileSync(holderFile(), JSON.stringify({ pid: process.pid, start: processStart(process.pid), kind }), { mode: 0o600 }); }
  catch (error) { closeSync(fd); throw error; }
  lockFd = fd; lockDepth = 1;
}
function unlockApp() {
  if (lockDepth === 0 || --lockDepth > 0) return;
  // The lock is free once no ATL has the file open either.
  if (lockFd !== undefined) closeSync(lockFd);
  lockFd = undefined;
}
// Refuses while another process uses the app data, after the same check for a crashed host that
// lockApp makes. A player from a Peel without the lock counts too.
async function refuseWhilePlaying() {
  if (lockDepth > 0) return;
  mkdirSync(atlDirs().data, { recursive: true, mode: 0o700 });
  const fd = openSync(lockFile(), "a", 0o600);
  let held: LockKind | undefined;
  try { held = await takeLock(fd); } finally { closeSync(fd); }
  if (!held && playerElsewhere()) held = "player";
  if (held) throw new Error(busy[held] ?? busy.player);
}
// The APK update in this process, which recoverApks leaves alone while it checks the new APKs.
let updatingApks = false;
// An update moves the working APKs to apk.old and keeps them there until the new ones played,
// then renames them out of the way before it deletes them. apk.old left behind means the update
// stopped before the new APKs played, so the old ones come back if they are all there. It runs
// under the lock, so no update of another process is in between.
function recoverApks() {
  const dirs = atlDirs(), old = `${dirs.apk}.old`, parent = join(dirs.apk, "..");
  if (updatingApks) return;
  for (const name of existsSync(parent) ? readdirSync(parent) : []) if (name.startsWith("apk.done.")) rmSync(join(parent, name), { recursive: true, force: true });
  if (!existsSync(old)) return;
  if (!completeApks(old)) { rmSync(old, { recursive: true, force: true }); return; }
  rmSync(dirs.apk, { recursive: true, force: true });
  renameSync(old, dirs.apk);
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
  // ATL gets the app lock's file, so the lock lasts as long as ATL runs.
  const proc = spawn(command, args, { ...options, stdio: ["ignore", out, out, ...(kind === "atl" && lockFd !== undefined ? [lockFd] : [])] });
  closeSync(out);
  children.set(proc, kind);
  proc.once("exit", () => children.delete(proc));
  // Without a listener, a command that cannot start would end the whole process.
  proc.once("error", error => {
    failedToStart.add(proc); children.delete(proc);
    try { appendFileSync(log(logName), `\nCould not start ${command}: ${error.message}\n`); } catch {}
  });
  return proc;
}

// Whether this process's player holds the app lock.
let playerLocked = false;
async function start(say: (text: string) => void): Promise<Access> {
  await atlStop();
  if (!runtimeInstalled()) throw new Error("The hi-res runtime is not installed. Run: peel --hires setup");
  await lockApp("player");
  playerLocked = true;
  try { return await launch(say); } catch (error) {
    if (!running) await atlStop();
    throw error;
  }
}

async function launch(say: (text: string) => void): Promise<Access> {
  const stop = stops;
  const interrupted = () => { if (stops !== stop) throw new Error("The hi-res player was stopped while it started."); };
  killLeftovers();
  recoverApks();
  stopWithSignals();
  const dirs = atlDirs(), files = apks();
  if (!runtimeInstalled()) throw new Error("The hi-res runtime is not installed. Run: peel --hires setup");
  // A Peel update can bring a new runtime.
  if (RUNTIME.sha256 && !runtimeCurrent()) await installRuntime(say, true);
  interrupted();
  if (!files || !completeApks(dirs.apk)) throw new Error("Apple Music is not installed for hi-res. Run: peel --hires setup");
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
  // Before the player counts as running: a failed write stops it again (start calls atlStop).
  writeFileSync(pidFile(), JSON.stringify({ owner: { pid: process.pid, start: processStart(process.pid) },
    processes: [atl, weston].map(proc => ({ pid: proc.pid, start: proc.pid ? processStart(proc.pid) : undefined })) }), { mode: 0o600 });
  running = current;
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
  if (all.length) {
    for (const [proc, kind] of all) signal(proc, kind === "atl" ? "SIGKILL" : "SIGTERM");
    await Promise.race([Promise.all(all.map(([proc]) => ended(proc))), sleep(5000)]);
    for (const [proc] of all) if (alive(proc)) signal(proc, "SIGKILL");
  }
  // After the player ended: until then it still uses the app data.
  if (playerLocked) { playerLocked = false; unlockApp(); }
}
const ended = (proc: ChildProcess) => alive(proc) ? new Promise(resolve => proc.once("exit", resolve)) : Promise.resolve();

// ---- Setup: runtime, Apple Music, sign-in ------------------------------------------------------

// The runtime, built from atl/ by .github/workflows/hires-runtime.yml and published as a release
// asset. Peel trusts only the archive with this SHA-256, so a new runtime comes with a new Peel.
const RUNTIME = { tag: "hires-runtime-2", sha256: "02a005657f93f2791bc8bf205d47f627efa219342e4383a60a0c5012945c6990" };
const RUNTIME_NAME = "peel-hires-runtime-x86_64";
// The SHA-256 of the archive a runtime folder was unpacked from.
const runtimeMark = () => join(atlDirs().runtime, ".peel-runtime");
// A runtime from PEEL_ATL_RUNTIME, as a developer builds it, is always the one to use.
// PEEL_ATL_RUNTIME_URL and PEEL_ATL_RUNTIME_SHA256 name another archive, for tests and trials.
const runtimeSha = () => process.env.PEEL_ATL_RUNTIME_SHA256 || RUNTIME.sha256;
// A marked folder that lost its files counts as outdated, so setup installs it again.
const runtimeCurrent = () => !!process.env.PEEL_ATL_RUNTIME || (runtimeInstalled() && (() => { try { return readFileSync(runtimeMark(), "utf8").trim() === runtimeSha(); } catch { return false; } })());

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
export async function installRuntime(say: (text: string) => void = console.log, fromHost = false) {
  requireSupported();
  if (runtimeCurrent()) return false;
  // The host replaces it only while its own player is stopped; anyone else waits for Peel to close.
  if (!fromHost) await refuseWhilePlaying();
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
    const percent = total ? Math.floor(received * 10 / total) * 10 : 0;
    if (percent > shown && percent < 100) { shown = percent; say(`Downloading the hi-res runtime: ${percent}%`); }
  }
  const sum = hasher.digest("hex");
  if (sum !== runtimeSha()) throw new Error("The downloaded hi-res runtime does not match its pinned SHA-256.");
  // Each process unpacks into folders of its own, so two at once do not mix their files.
  const fresh = `${dirs.runtime}.${process.pid}.new`, old = `${dirs.runtime}.${process.pid}.old`;
  try {
    await rm(fresh, { recursive: true, force: true });
    await mkdir(fresh, { recursive: true, mode: 0o700 });
    const archive = Buffer.concat(chunks); chunks.length = 0;
    await untar(Bun.zstdDecompressSync(archive), fresh);
    if (!["android-translation-layer", "weston"].every(name => existsSync(join(fresh, "bin", name)))) throw new Error("The downloaded hi-res runtime is incomplete.");
    await writeFile(join(fresh, ".peel-runtime"), sum);
    // A host starting its player holds the lock already. Anyone else takes it, so no player or
    // sign-in starts on a runtime that is being replaced.
    await lockApp("update");
    try {
      if (existsSync(dirs.runtime)) await rename(dirs.runtime, old);
      try { await rename(fresh, dirs.runtime); } catch (error) { if (existsSync(old)) await rename(old, dirs.runtime); throw error; }
    } finally { unlockApp(); }
  } finally { await Promise.all([fresh, old].map(dir => rm(dir, { recursive: true, force: true }))); }
  say("Hi-res runtime installed.");
  return true;
}

async function apkeep(say: (text: string) => void) {
  const dirs = atlDirs(), bin = join(dirs.downloads, "apkeep");
  const valid = async (path: string) => existsSync(path) && new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex") === APKEEP_SHA256;
  if (!await valid(bin)) {
    say(`Downloading apkeep ${APKEEP_VERSION}...`);
    await mkdir(dirs.downloads, { recursive: true, mode: 0o700 });
    const response = await fetch(`https://github.com/EFForg/apkeep/releases/download/${APKEEP_VERSION}/apkeep-x86_64-unknown-linux-gnu`, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`Downloading apkeep failed: HTTP ${response.status}`);
    // Each process downloads into a file of its own, so another one cannot overwrite it between
    // the check and the rename.
    const part = `${bin}.${process.pid}.part`;
    try {
      await Bun.write(part, response);
      if (!await valid(part)) throw new Error("apkeep does not match its pinned SHA-256.");
      await chmod(part, 0o700);
      await rename(part, bin);
    } finally { await rm(part, { force: true }); }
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

// Downloads the newest Apple Music, checks Apple's signature on every APK and swaps it in. Peel's
// host starts the new version the next time it starts the player.
export async function updateApple(say: (text: string) => void = console.log, force = false) {
  requireSupported();
  const dirs = atlDirs(), bin = await apkeep(say);
  // apkeep has no timeouts of its own, and a stalled download would hang the update.
  const list = Bun.spawnSync([bin, "-l", "-a", APPLE, "-d", "apk-pure", "-o", "arch=x86_64"], { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const want = list.stdout.toString().trim().split("\n").pop()?.split(",").map(part => part.replace(/^[ |]*/, "").trim()).filter(Boolean).pop();
  if (!want || !/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(want)) throw new Error("Could not read the newest Apple Music version.");
  // An update that stopped halfway is undone first, so the version compared is the one that plays.
  if (existsSync(`${dirs.apk}.old`)) { await lockApp("update"); try { recoverApks(); } finally { unlockApp(); } }
  if (apks()?.version === want && completeApks(dirs.apk) && !force) { say(`Apple Music ${want} is current.`); return false; }
  await refuseWhilePlaying();
  say(`Downloading Apple Music ${want}...`);
  await mkdir(dirs.downloads, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(join(dirs.downloads, "apple-"));
  try {
    const got = Bun.spawnSync([bin, "-a", `${APPLE}@${want}`, "-d", "apk-pure", "-o", "acknowledge_dangers=true,arch=x86_64", work], { stdout: "ignore", stderr: "pipe", timeout: 1_800_000 });
    const xapk = (await readdir(work)).find(name => name.endsWith(".xapk"));
    if (got.exitCode !== 0 || !xapk) throw new Error(`The Apple Music download failed: ${got.signalCode ? "it took longer than 30 minutes" : got.stderr.toString().trim().split("\n").pop() ?? ""}`);
    const unpacked = join(work, "apks");
    await mkdir(unpacked);
    const names = await unzip(join(work, xapk), unpacked, name => name === `${APPLE}.apk` || /^config\.(x86_64|[a-z]*dpi)\.apk$/.test(name));
    if (!names.includes(`${APPLE}.apk`) || !names.includes("config.x86_64.apk")) throw new Error("The Apple Music download lacks its base or x86_64 APK.");
    // The base first: ATL takes the first APK as the app.
    const files = [`${APPLE}.apk`, ...names.filter(name => name !== `${APPLE}.apk`).sort()];
    for (const name of files) verifyApk(join(unpacked, name), APPLE_CERT);
    await writeFile(join(unpacked, "apks.json"), JSON.stringify({ version: want, files } satisfies Apks));
    await atlStop();
    await lockApp("update");
    try {
      recoverApks();
      updatingApks = true;
      const previous = apks()?.version;
      // The new APKs are copied beside the old ones first, since the downloads folder can be on
      // another filesystem, where a rename fails.
      const staged = `${dirs.apk}.new`, old = `${dirs.apk}.old`;
      await mkdir(join(dirs.apk, ".."), { recursive: true, mode: 0o700 });
      await Promise.all([staged, old].map(dir => rm(dir, { recursive: true, force: true })));
      await cp(unpacked, staged, { recursive: true });
      if (existsSync(dirs.apk)) await rename(dirs.apk, old);
      await rename(staged, dirs.apk).catch(async error => { if (existsSync(old)) await rename(old, dirs.apk); throw error; });
      // ART compiles a new APK on its first start, which takes about 10 seconds. Starting it once
      // here keeps that wait out of the first song, and shows the new version runs. The old one
      // stays in apk.old until then, and comes back when the new one does not start.
      if (signedIn() && runtimeInstalled()) {
        say(`Preparing Apple Music ${want}...`);
        try { await playerReady(await atlController()); } catch (error) {
          await atlStop();
          if (existsSync(old)) {
            await rm(dirs.apk, { recursive: true, force: true });
            await rename(old, dirs.apk);
            throw new Error(`Apple Music ${want} did not start (${(error as Error).message}). Kept Apple Music ${previous}.`);
          }
          throw error;
        } finally { await atlStop(); }
      }
      // The rename commits the update: an interrupted delete then leaves no partial apk.old behind.
      if (existsSync(old)) {
        const done = `${dirs.apk}.done.${process.pid}`;
        await rename(old, done);
        await rm(done, { recursive: true, force: true });
      }
      say(`Apple Music ${want} installed.`);
    } finally { updatingApks = false; unlockApp(); }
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

// Opens Apple Music in a window on the listener's display to sign in, and closes it once the
// subscription shows as active.
export async function signIn(say: (text: string) => void = console.log) {
  if (!runtimeInstalled()) throw new Error("Set up hi-res first: peel --hires setup");
  if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) throw new Error("Signing in needs a desktop session: run this in a terminal on the desktop.");
  await refuseWhilePlaying();
  await atlStop();
  await lockApp("signin");
  try { return await openSignIn(say); } finally { unlockApp(); }
}

async function openSignIn(say: (text: string) => void) {
  // The APKs as they are now that no update can swap them.
  recoverApks();
  const dirs = atlDirs(), files = apks();
  if (!files || !completeApks(dirs.apk)) throw new Error("Set up hi-res first: peel --hires setup");
  await Promise.all([dirs.state, dirs.cache, dirs.app].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
  await applySettings();
  // Signed in already, the listener signs in again or switches accounts, and closes the window.
  const again = signedIn();
  say(again ? "Opening Apple Music. Sign in again there, then close its window." : "Opening Apple Music. Sign in there; the window closes once your subscription shows as active.");
  const env: Record<string, string> = { PATH: "/usr/bin:/bin", HOME: homedir(), ANDROID_APP_DATA_DIR: dirs.app, XDG_CACHE_HOME: dirs.cache, GSK_RENDERER: "cairo", GTK_A11Y: "none", DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" };
  for (const name of ["XDG_RUNTIME_DIR", "WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY", "LANG"]) if (process.env[name]) env[name] = process.env[name]!;
  const out = openSync(log("signin.log"), "w");
  const app = spawn(join(dirs.runtime, "bin", "android-translation-layer"), ["-w", "1100", "-h", "800", "-X", "-Xmx512m", ...files.files.map(name => join(dirs.apk, name))],
    { cwd: dirs.apk, env, stdio: ["ignore", out, out, ...(lockFd !== undefined ? [lockFd] : [])] });
  closeSync(out);
  // A runtime whose program cannot run: the wait below then reports that Apple Music closed.
  app.once("error", error => { failedToStart.add(app); try { appendFileSync(log("signin.log"), `\nCould not start Apple Music: ${error.message}\n`); } catch {} });
  const opened = Date.now();
  let closed = 0;
  app.once("exit", () => { closed = Date.now(); });
  const stop = () => { signal(app, "SIGKILL"); process.exit(130); };
  process.once("SIGINT", stop).once("SIGTERM", stop).once("SIGHUP", stop);
  try {
    for (const until = Date.now() + 15 * 60000; ; await sleep(2000)) {
      if (failedToStart.has(app)) throw new Error(`Apple Music's window could not open. See ${log("signin.log")}`);
      if (!again && signedIn()) { await sleep(3000); say("Signed in."); return; }
      if (!alive(app)) {
        // An Apple Music that failed within seconds never showed its window, whatever it signed in before.
        const failed = !!app.exitCode || !!app.signalCode;
        if (failed && (closed || Date.now()) - opened < 15000) throw new Error(`Apple Music's window could not open. See ${log("signin.log")}`);
        if (again && signedIn()) {
          say(failed ? `Apple Music closed with an error (see ${log("signin.log")}). It still has an active subscription, so hi-res keeps working. To switch accounts, run peel --hires signin again.` : "Signed in.");
          return;
        }
        throw new Error("Apple Music closed before the sign-in finished. Run peel --hires signin again.");
      }
      if (!again && Date.now() > until) throw new Error("Not signed in after 15 minutes.");
    }
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop).off("SIGHUP", stop);
    signal(app, "SIGKILL");
    await Promise.race([ended(app), sleep(5000)]);
  }
}

// PipeWire runs a device at 48 kHz unless its allowed rates list more, and then resamples every
// song to that. These are the rates Apple Music's songs come in.
export const SONG_RATES = [44100, 48000, 88200, 96000, 176400, 192000];
// Bun.spawnSync throws for a command that is not installed.
const pwMetadata = () => Bun.which("pw-metadata", { PATH: process.env.PATH ?? "" });
// The rates PipeWire may switch a device to, or undefined without PipeWire.
function setting(key: string) {
  const bin = pwMetadata();
  if (!bin) return undefined;
  const read = Bun.spawnSync([bin, "-n", "settings", "0", key], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
  if (read.exitCode !== 0) return undefined;
  return read.stdout.toString().match(new RegExp(`key:'${key.replace(/\./g, "\\.")}' value:'([^']*)'`))?.[1] ?? "";
}
export function allowedRates(): number[] | undefined {
  const value = setting("clock.allowed-rates");
  return value === undefined ? undefined : value.match(/\d+/g)?.map(Number) ?? [];
}
// A rate PipeWire was told to run every device at, which overrides the allowed rates.
export function forcedRate() {
  return Number(setting("clock.force-rate")) || 0;
}
// The configuration file that allows them: PipeWire reads it at its next start, and pw-metadata
// sets the same rates until then.
export function rateConfig(rates: number[]) {
  return `# Written by peel --hires setup. Lets PipeWire run a device at each song's rate instead of resampling it.\ncontext.properties = {\n    default.clock.allowed-rates = [ ${rates.join(" ")} ]\n}\n`;
}
async function allowSongRates(say: (text: string) => void) {
  const forced = forcedRate();
  if (forced) say(`PipeWire runs every device at ${forced} Hz (clock.force-rate), so songs at other rates are resampled. For bit-perfect playback, run: pw-metadata -n settings 0 clock.force-rate 0`);
  const current = allowedRates();
  if (current && SONG_RATES.every(rate => current.includes(rate))) return;
  const rates = [...new Set([...current ?? [], ...SONG_RATES])].sort((a, b) => a - b);
  const folder = join(xdg("XDG_CONFIG_HOME", ".config"), "pipewire", "pipewire.conf.d"), file = join(folder, "50-peel-hires.conf");
  await mkdir(folder, { recursive: true });
  await writeFile(file, rateConfig(rates));
  if (!current) {
    say(`Could not read PipeWire's allowed rates, since pw-metadata is missing. ${file} allows 44.1 to 192 kHz once PipeWire restarts (systemctl --user restart pipewire); until then songs may be resampled.`);
    return;
  }
  Bun.spawnSync([pwMetadata()!, "-n", "settings", "0", "clock.allowed-rates", `[ ${rates.join(" ")} ]`], { stdout: "ignore", stderr: "ignore", timeout: 5000 });
  const now = allowedRates();
  if (now && SONG_RATES.every(rate => now.includes(rate))) say(forced ? `PipeWire now allows the rates from 44.1 to 192 kHz, which it uses once clock.force-rate is 0. The setting is in ${file}.`
    : `PipeWire now plays each song at its own rate, from 44.1 to 192 kHz, instead of resampling it to ${current.length ? current.join(", ") : "48000"} Hz. The setting is in ${file}.`);
  else say(`PipeWire did not take the rates from 44.1 to 192 kHz yet, so songs are resampled to ${current.length ? current.join(", ") : "48000"} Hz. ${file} sets them once PipeWire restarts (systemctl --user restart pipewire).`);
}

// Peel's earlier hi-res ran Android in Waydroid, with user timers that call ~/.local/bin/peel-hires
// from the installed release. Releases no longer have it, so the timers would fail every few
// minutes. Setup stops and removes them. The root parts need sudo and stay; the message says how.
const WAYDROID_UNITS = ["peel-hires-watchdog.timer", "peel-hires-update.timer", "peel-hires-watchdog.service", "peel-hires-update.service", "peel-hires-display.service", "peel-hires-session@.service"];
export async function retireWaydroid(say: (text: string) => void) {
  const home = process.env.HOME || homedir(), command = join(home, ".local", "bin", "peel-hires");
  // Its installer wrote to ~/.config, which XDG_CONFIG_HOME may name differently.
  const folders = [...new Set([join(home, ".config", "systemd", "user"), join(xdg("XDG_CONFIG_HOME", ".config"), "systemd", "user")])];
  const found = folders.flatMap(folder => WAYDROID_UNITS.filter(unit => existsSync(join(folder, unit))).map(unit => join(folder, unit)));
  let wrapper = false;
  try {
    // Only the command that install.sh wrote: a script naming Peel's release, or a link into hires/bin.
    const link = (() => { try { return readlinkSync(command); } catch { return undefined; } })();
    wrapper = link ? link.endsWith(join("hires", "bin", "peel-hires")) : readFileSync(command, "utf8").includes("Runs peel-hires from the Peel release");
  } catch {}
  if (!found.length && !wrapper) return;
  const systemctl = Bun.which("systemctl"), stuck: string[] = [];
  if (systemctl && found.length) {
    const timers = ["peel-hires-watchdog.timer", "peel-hires-update.timer"];
    Bun.spawnSync([systemctl, "--user", "disable", "--now", ...timers], { stdout: "ignore", stderr: "ignore", timeout: 30000 });
    Bun.spawnSync([systemctl, "--user", "stop", "peel-hires-session@headless.service", "peel-hires-session@visible.service", "peel-hires-display.service"], { stdout: "ignore", stderr: "ignore", timeout: 60000 });
    for (const timer of timers) if (Bun.spawnSync([systemctl, "--user", "-q", "is-active", timer], { stdout: "ignore", stderr: "ignore", timeout: 10000 }).exitCode === 0) stuck.push(timer);
  }
  for (const unit of found) await rm(unit, { force: true });
  if (systemctl && found.length) Bun.spawnSync([systemctl, "--user", "daemon-reload"], { stdout: "ignore", stderr: "ignore", timeout: 30000 });
  if (wrapper) await rm(command, { force: true });
  say(`Removed the timers and peel-hires command of Peel's earlier Waydroid hi-res.${stuck.length ? ` These did not stop: ${stuck.join(", ")}. Run: systemctl --user disable --now ${stuck.join(" ")}` : ""} Its root parts stay. Its helper pointed Waydroid at images it keeps, so switch Waydroid back first, then remove them: sudo /usr/local/libexec/peel-hires/peel-hires-root activate stock && sudo rm -r /usr/local/libexec/peel-hires /var/lib/peel-hires /etc/sudoers.d/peel-hires. If activate fails because Waydroid's own images were pruned, run sudo waydroid init -f -s VANILLA first. The README has the details.`);
}

export async function atlSetup(say: (text: string) => void = console.log) {
  requireSupported();
  await retireWaydroid(say);
  await installRuntime(say);
  await updateApple(say);
  if (!signedIn()) await signIn(say);
  await lockApp("update");
  try { await applySettings(); } finally { unlockApp(); }
  await allowSongRates(say);
  say("Hi-res is set up. Peel plays through it from its next start.");
}

export function atlStatus() {
  const dirs = atlDirs();
  return {
    runtime: runtimeInstalled() ? `${dirs.runtime}${runtimeCurrent() ? "" : " (outdated)"}` : "missing", apple: apks() ? `${apks()!.version}${completeApks(dirs.apk) ? "" : " (incomplete, run peel --hires update)"}` : "missing", signedIn: signedIn(),
    running: running && alive(running.atl) ? running.atl.pid : playerPids()[0], logs: dirs.state,
    // Rates missing here reach the device resampled. peel --hires setup adds them.
    pipewireRates: (() => { const rates = allowedRates(), forced = forcedRate(); return rates ? `${rates.join(" ")}${forced ? ` (forced to ${forced} Hz)` : ""}` : "PipeWire not found"; })(),
  };
}
