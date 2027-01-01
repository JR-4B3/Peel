// Hi-res playback: Apple Music's Android app runs under Android Translation Layer (src/atl.ts,
// atl/), so Apple's ALAC reaches PipeWire unchanged, up to 24-bit/192 kHz. Peel controls it
// through a small host process that speaks the playback engine's protocol, so the interface,
// remote control and moving music between devices work as they do with the web engine.
//
// The host reaches Apple Music through PeelControl, the control socket ATL serves (atl/README.md).
// Apple Music owns the queue. The host mirrors its order to tell the songs Peel added from the
// rest of the collection, as the web engine does.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AppleMusic } from "./apple";
import { atlController, atlReady, atlRunning, atlStop } from "./atl";
import { appDir, bunEnv, compiled } from "./app";
import { compareBuilds, hiresBuild, type HostBuild } from "./build";
import { cacheDir, configDir, readAppleSignIn, systemDir } from "./config";
import { Engine, ownerRole, systemdSession } from "./engine";
import { testRuns, testVersion } from "./try-runs";
import { media, type Media, type Playback } from "./types";

export const hiresHome = process.env.PEEL_HIRES_HOME ?? join(systemDir("config"), "peel-hires-host");
// Where peel --try records the test builds that run (src/try-runs.ts).
export const testRunsDir = join(hiresHome, "try");
const hiresPort = Number(process.env.PEEL_HIRES_PORT ?? 10769);

// Tests stand in for the player with PEEL_HIRES_COMMAND: a program that answers `controller` with
// the control socket's address as JSON and stops the player on `session idle`.
export function hiresCommand(): string[] | undefined {
  return process.env.PEEL_HIRES_COMMAND ? [process.env.PEEL_HIRES_COMMAND] : undefined;
}

// The player's logs and control key.
export function hiresState() {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "peel-hires");
}

// Hi-res is set up once the runtime and Apple Music are installed and Apple Music is signed in
// (peel --hires setup). A test's stand-in counts once its state folder records a setup.
export function hiresSetUp() {
  return hiresCommand() ? existsSync(join(hiresState(), "seen")) : atlReady();
}

// Hi-res plays wherever it is set up, unless PEEL_PLAYER chooses another player.
export function hiresSelected() {
  const choice = process.env.PEEL_PLAYER;
  if (choice === "hires") return true;
  if (choice && choice !== "auto") return false;
  return hiresSetUp();
}

// The web engine's client, pointed at the hi-res host.
export class Hires extends Engine {
  constructor() { super(hiresHome); }
  // The host has no Apple sign-in of its own. index.ts renews it through the web engine.
  async appleTokens(): Promise<{ userToken: string; storefront?: string }> { throw new Error("The hi-res player has no Apple sign-in."); }
}

// How ensureHires treats a host of another build. The SSH helper passes remote. peel --try passes
// the test build's build and a start of the test build's host. Tests also pass the caller's build,
// a stand-in for starting a host, one for telling whether a host runs, and one for telling which
// test builds run. peel --try also passes exclusive, so it replaces only a host no other Peel
// uses, also one another Peel started while the replaced host stopped.
export interface HiresStart {
  remote?: boolean;
  build?: HostBuild;
  launch?: () => Promise<void>;
  watch?: () => Promise<() => Promise<boolean>>;
  testRunning?: (version: string) => boolean;
  exclusive?: boolean;
}

// Why ensureHires with exclusive did not replace the host: other Peels use it, or it does not say
// how many do.
export class SharedHost extends Error {
  constructor(readonly others: number | undefined) { super("Other Peels use hi-res playback on this computer."); }
}

// How many times one call restarts an older host. A host that another Peel starts meanwhile
// can run older code again, which is restarted too, up to this many times.
const maxRestarts = 3;

// Starts the host when it is not running and waits until Apple Music answers. Apple Music runs
// only while a Peel uses it, so this usually starts it, which takes about 2 seconds.
export async function ensureHires(engine: Engine, status: (text: string) => void = () => {}, signal?: AbortSignal, start: HiresStart = {}) {
  const mine = start.build ?? hostBuild(), remote = !!start.remote, running = start.testRunning ?? testRunning;
  const state = () => engine.state().catch(() => undefined);
  // The hosts this call asked to quit. One may still answer once while it exits, and only a host
  // that runs now counts.
  const replaced = new Set<string>();
  const live = (value: Awaited<ReturnType<typeof state>>) => value && !(value.instance && replaced.has(value.instance)) ? value : undefined;
  let current = await state();
  for (let restarts = 0; ;) {
    // A host started before Peel updated itself keeps running the old code, while the interface
    // runs the new one.
    if (current && outdated(current, mine, remote, running)) {
      if (restarts >= maxRestarts) throw new Error(`Hi-res playback still runs code older than this Peel after ${maxRestarts} tries. A Peel window of an older version starts it again. Close that window or restart it into the update.`);
      // others counts the Peels besides this one. A host that does not say counts as used.
      if (start.exclusive && current.others !== 0) throw new SharedHost(current.others);
      signal?.throwIfAborted();
      // Another Peel may have replaced the host since its state was read, and the watch then
      // follows the new host (#127). So the state is read again once the watch has begun, and a
      // host that changed meanwhile is judged on its own.
      const running = await (start.watch ?? watchHost)();
      const found = await state();
      if (found && found.instance !== current.instance) { current = found; continue; }
      status("Restarting hi-res playback to load an update...");
      if (current.instance) replaced.add(current.instance);
      restarts++;
      // When another Peel replaces the host before this quit reaches it, the new host refuses the
      // old key. The watch then sees the new key and ends the wait.
      await engine.quit().catch(() => {});
      // The old host pauses and stops Apple Music before it exits. Its /state may wait for Apple
      // Music meanwhile, so its port and key tell whether it still runs.
      for (const until = Date.now() + 3 * 60 * 1000; await running();) {
        if (Date.now() >= until) throw new Error("The hi-res player from before the update did not stop. Run peel --hires status to see why.");
        await sleep(250, undefined, { signal });
      }
      // Another Peel may have started a host meanwhile.
      current = await state();
    }
    current = live(current);
    if (!current) {
      signal?.throwIfAborted();
      status("Starting hi-res playback...");
      // When another Peel started a host meanwhile, this returns once that host answers.
      await (start.launch ?? launchHost)();
    }
    // A host that reports progress, such as a runtime download after an update, gets another
    // three minutes from each new report, up to twelve in all (the download gives up after ten).
    const limit = Date.now() + 12 * 60 * 1000;
    let until = Date.now() + 3 * 60 * 1000, said: string | undefined;
    // The host that answers may be one that another Peel started from older code, while this
    // Peel restarted or started the host. It is restarted as well.
    const older = () => !!current && outdated(current, mine, remote, running);
    while (!current?.ready && !older() && Date.now() < until) {
      const report = current?.playback?.error;
      if (report && report !== said) { said = report; until = Math.min(limit, Date.now() + 3 * 60 * 1000); }
      if (report) status(report);
      await sleep(250, undefined, { signal });
      current = live(await state());
    }
    if (older()) continue;
    if (!current?.ready) throw new Error(current?.playback?.error ?? "Hi-res playback did not start. Run peel --hires status to see why.");
    return;
  }
}

// Whether a Peel of build mine restarts the host it found. A host is restarted only when it is
// older than the Peel, so a window that still runs an older version after an update leaves the
// newer host alone, and two windows of different versions restart it at most once between them.
// A host from before hosts reported their build is older than any build that compares.
// The SSH helper runs the newest installed version, which a window on this computer may not have
// restarted into yet, so it never restarts a host that another Peel uses or that is playing.
// A host that does not say how many Peels use it counts as used.
//
// A test build (peel --try) runs its own host code, also when its branch is older than the
// installed release, so release numbers do not order it. While a test build runs, its host
// counts as newer than any other build's, and a running test build's own build counts as newer
// than any other host, so the test build restarts the installed Peel's host once and the
// installed Peel's windows leave the test build's host alone. Of two test builds, the one started
// last counts as newer. Once a test build ended, its host counts as older than any build, so the
// next Peel restarts it into its own code. Two test builds of one version run the same code.
export function outdated(host: { build?: HostBuild; others?: number; playback?: { state?: string } }, mine: HostBuild, remote = false, running: (version: string) => boolean = testRunning) {
  if (host.build?.hash === mine.hash) return false;
  const test = testVersion(host.build?.version), mineTest = testVersion(mine.version);
  if (test && host.build!.version === mine.version) return false;
  let older: boolean;
  if (test && !running(host.build!.version)) older = true;
  else if (test !== mineTest) older = mineTest;
  else if (test) older = (host.build!.time ?? "") < mine.time;
  else older = !host.build || compareBuilds(host.build, mine) < 0;
  if (!older) return false;
  if (remote && (host.others !== 0 || host.playback?.state === "playing")) return false;
  return true;
}

// Whether a test build of this version runs on this computer.
function testRunning(version: string) {
  return testRuns(testRunsDir).live.some(run => run.version === version);
}

// The build of the code this Peel would start a host from, read once.
let ownBuild: HostBuild | undefined;
export function hostBuild(): HostBuild {
  if (!ownBuild) {
    const { hash, version, time } = hiresBuild(appDir);
    ownBuild = { hash, version, time };
  }
  return ownBuild;
}

// A TCP connection reaches a running host even while its requests wait for Apple Music.
async function listening(port: number) {
  try {
    const socket = await Promise.race([
      Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }),
      sleep(2000).then(() => { throw new Error("timeout"); }),
    ]);
    socket.end();
    return true;
  } catch { return false; }
}

// Returns a test for whether the host that runs now still runs: its port answers and key.json
// still holds its key. A host that another Peel starts afterwards writes a new key. The port is
// the one in key.json, where the host wrote the port it listens on. Without a key file it is the
// port this Peel uses. Tests pass another folder and port.
export async function watchHost(home = hiresHome, port = hiresPort) {
  const hostKey = async () => { try { return JSON.parse(await Bun.file(join(home, "key.json")).text()) as { port?: number; key?: string }; } catch { return undefined; } };
  const before = await hostKey(), at = Number(before?.port) || port;
  return async () => (!before || (await hostKey())?.key === before.key) && await listening(at);
}

// How long Peel waits for systemd to remove the unit of a host that exited.
const unitWait = Number(process.env.PEEL_HIRES_UNIT_WAIT) || 15000;
const unitLoaded = async () => {
  const show = Bun.spawn(["systemctl", "--user", "show", "--property=LoadState", "--value", "peel-hires-host.service"], { stdout: "pipe", stderr: "ignore" });
  const [output] = await Promise.all([new Response(show.stdout).text(), show.exited]);
  return output.trim() === "loaded";
};

// peel --try starts the host from a test build's src/hires.ts instead of this one.
export async function launchHost(code = compiled ? undefined : fileURLToPath(import.meta.url)) {
  // The host runs this file alone, without the interface's modules, in Bun's low-memory mode. A
  // compiled Peel runs it from its own binary (src/main.ts), with --smol through BUN_OPTIONS.
  const args = code ? [process.execPath, "--smol", code, "--hires-host"] : [process.execPath, "--hires-host"];
  // The host uses the folders this Peel resolved, so it writes its key where this Peel reads it.
  // systemd's user manager has its own environment and would otherwise use its defaults.
  const environment: Record<string, string> = { PEEL_OWNER: String(process.pid), ...ownerRole(), PEEL_HIRES_HOME: hiresHome, PEEL_CONFIG_DIR: configDir, PEEL_CACHE_DIR: cacheDir,
    // A compiled Peel that runs a source folder as Bun (src/app.ts) passes that on.
    ...(code ? bunEnv() : { BUN_OPTIONS: "--smol" }) };
  if (systemdSession()) {
    const settings = Object.entries(environment).map(([name, value]) => `--setenv=${name}=${value}`);
    // The player reads the XDG folders for its runtime, Apple Music and logs (src/atl.ts).
    for (const name of ["PATH", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "PEEL_HIRES_PORT", "PEEL_HIRES_COMMAND", "PEEL_ATL_RUNTIME", "PEEL_HIRES_SINK", "APPLE_MUSIC_API_BASE"]) if (process.env[name]) settings.push(`--setenv=${name}=${process.env[name]}`);
    // systemd-run fails while a unit of the same name exists. That is a host another Peel just
    // started, which answers on the port soon, or one that exited and that systemd has not
    // removed yet, which goes away within moments. A unit that stays without a host answering
    // is an error, so Peel does not wait minutes for a host that never starts.
    for (let until = Date.now() + unitWait, retried = false; ;) {
      const child = Bun.spawn(["systemd-run", "--user", "--collect", "--unit=peel-hires-host", "--slice=app-peel.slice", ...settings, "--", ...args], { stdout: "ignore", stderr: "pipe" });
      if (await child.exited === 0) return;
      const failure = (await new Response(child.stderr).text()).trim();
      if (!await unitLoaded()) {
        // The unit may have gone between the attempt and the check. Another failure has another cause.
        if (retried) throw new Error(`Could not start hi-res playback: ${failure}`);
        retried = true;
        continue;
      }
      if (await listening(hiresPort)) return;
      if (Date.now() >= until) throw new Error(`Could not start hi-res playback: the service peel-hires-host from an earlier hi-res player is still there and no player answers. Run systemctl --user status peel-hires-host to see why. ${failure}`);
      await sleep(500);
    }
  }
  await mkdir(hiresHome, { recursive: true, mode: 0o700 });
  const child = spawn(args[0]!, args.slice(1), { detached: true, stdio: "ignore", env: { ...process.env, ...environment } });
  child.unref();
}

// ---- The host ----------------------------------------------------------------------------------

// Apple Music's media session state codes.
const STOPPED = 1, PAUSED = 2, PLAYING = 3, BUFFERING = 6, CONNECTING = 8;
// Paused, stopped, or with nothing to play (0).
const stopped = (state: { state?: number }) => state.state === PAUSED || state.state === STOPPED || state.state === 0;
const repeats = ["none", "one", "all"] as const;

// songRate is the rate of the audio track Apple Music plays the entry rateItem on, which is that
// song's own rate. ATL opens the output at that rate, so PipeWire receives it unchanged.
interface Control { state?: number; position?: number; item?: number; title?: string; artist?: string; album?: string; id?: string; duration?: number; error?: string; songRate?: number; rateItem?: number }
interface Entry { queueId: number; song: Media; added: boolean; unknown?: boolean }
// round marks a song from the start of the list that repeat all plays after its end, and again one
// that plays after those.
interface Listed { song: Media; added: boolean; at: number; round?: boolean; again?: boolean }
// What a stall or silence recovery was started for: the entry and position the host saw, and the
// rate the silence watcher read.
interface Cause { item?: number; position?: number; rate?: number }

// Apple Music's Android app ignores a new queue of more than about 500 songs (#96), and its queue
// answer lists only the playing entry and the next 100. A longer list goes to Apple as a window
// around the chosen song, with windowBefore songs before it, and the host adds the rest at the end
// of Apple's queue in parts of partSize once fewer than partAt songs are left.
const windowSize = Number(process.env.PEEL_HIRES_WINDOW) || 500;
const windowBefore = Math.floor(windowSize / 5), partSize = windowSize - windowBefore, partAt = Math.ceil(windowSize / 8);
// A song the listener chooses goes to Apple in a short list first, since Apple Music switches to a
// short list sooner: measured on a cold start, a list of 500 songs took 3.2 to 8.6 seconds to the
// first sound, and one of 5 to 20 songs 1.9 to 3 seconds. The host adds the rest once the song plays.
const firstSize = Math.min(windowSize, Number(process.env.PEEL_HIRES_FIRST) || 12), firstBefore = Math.min(windowBefore, 3);
// How long Apple Music has to switch to that list before it gets the list again.
const againAfter = Number(process.env.PEEL_HIRES_AGAIN_MS) || 4000;
// Apple numbers each batch of songs it queues. An entry's ID is its batch times 2^32 plus its index.
// Apple Music's queue answer lists the playing song and about this many after it.
const viewSize = Number(process.env.PEEL_HIRES_VIEW) || 100;
const batchOf = (id: number) => Math.floor(id / 2 ** 32);

// A command that changes the queue or the playing song, sent when the connection closed or the
// controller did not answer. Apple Music may or may not have applied it, so it is not sent again: the
// caller reads Apple Music's state to see whether it took effect.
export class Uncertain extends Error {}
// Commands that set a value, or only read, have the same effect when Apple Music receives them twice.
const repeatable = new Set(["ping", "state", "queue", "volume", "repeat", "shuffle", "autoplay", "seek", "pause", "stop", "play", "skip", "restart"]);
// Answers while Apple Music's player starts: no session yet, or a session that takes no commands.
const startingUp = (value: any) => value?.error === "no-session" || value?.error === "starting";

// One line-based connection to Apple Music's control socket. Requests go one at a time.
class Controller {
  private socket?: Awaited<ReturnType<typeof Bun.connect>>;
  private waiting: ((line: string) => void)[] = [];
  // Bytes become text only as whole lines, so a character split between packets stays whole.
  private buffer = Buffer.alloc(0);
  // Each connection's events count only while it is the current one.
  private generation = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private access?: { host: string; port: number; key: string };
  error?: string;
  // Commands every newly started Apple Music gets before any other, since it starts with its own
  // defaults: after a restart, a crash or standby, it would play at full volume.
  onStart?: () => string[];
  private started = false;

  // Starts Apple Music when its control socket does not answer.
  private async connect() {
    if (this.socket) return;
    const command = hiresCommand();
    let access: { host: string; port: number; key: string };
    if (command) {
      const run = Bun.spawn([...command, "controller"], { stdout: "pipe", stderr: "pipe" });
      const [output, failure, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      if (code !== 0) throw new Error(failure.trim().split("\n").pop() || "The hi-res player did not start.");
      access = JSON.parse(output.trim().split("\n").pop()!);
    } else {
      // A start that downloads a new runtime says so, and Peel's interface shows it until Apple Music is ready.
      let said: string | undefined;
      try { access = await atlController(text => { this.error = said = text; }); }
      finally { if (said !== undefined && this.error === said) this.error = undefined; }
    }
    // Each start of Apple Music has a new key.
    if (access.key !== this.access?.key) this.started = true;
    this.access = access;
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    this.buffer = Buffer.alloc(0);
    this.socket = await Bun.connect({
      hostname: this.access!.host, port: this.access!.port,
      socket: {
        data: (_socket, data) => {
          if (!current()) return;
          this.buffer = Buffer.concat([this.buffer, data]);
          let end;
          while ((end = this.buffer.indexOf(10)) >= 0) {
            const line = this.buffer.subarray(0, end).toString("utf8");
            this.buffer = this.buffer.subarray(end + 1);
            this.waiting.shift()?.(line);
          }
        },
        close: () => { if (current()) this.drop(); },
        error: () => { if (current()) this.drop(); },
      },
    });
  }

  private drop() {
    this.socket = undefined; this.buffer = Buffer.alloc(0); this.generation++;
    for (const resolve of this.waiting.splice(0)) resolve('{"error":"closed"}');
  }

  // Sends one command and returns the controller's answer. A lost connection is made once more
  // for a command that is safe to repeat. Any other command throws Uncertain instead.
  request(command: string): Promise<any> {
    const result = this.chain.catch(() => {}).then(() => this.exchange(command, true));
    this.chain = result;
    return result;
  }

  private async exchange(command: string, retry: boolean, waiting = false): Promise<any> {
    const safe = repeatable.has(command.split(" ")[0]!);
    const uncertain = () => new Uncertain(`Apple Music may not have received "${command.split(" ")[0]}".`);
    await this.connect();
    if (this.started) {
      this.started = false;
      try { for (const first of this.onStart?.() ?? []) await this.exchange(first, true); }
      catch (error) { this.started = true; throw error; }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = await new Promise<string>((resolve, reject) => {
      this.waiting.push(resolve);
      this.socket!.write(`${this.access!.key} ${command}\n`);
      timer = setTimeout(() => reject(safe ? new Error("Apple Music did not answer.") : uncertain()), 10000);
      timer.unref();
    }).catch(error => { this.socket?.end(); this.drop(); throw error; }).finally(() => clearTimeout(timer));
    const value = JSON.parse(answer);
    if (value?.error === "closed" && !safe) throw uncertain();
    if (value?.error === "closed" && retry) return this.exchange(command, false);
    // While Apple Music starts, waiting returns its no-session answer instead of throwing it.
    if (startingUp(value) && waiting) return value;
    if (startingUp(value) && retry) {
      // Apple Music's player is starting, which takes about a second after the socket answers.
      // The command did nothing meanwhile, so it is asked again until the player takes it, for
      // up to 15 seconds.
      for (const end = Date.now() + 15000; Date.now() < end;) {
        await sleep(100);
        const again = await this.exchange(command, false, true);
        if (!startingUp(again)) return again;
      }
      return this.exchange(command, false);
    }
    if (value?.error) throw new Error(startingUp(value) ? "Apple Music's player is not running." : value.error);
    return value;
  }

  // Starts Apple Music again. The host stops ATL itself, and the next request starts a new one:
  // asked to quit, ATL would still answer for a moment, and the queue sent then would be lost.
  // A stand-in controller restarts on its own command.
  restart(): Promise<void> {
    return hiresCommand() ? this.request("restart").then(() => {}) : this.exclusive(atlStop);
  }

  // Runs task between requests: after those sent before it, and before any sent while it runs.
  // The task may stop Apple Music, so the connection is dropped after it and the next request
  // starts it again.
  exclusive(task: () => Promise<void>): Promise<void> {
    const result = this.chain.catch(() => {}).then(task).finally(() => { this.socket?.end(); this.drop(); });
    this.chain = result;
    return result;
  }
}

function catalogOf(song: Media) {
  // Songs also come from paired devices, and the ID goes into a command line and an address.
  const id = song.catalogId ?? song.id;
  return /^\d+$/.test(id) ? id : undefined;
}

// Recoveries from a stall or from silence write one line per event to stderr, which reaches the
// journal of the host's unit. Normal playback writes nothing.
const say = (text: string) => { process.stderr.write(`hires-recovery: ${text}\n`); };
// Each chosen song also writes how long each step took until the music played, so a slow start
// shows which step was slow.
const sayTiming = (text: string) => { process.stderr.write(`hires-timing: ${text}\n`); };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const sentence = (text: string) => /[.!?]$/.test(text) ? text : `${text}.`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

// A queue as exportPlayback describes it and importPlayback takes it.
interface Saved { items?: Media[]; position?: number; added?: number[]; time?: number; playing?: boolean; repeatMode?: (typeof repeats)[number]; shuffleMode?: boolean }

// What the host shows for a queued entry, in the shape the web engine uses.
const describe = (song: Media) => ({ id: song.id, type: song.type, attributes: { name: song.name, artistName: song.artist, albumName: song.album, durationInMillis: Math.round(song.duration * 1000) } });

export async function runHiresHost() {
  const control = new Controller();
  const signIn = await readAppleSignIn();
  // A rejected sign-in is read again from Peel's settings, which the interface renews.
  const apple = new AppleMusic(signIn.userToken, { renewUser: async () => (await readAppleSignIn()).userToken || undefined });
  const instance = crypto.randomUUID();
  // version says this is the hi-res host. build says which code it runs (src/build.ts).
  const version = "hires", build = hostBuild();
  let volume = (() => { try { return JSON.parse(readFileSync(join(hiresHome, "volume.json"), "utf8")).volume ?? 1; } catch { return 1; } })();
  // Peel plays only what was queued: Apple's autoplay would add similar songs at the end.
  control.onStart = () => ["autoplay false", `volume ${muted ? 0 : volume}`];
  let repeat = 0, shuffle = false;
  // The whole queue in Apple Music's order, history included, and Peel's song for each entry.
  let order: number[] = [];
  const entries = new Map<number, Entry>();
  // The batches the host queued as a list or as a later part, by batch number, so entries Apple
  // does not list still have their song. removed holds the sent entries the listener took out.
  const sent = new Map<number, { song: Media; added: boolean }[]>();
  const removed = new Set<number>();
  // The songs of a long list that Apple has not been sent yet, in play order.
  let rest: Listed[] = [];
  // The songs of the list before the first one Apple was sent, in play order. Previous reaches them,
  // and so does repeat all, which sends them behind the last song. round holds the batches of those.
  let earlier: Listed[] = [];
  const round = new Set<number>();
  // The batches of songs that follow once more after repeat went off (takeRound).
  const again = new Set<number>();
  let current: Control = {};
  let wanted = false;
  // When the last song ends, Apple Music goes back to the first entry of its queue, paused, and
  // lists every entry as upcoming again. finished holds the entry that ended and its last state
  // while Apple waits there, so Peel shows the queue as played to its end. at is the entry Apple
  // went back to. Apple playing, another entry, or a new queue ends it.
  let finished: { item: number; at: number; shown: Control } | undefined;
  let rated = { id: "", value: undefined as number | undefined, checked: 0 };
  let notice: string | undefined;
  // What a recovery that worked has to say, for the entry it recovered. It is no error, so Apple
  // Music's own error shows ahead of it. It goes away when that entry ends or another one plays,
  // when a playback command runs, or after noteFor. Each open Peel reads the state every second or
  // two and keeps the text in its status line, so half a minute reaches every open Peel, and a Peel
  // opened later does not show an old recovery as new.
  let note: { text: string; item?: number; position: number; until: number } | undefined;
  const noteFor = Number(process.env.PEEL_HIRES_NOTE_MS) || 30000;
  let ready = false;

  async function writeJson(name: string, value: unknown) {
    await mkdir(hiresHome, { recursive: true, mode: 0o700 });
    const file = join(hiresHome, name), temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, file);
  }

  // Reads Apple's upcoming queue, and keeps the history before the playing entry.
  async function sync() {
    const queue: { queueId: number; id: string; title: string }[] = (await control.request("queue")).queue ?? [];
    // An empty queue means Apple has nothing queued any more, so Peel's mirror empties too. Songs
    // of a long list not sent yet stay, so the list continues.
    if (!queue.length) { order = []; entries.clear(); sent.clear(); removed.clear(); links.clear(); regroup([]); planned.clear(); answered = 0; synced = Date.now(); return; }
    for (const item of queue) align(item);
    order = [...history(queue.map(item => item.queueId)), ...queue.map(item => item.queueId)];
    answered = queue.length; widest = Math.max(widest, answered);
    // Every entry in order has its own record: one the host sent has its song, and one Apple added
    // by itself has what Apple's answer names.
    const listed = new Map(queue.map(item => [item.queueId, item]));
    for (const id of order) {
      if (entries.has(id)) continue;
      const queued = sent.get(batchOf(id))?.[id % 2 ** 32], item = listed.get(id);
      entries.set(id, queued ? { queueId: id, ...queued }
        : { queueId: id, added: false, unknown: true, song: { id: item?.id ?? "", type: "songs", name: item?.title ?? "", artist: "", album: "", duration: 0, catalogId: item?.id } });
    }
    // Songs of queues that were replaced are forgotten.
    const kept = new Set(order);
    for (const id of entries.keys()) if (!kept.has(id)) entries.delete(id);
    // What the host knows of Apple's order covers only entries still in order or sent, so it does
    // not grow with a long session. With shuffle off the host needs none of it.
    if (shuffle) keepOnly(new Set([...order, ...hidden()])); else keepOnly(new Set());
    synced = Date.now();
  }
  // The most entries one of Apple's queue answers listed. Apple lists as many as it has, up to its
  // limit, so an answer with fewer lists the end of its queue.
  let synced = 0, widest = 0, answered = 0;

  // The entries before the playing one, which is the first in Apple's answer listed. With shuffle
  // off, Apple keeps the order the host sent, so the entries the host saw before the playing one
  // are history, and when it plays one Apple had not listed, as after a jump past the end of its
  // answer, so are the sent entries before it. With shuffle on, mixed tells the history (#126).
  // An entry in Apple's answer is never history, so each entry shows once.
  function history(listed: number[]) {
    const playing = listed[0]!, unseen = hidden(), shown = new Set(listed);
    // A playing entry the host never sent or saw belongs to a queue another Peel sent.
    const foreign = !order.includes(playing) && !unseen.includes(playing);
    if (shuffle) {
      if (foreign) { links.clear(); regroup([]); }
      return mixed(listed, foreign ? [] : [...order, ...unseen]);
    }
    if (foreign) return [];
    const before = order.includes(playing) ? order.slice(0, order.indexOf(playing)) : [...order, ...unseen.slice(0, unseen.indexOf(playing))];
    return before.filter(id => !shown.has(id));
  }

  // With shuffle on, the host's order says little about Apple's: Apple mixed the songs, also those
  // its answers never listed, and a jump can land before songs it listed earlier. So the host keeps
  // what Apple's answers prove about its order, and only an entry proved to come before the playing
  // one is history. Every other entry stays upcoming, also when it may have played, so no song
  // Apple still has counts as played.
  // links holds, for an entry, the entry Apple listed right after it. groups holds the entries the
  // host knows in groups, in Apple's order: each entry comes before every entry of a later group.
  // Within a group the order is unknown, except where links tell it.
  const links = new Map<number, number>();
  let groups: number[][] = [];
  const rank = new Map<number, number>();
  function regroup(list: number[][]) {
    groups = list.filter(group => group.length);
    rank.clear();
    groups.forEach((group, at) => { for (const id of group) rank.set(id, at); });
  }
  // When shuffle turns on, Apple keeps the entries up to the playing one where they were, and
  // mixes the rest. A new list sent while shuffle is on counts the same way.
  function unmixed() {
    links.clear(); regroup([]);
    const list = [...order, ...hidden()], at = position();
    regroup([...list.slice(0, at + 1).map(id => [id]), list.slice(at + 1)]);
  }
  // A moved entry has other neighbours, so what Apple listed beside it no longer holds.
  function unlink(id: number) { for (const [from, to] of links) if (from === id || to === id) links.delete(from); }
  // Keeps only these entries in links and groups.
  function keepOnly(keep: Set<number>) {
    if (groups.some(group => group.some(id => !keep.has(id)))) regroup(groups.map(group => group.filter(id => keep.has(id))));
    for (const [from, to] of links) if (!keep.has(from) || !keep.has(to)) links.delete(from);
  }
  // Drops entries Apple no longer has, such as one the listener removed or one Apple left out of
  // a list, from everything the host keeps of them. None of them then shows again, as history or
  // as upcoming, and no record of them is made anew.
  function forget(ids: number[]) {
    if (!ids.length) return;
    const gone = new Set(ids);
    order = order.filter(id => !gone.has(id));
    for (const id of gone) entries.delete(id);
    keepOnly(new Set([...rank.keys(), ...links.keys(), ...links.values()].filter(id => !gone.has(id))));
  }

  // Learns from Apple's answer, listed, and returns the entries proved to come before its first.
  // known holds the other entries the host has: those in order and those Apple has not listed.
  // - Apple lists entries one after the other, so each one comes right after the one before it,
  //   and none of them comes before a group an earlier one of them is in.
  // - An answer shorter than widest ends Apple's queue, so every entry it leaves out comes before.
  // - An entry right after one of an earlier group starts its group, and the entry before it ends
  //   its own. So the entries Apple listed after the last one known in place get their place too.
  // An entry the host has not placed yet, such as one of a part added at the end, goes in the last
  // group.
  function mixed(listed: number[], known: number[]) {
    const shown = new Set(listed);
    keepOnly(new Set([...known, ...listed]));
    // Two groups out of order with Apple's answer, as after an edit the host did not see, become
    // one, so nothing counts as known that the answer contradicts.
    const merge = (from: number, to: number) => regroup([...groups.slice(0, from), groups.slice(from, to + 1).flat(), ...groups.slice(to + 1)]);
    let highest = -1;
    for (const id of listed) {
      const at = rank.get(id);
      if (at === undefined) {
        if (highest < 0) highest = groups.length;
        regroup(highest < groups.length ? groups.map((group, index) => index === highest ? [...group, id] : group) : [...groups, [id]]);
      } else if (at < highest) { merge(at, highest); highest = at; }
      else highest = at;
    }
    const unplaced = known.filter(id => !rank.has(id));
    if (unplaced.length) regroup(groups.length ? [...groups.slice(0, -1), [...groups.at(-1)!, ...unplaced]] : [unplaced]);
    listed.forEach((id, at) => {
      const next = listed[at + 1];
      if (next === undefined) return;
      for (const [from, to] of links) if (to === next && from !== id) links.delete(from);
      links.set(id, next);
    });
    if (listed.length < widest) regroup([...groups.map(group => group.filter(id => !shown.has(id))), listed]);
    for (let changed = true; changed;) {
      changed = false;
      for (const [from, to] of links) {
        const a = rank.get(from)!, b = rank.get(to)!;
        if (a >= b) continue;
        if (b > a + 1) merge(a, b);
        else if (groups[a]!.length > 1) regroup([...groups.slice(0, a), groups[a]!.filter(id => id !== from), [from], ...groups.slice(a + 1)]);
        else if (groups[b]!.length > 1) regroup([...groups.slice(0, b), [to], groups[b]!.filter(id => id !== to), ...groups.slice(b + 1)]);
        else continue;
        changed = true;
      }
    }
    // The entries of earlier groups, and those linked one after the other up to the playing entry.
    const playing = listed[0]!, before = new Set(known.filter(id => rank.get(id)! < rank.get(playing)!));
    const previous = new Map([...links].map(([from, to]) => [to, from]));
    for (let id = previous.get(playing); id !== undefined && !before.has(id) && !shown.has(id); id = previous.get(id)) before.add(id);
    return arrange([...before].filter(id => !shown.has(id)));
  }

  // Puts entries in the order the host knows: group by group, and within a group along links.
  // Entries whose order is unknown keep the order they come in. One linked from after, which
  // Apple listed right after it, comes first in its group.
  function arrange(ids: number[], after?: number) {
    const level = (id: number) => rank.get(id) ?? groups.length;
    const sorted = [...ids].sort((a, b) => level(a) - level(b)), result: number[] = [], done = new Set<number>();
    for (let start = 0, end = 0; start < sorted.length; start = end) {
      while (end < sorted.length && level(sorted[end]!) === level(sorted[start]!)) end++;
      const group = sorted.slice(start, end), members = new Set(group);
      const followed = new Set(group.map(id => links.get(id)).filter(id => id !== undefined && members.has(id)));
      const heads = group.filter(id => !followed.has(id)), first = after === undefined ? undefined : links.get(after);
      heads.sort((a, b) => Number(b === first) - Number(a === first));
      for (const head of [...heads, ...group]) {
        for (let id: number | undefined = head; id !== undefined && members.has(id) && !done.has(id); id = links.get(id)) { result.push(id); done.add(id); }
      }
    }
    return result;
  }

  // Apple's entry holds another song than the host sent at its place when Apple dropped songs it
  // cannot play, which moves the later ones up. The dropped songs come out of the sent batch up to
  // the next one with Apple's song, so later places match again. Their entries are made anew.
  function align(item: { queueId: number; id: string }) {
    const batch = batchOf(item.queueId), index = item.queueId % 2 ** 32, songs = sent.get(batch);
    if (!songs || !item.id || index >= songs.length || catalogOf(songs[index]!.song) === item.id) return;
    const found = songs.findIndex((entry, at) => at > index && catalogOf(entry.song) === item.id);
    if (found < 0) return;
    const dropped = found - index;
    songs.splice(index, dropped);
    // Apple numbers the songs it kept one after the other, so the last IDs of the batch are gone.
    forget(Array.from({ length: dropped }, (_, at) => batch * 2 ** 32 + songs.length + at));
    for (const key of [...entries.keys()]) if (batchOf(key) === batch && key % 2 ** 32 >= index) entries.delete(key);
    for (const key of [...removed]) {
      if (batchOf(key) !== batch || key % 2 ** 32 < index) continue;
      removed.delete(key);
      if (key % 2 ** 32 >= found) removed.add(key - dropped);
    }
  }

  // Reads Apple's queue until it shows a change, after an edit Apple applies a moment later.
  async function syncUntil(done: () => boolean, failure: string) {
    for (const end = Date.now() + 3000; ; await sleep(40)) {
      await sync();
      if (done()) return;
      if (Date.now() > end) throw new Error(failure);
    }
  }

  // Reads what plays. When the playing entry changed, Apple's queue is read again. A command that
  // runs keeps the queue to itself: the state Peel polls meanwhile does not read it.
  async function read(resync = true) {
    const before = current, ids = [...order, ...hidden()];
    const last = before.item !== undefined && ids.at(-1) === before.item && !rest.length;
    current = await control.request("state");
    // A changed queue Peel did not ask for, such as shuffle, shows within two seconds.
    if (resync && (current.item !== before.item || Date.now() - synced > 2000)) await sync();
    watchEnd(before, last, ids);
    watchStart();
    watchStall();
    watchStreams();
    watchNote();
    // The rest of a short first list waits while its song starts, unless the listener moved on.
    const holding = !!starting && Date.now() < holdParts;
    if ((rest.length || roundDue()) && !extending && !holding && Date.now() >= extendAfter && upcoming() < partAt) {
      extending = true;
      void call("extend").catch(() => {}).finally(() => { extending = false; });
    }
    late = late.filter(entry => Date.now() < entry.until);
    if (late.length && !dropping && late.some(entry => lateBatch(entry) !== undefined)) {
      dropping = true;
      void call("dropLate").catch(() => {}).finally(() => { dropping = false; });
    }
    return current;
  }
  let busy = 0, dropping = false;

  // Apple went back to the start by itself after the last song played: nothing ran a command, the
  // song before was the last one and played, repeat is off, and Apple now waits paused at the
  // start of an earlier entry.
  function watchEnd(before: Control, last: boolean, ids: number[]) {
    if (finished && (current.item !== finished.at || current.state === PLAYING || current.state === BUFFERING || ![...order, ...hidden()].includes(finished.item))) finished = undefined;
    if (finished || busy || repeat !== 0 || !last || !wanted || current.item === before.item || !stopped(current) || (current.position ?? 0) > 2000) return;
    if (before.state !== PLAYING && before.state !== BUFFERING) return;
    const at = ids.indexOf(current.item ?? -1);
    if (at < 0 || at >= ids.indexOf(before.item!)) return;
    finished = { item: before.item!, at: current.item!, shown: { ...before, state: PAUSED, position: before.duration } };
    wanted = false;
  }

  // A play that reaches Apple while it still sets up a new queue can be undone: it starts the song,
  // then pauses it once the queue is ready. So for 10 seconds after a new queue, a pause nobody
  // asked for gets one more play.
  let starting: { item: number; until: number } | undefined;
  function watchStart() {
    if (!starting) return;
    if (current.state === PLAYING && (current.position ?? 0) > 0 && current.item === starting.item && timing) {
      sayTiming(`first sound ${seconds(Date.now() - timing.start)} after the choice (${timing.steps.join(", ")})`);
      timing = undefined;
    }
    if (Date.now() > starting.until || !wanted || current.item !== starting.item || current.state === PLAYING && (current.position ?? 0) > 0) { starting = undefined; timing = undefined; return; }
    if (busy || current.state !== PAUSED) return;
    starting = undefined;
    say(`Apple Music paused the new queue by itself, so it plays again: ${spot()}`);
    void control.request("play").catch(() => {});
  }

  // The note of a recovery that worked ends with the entry it recovered: when another entry plays,
  // when that one stops or pauses, or when it starts over, as with repeat one. It also ends after
  // noteFor. While Apple Music restarts, the note has no entry yet and stays.
  function watchNote() {
    if (!note || note.item === undefined) return;
    const at = current.position ?? 0;
    if (Date.now() > note.until || current.item !== note.item || stopped(current) || at < note.position - 3000) note = undefined;
    else note.position = at;
  }
  // Keeps a note about the entry that plays now.
  const keepNote = (text: string) => { note = { text, item: current.item, position: current.position ?? 0, until: Date.now() + noteFor }; };

  // Apple Music sometimes stops renewing its stream lease. The song then stays buffering at one
  // place and never plays (#60). After stallLimit there, the host restarts Apple Music and
  // continues at the same song and position. If that stalls too, it pauses and says so. A song
  // that plays again allows the next recovery.
  // The recovery waits for the command that runs, such as a Next pressed during the stall, so it
  // takes the entry and position that stalled, and runs only if they still stall then (#128).
  const stallLimit = Number(process.env.PEEL_HIRES_STALL_MS) || 10000;
  let stall: { item?: number; position?: number; since: number } | undefined, recovered = false, recovering = false;
  function watchStall() {
    if (current.state === PLAYING) recovered = false;
    if (!wanted || recovering || current.state !== BUFFERING) { stall = undefined; return; }
    if (!stall || stall.item !== current.item || stall.position !== current.position) { stall = { item: current.item, position: current.position, since: Date.now() }; return; }
    if (Date.now() - stall.since < stallLimit) return;
    stall = undefined; recovering = true;
    const again = recovered;
    recovered = true;
    const cause: Cause = { item: current.item, position: current.position };
    void call("recover", [again, "stall", cause]).catch(error => say(`the recovery after a stall failed: ${message(error)}`)).finally(() => { recovering = false; });
  }

  // Apple Music can report playing, with its position advancing, while every sample it sends is
  // zero (#94). Restarting Apple Music brings the sound back. While a song plays, the host records
  // half a second of Apple Music's stream from PipeWire every few seconds. When every sample stays zero
  // for silenceLimit, the host restarts Apple Music and continues, as after a stall, and says so. A
  // second silence within silenceAgain only says so, since a song can also be silent on purpose,
  // and the host checks that song no more. It never checks at volume 0, with a muted stream, or in
  // the last 3 seconds of a song.
  //
  // A song that follows one at another rate opens a new stream. So when the
  // stream's rate differs from the one read before, the song's first check comes at 1.5 seconds,
  // a check follows every second, and fastLimit of zeros counts. That ends once the song sounds,
  // or after fastChecks checks that heard no sound, for example with the stream muted on the
  // computer, so pactl does not run every second for the whole song.
  // Any other song is first checked at 3 seconds, as before: before that the host only reads the
  // stream's rate, once, which records nothing. A check finds silence only when every sample is
  // exactly zero, so a quiet intro or a fade never counts.
  const silenceLimit = Number(process.env.PEEL_HIRES_SILENCE_MS) || 10000;
  const checkEvery = Math.min(5000, silenceLimit / 2);
  const fastLimit = Math.min(3000, silenceLimit), fastEvery = Math.min(1000, fastLimit / 2), fastChecks = 10;
  const silenceAgain = Number(process.env.PEEL_HIRES_SILENCE_AGAIN_MS) || 60000;
  let silent: { item?: number; since: number } | undefined, listened = 0, silenced = 0, quiet: number | undefined;
  // The stream's rate as last read and the entry it was read for, and the entry whose stream
  // changed rate with the fast checks it has left. The quality tag shows it as the output rate.
  let heard: { item?: number; rate: number } | undefined, switched: { item?: number; left: number } | undefined;
  function noteRate(item: number | undefined, rate: number | undefined) {
    if (!rate) return;
    if (heard && heard.rate !== rate) switched = { item, left: fastChecks };
    heard = { item, rate };
  }
  const fastFor = (item: number | undefined) => !!switched && switched.item === item;
  const knownRate = () => heard && heard.item === current.item ? heard.rate : undefined;
  // The rate of the device the stream plays on, as last read, for the quality tag only: a device
  // that PipeWire holds at one rate would hide the stream's own rate changes from the watcher.
  let device: { item?: number; rate: number } | undefined;
  const deviceRate = () => device && device.item === current.item ? device.rate : undefined;
  const spot = () => `song ${current.id || "unknown"} at ${((current.position ?? 0) / 1000).toFixed(1)} s`;
  const where = (rate = knownRate()) => `${spot()}, stream ${rate ? `${rate} Hz` : "rate unknown"}`;
  // Whether the silence watcher listens to the playing entry now. When it doesn't, a silence that
  // began is forgotten. Before 3 seconds it listens only to a song whose stream changed rate.
  function listening() {
    const duration = current.duration ?? 0, at = current.position ?? 0;
    const on = wanted && !recovering && current.state === PLAYING && volume > 0 && !muted && current.item !== quiet && at >= 1500 && (!duration || at <= duration - 3000);
    if (!on) silent = undefined;
    return on;
  }
  const early = (item: number | undefined) => (current.position ?? 0) < 3000 && !fastFor(item);

  // Android's streams are read in this one place, for the silence watcher and for the rate Android
  // sends when the controller does not report it, so pactl never runs twice for one moment. The
  // controller switches the mixer to each song's own rate within about a second of the song
  // change, so a song's first reading comes 1.5 seconds after the host saw it start, or sooner
  // once its position reaches 1.5 seconds while the silence watcher listens.
  // That reading tells the silence watcher whether the rate changed, and when it did, the watcher
  // records at once from the same listing. After that a reading comes whenever the silence watcher
  // is due to check, every checkEvery or every fastEvery after a rate change. While it does not
  // check, for example at volume 0 or before 3 seconds, a reading comes rateEvery after the last
  // one. A reading that finds no stream counts too, so pactl does not run on every poll.
  const rateEvery = 5000;
  let reading = false, seen: { item?: number; at: number } = { at: 0 }, asked: { item?: number; at: number } = { at: 0 };
  function watchStreams() {
    const item = current.item, now = Date.now();
    if (item !== seen.item) seen = { item, at: now };
    const checking = listening();
    if (reading || current.state !== PLAYING) return;
    const due = asked.item !== item ? checking || now - seen.at >= 1500
      : checking && !early(item) ? now - listened >= (fastFor(item) ? fastEvery : checkEvery)
      : now - asked.at >= rateEvery;
    if (!due) return;
    reading = true; asked = { item, at: now };
    void readStreams(item).catch(error => say(`reading Apple Music's streams failed: ${message(error)}`)).finally(() => { reading = false; });
  }
  async function readStreams(item: number | undefined) {
    const list = await streams(), rate = streamRate(list), output = newest(list)?.deviceRate;
    if (current.item !== item) return;
    noteRate(item, rate);
    device = output ? { item, rate: output } : undefined;
    if (listening() && !early(item)) await listen(item, list, rate);
  }
  // One silence check of the entry item, which records the streams of the listing readStreams made.
  async function listen(item: number | undefined, list: Stream[] | undefined, rate: number | undefined) {
    const zero = await allZero(list);
    listened = Date.now();
    const fast = fastFor(item);
    // Sound ends the fast checks, and so does their number running out, whatever they heard.
    if (fast && (zero === false || --switched!.left <= 0)) switched = undefined;
    if (zero !== true || current.item !== item || current.state !== PLAYING || !wanted || recovering) {
      silent = undefined;
      return;
    }
    say(`heard only zeros${fast ? " after the stream changed rate" : ""}: ${where(rate)}`);
    const since = silent && silent.item === item ? silent.since : listened;
    silent = { item, since };
    if (listened - since < (fast ? fastLimit : silenceLimit)) return;
    silent = undefined;
    if (listened - silenced < silenceAgain) {
      quiet = item;
      say(`silent again within ${Math.round(silenceAgain / 1000)} s of a restart, so Apple Music is not restarted again: ${where(rate)}`);
      notice = "Apple Music's audio is silent, also after a restart. Quit Peel and open it again.";
      return;
    }
    recovering = true;
    const cause: Cause = { item, position: current.position, rate };
    void call("recover", [false, "silence", cause]).catch(error => say(`the recovery after silence failed: ${message(error)}`)).finally(() => { recovering = false; });
  }

  type Stream = { index: number; sink?: number; corked?: boolean; mute?: boolean; volume?: Record<string, { value?: number }>; sample_specification?: string; properties?: Record<string, string>; deviceRate?: number };
  // Apple Music's playing streams in PipeWire (named Peel, src/atl.ts), or undefined without
  // PulseAudio's tools. Only
  // readStreams runs it, so each pactl run serves the silence watcher and the rate it reads alike.
  async function streams(): Promise<Stream[] | undefined> {
    if (!Bun.which("pactl")) return undefined;
    const list = Bun.spawn(["pactl", "-f", "json", "list", "sink-inputs"], { stdout: "pipe", stderr: "ignore" });
    let all: Stream[];
    try { all = JSON.parse(await new Response(list.stdout).text()); } catch { return undefined; }
    const playing = all.filter(stream => stream.properties?.["application.name"] === "Peel" && !stream.corked);
    // The rate of the device each stream plays on. PipeWire resamples a stream whose device runs
    // at another rate, such as one its allowed rates hold at 48 kHz.
    if (playing.length) {
      const sinks = Bun.spawn(["pactl", "-f", "json", "list", "sinks"], { stdout: "pipe", stderr: "ignore" });
      try {
        const devices: { index: number; sample_specification?: string }[] = JSON.parse(await new Response(sinks.stdout).text());
        for (const stream of playing) stream.deviceRate = rateOf(devices.find(device => device.index === stream.sink) ?? {});
      } catch {}
    }
    return playing;
  }
  const rateOf = (stream: { sample_specification?: string }) => Number(/(\d+)Hz/.exec(stream.sample_specification ?? "")?.[1]) || undefined;
  // The rate of the playing stream, from a listing of streams(). This is the one place that
  // decides which stream plays, for the silence watcher and the rate it reads alike. It takes the
  // newest stream, the one with the highest index, since PipeWire counts its indexes up. Two
  // streams are open only for a moment: when a song at another rate starts, its new stream can
  // appear while the old one is still listed, and likewise after a restart of Apple Music. The
  // newest stream is the one that plays on.
  const newest = (list: Stream[] | undefined) => list?.length ? list.reduce((newest, stream) => stream.index > newest.index ? stream : newest) : undefined;
  function streamRate(list: Stream[] | undefined): number | undefined {
    const stream = newest(list);
    return stream && rateOf(stream);
  }

  // Records half a second of each of Apple Music's playing streams at its own rate, so the recording
  // doesn't change PipeWire's rate. Answers whether every sample was zero, or undefined when it
  // can't tell, for example without PulseAudio's tools or with a stream muted on the computer.
  async function allZero(list: Stream[] | undefined): Promise<boolean | undefined> {
    if (!list?.length || !Bun.which("pacat")) return undefined;
    for (const stream of list) {
      const levels = Object.values(stream.volume ?? {}).map(channel => channel.value ?? 1);
      if (stream.mute || levels.length && levels.every(level => level === 0)) return undefined;
      const rate = rateOf(stream) ?? 48000;
      // pacat's usual latency holds back the first second or two, so it would record nothing.
      const record = Bun.spawn(["pacat", "--record", "--raw", `--monitor-stream=${stream.index}`, "--latency-msec=50", "--format=float32le", `--rate=${rate}`, "--channels=2"], { stdout: "pipe", stderr: "ignore" });
      setTimeout(() => record.kill(), 600).unref();
      const bytes = await new Response(record.stdout).arrayBuffer();
      const samples = new Float32Array(bytes, 0, Math.floor(bytes.byteLength / 4));
      if (samples.length < rate / 10) return undefined;
      if (samples.some(sample => sample !== 0)) return false;
    }
    return true;
  }

  // Apple Music applies commands a moment later. Waits until its state shows the change, for up
  // to `within` milliseconds, so the state Peel reads next is already the new one.
  async function until(done: (state: Control) => boolean, within = 3000) {
    for (const end = Date.now() + within; ; await sleep(40)) {
      await read();
      if (done(current)) return true;
      if (Date.now() > end) return false;
    }
  }

  // Sends a new queue and waits until Apple Music plays its first song: a new, valid entry at the
  // start index of its batch, or the requested song. Android reports -1 while it has no entry.
  // Apple Music asks Apple about the songs of every queue and addition before it takes them. When
  // that one request fails, it drops the songs and says so only inside the app, so the host sends
  // them again. A chosen song's queue is short, so it is sent again sooner than a full one.
  async function start(at: number, ids: string[], quick: boolean, ticket?: number) {
    const previous = current.item, id = ids[at]!;
    const started = (state: Control) => state.item !== undefined && state.item >= 0 && state.item !== previous && (state.id === id || state.item % 2 ** 32 === at);
    const waits = quick ? [againAfter, againAfter, 6000] : [10000, 10000];
    for (const [attempt, within] of waits.entries()) {
      if (attempt) say(`Apple Music did nothing with a new queue for ${seconds(waits[attempt - 1]!)}, so it gets the queue again (${attempt + 1} of ${waits.length})`);
      await control.request(`list ${at} ${ids.join(",")}`).catch(unless);
      if (await until(state => started(state) || replaced(ticket), within)) { still(ticket); return; }
    }
    throw new Error("Apple Music did not start the song.");
  }
  // A song the listener chooses while an earlier choice still starts takes its place, so the
  // earlier one ends without an error. choices numbers them.
  let choices = 0;
  class Replaced extends Error {}
  const replaced = (ticket?: number) => ticket !== undefined && ticket !== choices;
  function still(ticket?: number) { if (replaced(ticket)) throw new Replaced("The listener chose another song."); }

  // Runs a command that changes the playing entry or position, and waits for it to show. A
  // change Apple never makes is an error, so a device that moves the music away knows.
  async function step(command: string, done: (state: Control, before: Control) => boolean, failure = "Apple Music did not respond. Try again.", within = 3000) {
    await read().catch(() => {});
    const before = { ...current };
    await control.request(command).catch(unless);
    if (!await until(state => done(state, before), within)) throw new Error(failure);
  }
  // A command whose answer was lost may still have worked. The check that follows it decides.
  function unless(error: unknown) { if (!(error instanceof Uncertain)) throw error; }

  // A song only in the listener's library, such as one Apple took out of its catalog, has no
  // catalog ID, and Apple Music's Android app plays catalog songs. The catalog often still has
  // the same recording under another ID. A match needs the same title and artist, a length within
  // two seconds, and, when several remain, the same album; otherwise the song is left out. Found
  // and confirmed-missing answers are kept for the host's life. A failed search, such as one
  // Apple refused for too many requests, is asked again next time. At most four run at once.
  const matches = new Map<string, string | null>();
  const normal = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\s*[([](feat|with|remaster|bonus)[^)\]]*[)\]]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const sameArtist = (library: string, catalog: string) => {
    const a = normal(library), b = normal(catalog);
    return a.length >= 2 && b.length >= 2 && (a === b || ` ${b} `.includes(` ${a} `) || ` ${a} `.includes(` ${b} `));
  };
  let searching = 0, searchAfter = 0;
  const waiting: (() => void)[] = [];
  async function match(song: Media): Promise<string | undefined> {
    if (matches.has(song.id)) return matches.get(song.id) ?? undefined;
    if (!normal(song.name) || !normal(song.artist)) return undefined;
    if (Date.now() < searchAfter) return undefined;
    while (searching >= 4) await new Promise<void>(resolve => waiting.push(resolve));
    searching++;
    try {
      const response = await apple.request(`v1/catalog/$STOREFRONT/search?types=songs&limit=25&term=${encodeURIComponent(`${song.name} ${song.artist}`.slice(0, 200))}`);
      // More results than one page means a match or a second candidate may be on the next one,
      // so the answer is neither kept nor trusted.
      if (response.results?.songs?.next) return undefined;
      let found: any[] = (response.results?.songs?.data ?? []).filter((item: any) => normal(item.attributes?.name ?? "") === normal(song.name)
        && sameArtist(song.artist, item.attributes?.artistName ?? "")
        && (!song.duration || Math.abs((item.attributes?.durationInMillis ?? 0) / 1000 - song.duration) <= 2));
      if (found.length > 1 && song.album) found = found.filter(item => normal(item.attributes?.albumName ?? "") === normal(song.album));
      const id = found.length === 1 ? String(found[0].id) : null;
      matches.set(song.id, id);
      return id ?? undefined;
    } catch {
      // Apple refuses searches for a while after many, so the host asks none for 30 seconds.
      searchAfter = Date.now() + 30000;
      return undefined;
    }
    finally { searching--; waiting.shift()?.(); }
  }
  // Songs to match while nothing waits on them, one every half second, so a later list has them.
  const unmatched: Media[] = [];
  let matching = false;
  function matchLater(songs: Media[]) {
    for (const song of songs) if (!matches.has(song.id) && !unmatched.some(other => other.id === song.id)) unmatched.push(song);
    if (matching || !unmatched.length) return;
    matching = true;
    void (async () => {
      try {
        while (unmatched.length) {
          if (Date.now() < searchAfter) { await sleep(searchAfter - Date.now()); continue; }
          await match(unmatched.shift()!);
          await sleep(500);
        }
      } finally { matching = false; }
    })();
  }
  // A library song can keep a catalog ID that Apple's catalog no longer has. Apple Music's Android
  // app then drops the song from a queue without a word, and every later song moves up one place,
  // so the host asks the catalog first, 300 IDs at a time, and keeps the answers for its life. A
  // song the catalog lost is matched like one that never had an ID. A failed request trusts the IDs.
  // Songs the catalog had stay known for a week in catalog.json, so the first song after Peel
  // opens usually needs no catalog request. A song the catalog lost since then is dropped by Apple
  // Music, which a new queue handles as above.
  const inCatalog = new Map<string, boolean>();
  const catalogWeek = 7 * 86400000;
  const foundAt = (() => {
    try {
      const saved: Record<string, number> = JSON.parse(readFileSync(join(hiresHome, "catalog.json"), "utf8"));
      return new Map(Object.entries(saved).filter(([, at]) => typeof at === "number" && Date.now() - at < catalogWeek));
    } catch { return new Map<string, number>(); }
  })();
  for (const id of foundAt.keys()) inCatalog.set(id, true);
  let catalogSave: ReturnType<typeof setTimeout> | undefined;
  const saveCatalog = () => {
    catalogSave ??= setTimeout(() => {
      catalogSave = undefined;
      const newest = [...foundAt].sort((a, b) => b[1] - a[1]).slice(0, 20000);
      void writeJson("catalog.json", Object.fromEntries(newest)).catch(() => {});
    }, 2000);
  };
  async function checkCatalog(ids: string[]) {
    const unknown = [...new Set(ids.filter(id => /^\d+$/.test(id) && !inCatalog.has(id)))];
    await Promise.all(Array.from({ length: Math.ceil(unknown.length / 300) }, async (_, part) => {
      const asked = unknown.slice(part * 300, part * 300 + 300);
      try {
        const response = await apple.request(`v1/catalog/$STOREFRONT/songs?ids=${asked.join(",")}`);
        const found = new Set((response.data ?? []).filter((item: any) => item.attributes?.playParams).map((item: any) => String(item.id)));
        // The catalog has nearly every library song, so an answer with none of ten or more is a
        // refusal, which would leave a whole list out. It is trusted like a failed request.
        if (!found.size && asked.length >= 10) return;
        for (const id of asked) inCatalog.set(id, found.has(id));
        for (const id of found) foundAt.set(id as string, Date.now());
        if (found.size) saveCatalog();
      } catch {}
    }));
  }
  // A song that needs a match and that now says nothing waits on is left out this time and matched
  // later, so a long list starts without a search for each such song. A library song whose catalog
  // ID is gone often still plays under its second ID, which needs no search.
  // The catalog has at most `within` milliseconds to answer. Without an answer the IDs are trusted,
  // since a song the listener chose should not wait for it.
  async function playableSongs(songs: Media[], now: (at: number) => boolean = () => true, within?: number) {
    const checked = checkCatalog(songs.flatMap(song => [catalogOf(song), song.reportingId]).filter((id): id is string => !!id));
    await (within ? Promise.race([checked, sleep(within)]) : checked);
    const later: Media[] = [];
    const playable = await Promise.all(songs.map(async (song, at) => {
      const id = catalogOf(song);
      if (id && inCatalog.get(id) !== false) return song;
      if (song.reportingId && inCatalog.get(song.reportingId)) return { ...song, catalogId: song.reportingId };
      // An empty catalog ID marks a song with no playable match, so catalogOf leaves it out.
      if (!now(at) && !matches.has(song.id)) { later.push(song); return { ...song, catalogId: "" }; }
      return { ...song, catalogId: await match(song) ?? "" };
    }));
    matchLater(later);
    return playable;
  }

  // Replaces the queue with songs and plays the one at index. A song Apple's catalog lacks is left
  // out, and the next one plays instead. Returns the index in listed of the song that plays. Apple
  // gets at most windowSize songs, and the rest of a longer list waits in rest. Songs before the
  // window wait in earlier.
  // ticket is the number of the choice this list starts, when the listener chose a song.
  async function playList(listed: Media[], index: number, marks: Set<number> = new Set(), quick = false, ticket?: number) {
    const size = quick ? firstSize : windowSize, history = quick ? firstBefore : windowBefore;
    const from = Math.max(0, Math.min(index - history, listed.length - size)), to = from + size;
    // This list can give way to a later choice after Apple took its songs. What played until now
    // counts as gone, so the later choice does not find it waiting.
    for (const id of order.slice(0, position() + 1)) removed.add(id);
    const began = Date.now(), steps: string[] = [];
    let mark = began;
    const took = (what: string) => { steps.push(`${what} ${seconds(Date.now() - mark)}`); mark = Date.now(); };
    const songs = await playableSongs(listed.slice(from, to), at => from + at === index, quick ? 1500 : undefined);
    still(ticket);
    took("catalog");
    let playable = songs.map((song, at) => ({ song, at: from + at, id: catalogOf(song) })).filter(entry => entry.id);
    if (!playable.length) {
      if (to < listed.length) return playList(listed, to, marks, quick, ticket);
      throw new Error("Apple's catalog no longer has these songs, so hi-res cannot play them.");
    }
    let first = playable.findIndex(entry => entry.at >= index);
    if (first < 0) first = playable.length - 1;
    await start(first, playable.map(entry => entry.id!), quick, ticket);
    took(`switch to ${playable.length} songs`);
    // Apple dropped a song before the chosen one that the catalog check let through, so its entry
    // at first is a later song. The list starts again at the chosen song, without the songs before.
    let before: Media[] = listed.slice(0, from);
    if (current.id && current.id !== playable[first]!.id) {
      before = [...before, ...playable.slice(0, first).map(entry => entry.song)];
      playable = playable.slice(first); first = 0;
      await start(0, playable.map(entry => entry.id!), quick, ticket);
    }
    // A new queue usually starts by itself, but not always after a pause.
    const running = (state: Control) => state.state === PLAYING || state.state === BUFFERING || state.state === CONNECTING;
    const begin = () => step("play", state => running(state) || replaced(ticket), "Apple Music did not start the song.");
    if (!running(current)) await (quick ? begin().catch(begin) : begin());
    still(ticket);
    took("play");
    starting = { item: current.item!, until: Date.now() + 10000 };
    timing = { start: began, steps };
    // The rest of a short first list waits until the song plays, so adding it does not slow the start.
    holdParts = quick && to < listed.length ? Date.now() + 10000 : 0;
    const base = current.item! - first;
    order = playable.map((_, at) => base + at);
    playable.forEach((entry, at) => entries.set(base + at, { queueId: base + at, song: entry.song, added: marks.has(entry.at) }));
    sent.clear(); removed.clear(); planned.clear();
    sent.set(batchOf(base), playable.map(entry => ({ song: entry.song, added: marks.has(entry.at) })));
    rest = listed.slice(to).map((song, at) => ({ song, added: marks.has(to + at), at: to + at }));
    if (shuffle) { mix(rest); unmixed(); }
    earlier = before.map((song, at) => ({ song, added: false, at })); round.clear(); again.clear();
    extendAfter = 0; part = undefined;
    await sync();
    return playable[first]!.at;
  }

  // The songs Apple has queued after the playing one, also those its answer does not list yet.
  const upcoming = () => order.length - position() - 1 + hidden().length;
  // Entries the host sent that Apple's answer does not list, in the order they were sent: those
  // beyond its 101 entries, also ones an added song pushed back out of them.
  // With shuffle on, they come in the order the host knows of them, the ones Apple listed right
  // after the last entry in order first.
  function hidden() {
    const listed = new Set(order), ids: number[] = [];
    for (const [batch, songs] of sent) songs.forEach((_, index) => { const id = batch * 2 ** 32 + index; if (!listed.has(id) && !removed.has(id)) ids.push(id); });
    if (shuffle && groups.length) return arrange(ids, order.at(-1));
    return planned.size ? ids.sort((a, b) => (planned.get(a) ?? Infinity) - (planned.get(b) ?? Infinity) || 0) : ids;
  }
  // The place of each entry the host knew after its last change to the queue. Songs added in the
  // middle push others out of Apple's answer, and these keep their order here.
  const planned = new Map<number, number>();
  const plan = (ids: number[]) => { planned.clear(); ids.forEach((id, at) => planned.set(id, at)); };
  const mix = (list: Listed[]) => { for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j]!, list[i]!]; } };

  // Sends the next part of rest to the end of Apple's queue. Apple names the part in a new batch,
  // found in its queue afterwards by its songs. A part Apple ignored is sent again after a while,
  // unless it shows up then. Apple's queue that ended meanwhile starts again with the rest.
  let extending = false, extendAfter = 0, holdParts = 0;
  // How long each step of the last chosen song took, until its first sound.
  let timing: { start: number; steps: string[] } | undefined;
  let part: { after: number; songs: Listed[]; sends: number } | undefined;

  // With repeat all, the songs in earlier follow the last song, a few at a time and only shortly
  // before they play, since the listener may turn repeat off again. When it is turned off while
  // they play, the list goes on to its end, so the songs Apple was sent first follow once more.
  const roundSize = Math.min(partSize, 20);
  const inRound = (id?: number) => id !== undefined && round.has(batchOf(id));
  const roundDue = () => !!order.length && upcoming() <= 2
    && (earlier.length ? repeat === 2 || repeat === 0 && inRound([...order, ...hidden()].at(-1)) : repeat === 0 && inRound(current.item) && inRound([...order, ...hidden()].at(-1)));
  function takeRound(): Listed[] {
    if (earlier.length) return earlier.splice(0, roundSize).map(entry => ({ ...entry, round: true }));
    const ids = [...order, ...hidden()];
    return ids.slice(0, ids.findIndex(inRound)).map((id, at) => ({ song: songOf(id), added: false, at, again: true }));
  }
  // Repeat went off before any of them played, so they come out of Apple's queue again.
  async function dropRound() {
    if (inRound(current.item)) return;
    const ids = [...order, ...hidden()].filter(inRound), waiting = rest.filter(entry => entry.round);
    if (part?.songs.some(entry => entry.round)) { expectLate(part.songs.map(entry => catalogOf(entry.song)!), part.after, part.sends); part = undefined; }
    earlier = [...[...ids.map(songOf), ...waiting.map(entry => entry.song)].map((song, at) => ({ song, added: false, at })), ...earlier];
    rest = rest.filter(entry => !entry.round);
    for (const id of ids) removed.add(id);
    forget(ids);
    for (const id of ids) await control.request(`remove ${id}`).catch(unless);
  }

  async function extend() {
    if (!rest.length && roundDue()) rest = takeRound();
    if (!rest.length || upcoming() >= partAt || !order.length && !wanted) return;
    if (wanted && (!order.length || upcoming() === 0 && stopped(current))) {
      const list = rest, played = [...earlier, ...[...order, ...hidden()].map((id, at) => ({ song: songOf(id), added: false, at }))];
      rest = [];
      await playList(list.map(entry => entry.song), 0, new Set(list.flatMap((entry, at) => entry.added ? [at] : [])));
      earlier = [...played, ...earlier];
      return;
    }
    const adopt = () => {
      if (!part) return false;
      const ids = part.songs.map(entry => catalogOf(entry.song));
      const batch = [...new Set(order.map(batchOf))].find(batch => batch > part!.after && !sent.has(batch) && !dropped.has(batch) && (() => {
        const listed = order.filter(id => batchOf(id) === batch);
        const same = listed.filter(id => entries.get(id)?.song.catalogId === ids[id % 2 ** 32]).length;
        return same * 2 >= listed.length;
      })());
      if (batch === undefined) return false;
      sent.set(batch, part.songs.map(entry => ({ song: entry.song, added: entry.added })));
      if (part.songs.some(entry => entry.round)) round.add(batch);
      if (part.songs.some(entry => entry.again)) again.add(batch);
      for (const id of order) if (batchOf(id) === batch) entries.set(id, { queueId: id, ...sent.get(batch)![id % 2 ** 32]! });
      rest = rest.filter(entry => !part!.songs.includes(entry));
      if (part.sends > 1) expectLate(ids as string[], part.after, part.sends - 1);
      part = undefined;
      return true;
    };
    await sync();
    if (adopt()) return;
    if (!part) {
      const next = rest.slice(0, partSize), songs = await playableSongs(next.map(entry => entry.song));
      const playable = next.map((entry, at) => ({ ...entry, song: songs[at]! })).filter(entry => catalogOf(entry.song));
      if (!playable.length) { rest = rest.slice(next.length); return; }
      // Songs left out of a part are gone from rest with it.
      rest = [...playable, ...rest.slice(next.length)];
      part = { after: Math.max(...sent.keys(), ...order.map(batchOf)), songs: playable, sends: 0 };
    }
    if (part.sends++) say(`Apple Music did nothing with the next ${part.songs.length} songs of the list, so it gets them again`);
    await control.request(`add end ${part.songs.map(entry => catalogOf(entry.song)).join(",")}`).catch(unless);
    for (const end = Date.now() + 5000; Date.now() < end; await sleep(100)) {
      await sync();
      if (adopt()) return;
    }
    // With only a few songs left, the next try comes sooner.
    extendAfter = Date.now() + (upcoming() > firstSize ? 30000 : 5000);
  }

  // An addition sent again can still arrive a second time, when Apple's answer to the first request
  // was only late. after is the last batch before it was sent, and left how many may still come.
  let late: { ids: string[]; after: number; left: number; until: number }[] = [];
  const expectLate = (ids: string[], after: number, left: number) => { late.push({ ids, after, left, until: Date.now() + 60000 }); };
  const reported = (id: number) => entries.get(id)?.song.catalogId;
  // A batch Apple lists that the host did not take yet. Apple lists one in dropped until it has
  // removed its songs.
  const dropped = new Set<number>();
  const newBatches = (after: number) => [...new Set(order.map(batchOf))].filter(batch => batch > after && !sent.has(batch) && !dropped.has(batch));
  const entriesOf = (batch: number) => order.filter(id => batchOf(id) === batch);
  const lateBatch = ({ ids, after }: { ids: string[]; after: number }) => newBatches(after).find(batch => entriesOf(batch).every(id => reported(id) === ids[id % 2 ** 32]));
  // Takes the songs of a late addition out again, unless one of them plays already.
  async function dropLate() {
    await sync();
    for (const entry of late) {
      const batch = lateBatch(entry);
      if (batch === undefined) continue;
      entry.left--; dropped.add(batch);
      say(`an addition arrived twice, so its ${entry.ids.length === 1 ? "second copy goes" : `${entry.ids.length} second copies go`}`);
      for (const id of entry.ids.map((_, at) => batch * 2 ** 32 + at)) {
        if (id === current.item) continue;
        removed.add(id); forget([id]);
        await control.request(`remove ${id}`).catch(unless);
      }
    }
    late = late.filter(entry => entry.left > 0 && Date.now() < entry.until);
  }

  // Sends songs to the place after the playing one, and again while Apple Music does nothing with
  // them. Returns their entries once its queue shows them. Songs it left out are missing there.
  async function place(songs: Media[]): Promise<number[]> {
    const ids = songs.map(song => catalogOf(song)!), after = Math.max(-1, ...sent.keys(), ...order.map(batchOf));
    const waits = [againAfter, againAfter, againAfter];
    for (const [attempt, within] of waits.entries()) {
      if (attempt) say(`Apple Music did nothing with ${ids.length === 1 ? "an added song" : `${ids.length} added songs`} for ${seconds(within)}, so it gets ${ids.length === 1 ? "it" : "them"} again (${attempt + 1} of ${waits.length})`);
      await control.request(`add next ${ids.join(",")}`).catch(unless);
      for (const until = Date.now() + within; ; await sleep(60)) {
        await sync();
        const batch = arrived(ids, after);
        if (batch !== undefined) {
          if (attempt) expectLate(ids, after, attempt);
          return adoptAdded(batch, songs);
        }
        if (Date.now() > until) break;
      }
    }
    expectLate(ids, after, waits.length);
    return [];
  }
  // The batch with these songs. Apple may name a song by an equivalent catalog ID, so a batch of
  // the same size counts too, unless a part of the list or a late addition is still on its way.
  function arrived(ids: string[], after: number) {
    const batches = newBatches(after);
    return batches.find(batch => { const listed = entriesOf(batch); return listed.filter(id => ids.includes(reported(id) ?? "")).length * 2 >= listed.length; })
      ?? (part || late.length ? undefined : batches.find(batch => entriesOf(batch).length === ids.length));
  }
  function adoptAdded(batch: number, songs: Media[]) {
    const listed = entriesOf(batch);
    // Apple's answer ended within the batch, so the songs after it are there too.
    const cut = answered >= viewSize && order.at(-1) === listed.at(-1);
    let from = 0;
    const taken = cut || listed.length >= songs.length ? songs : listed.map(id => {
      const at = songs.findIndex((song, index) => index >= from && catalogOf(song) === reported(id));
      if (at >= 0) from = at + 1;
      return at >= 0 ? songs[at]! : entries.get(id)!.song;
    });
    sent.set(batch, taken.map(song => ({ song, added: true })));
    for (const id of listed) if (taken[id % 2 ** 32]) entries.set(id, { queueId: id, song: taken[id % 2 ** 32]!, added: true });
    return taken.map((_, at) => batch * 2 ** 32 + at);
  }

  // Adds songs after the playing one (next) or after the songs added before. Succeeds only once
  // Apple's queue has every song.
  async function insert(songs: Media[], next: boolean) {
    const playable = (await playableSongs(songs, undefined, 1500)).filter(catalogOf);
    if (!playable.length) throw new Error(`Apple's catalog no longer has ${songs.length === 1 ? "this song" : "these songs"}, so hi-res cannot queue ${songs.length === 1 ? "it" : "them"}.`);
    const upcomingIds = () => { const ids = [...order, ...hidden()]; return ids.slice(ids.indexOf(current.item!) + 1); };
    const isAdded = (id: number) => !!known(id)?.added;
    let earlier: number[] = [];
    if (!next) {
      const ids = upcomingIds(), end = ids.findIndex(id => !isAdded(id));
      earlier = end < 0 ? ids : ids.slice(0, end);
      // Songs added before that Apple was not sent yet, as after a jump, come first. The new ones
      // follow them in the part of the list that is still to be sent.
      const behind = rest.findIndex(entry => !entry.added), waiting = behind < 0 ? rest.length : behind;
      if (end < 0 && waiting && !shuffle && waiting >= (part?.songs.length ?? 0)) {
        const from = rest[waiting - 1]!.at, to = rest[waiting]?.at ?? from + 1;
        rest.splice(waiting, 0, ...playable.map((song, index) => ({ song, added: true, at: from + (to - from) * (index + 1) / (playable.length + 1) })));
        return;
      }
    }
    // Apple takes a limited number of songs at once. Each part goes right after the playing song,
    // so the last part is sent first.
    let fresh: number[] = [];
    for (let end = playable.length; end > 0; end -= partSize) {
      const before = [...order, ...hidden()], part = await place(playable.slice(Math.max(0, end - partSize), end));
      if (!part.length) break;
      fresh = [...part, ...fresh];
      if (!shuffle) plan(before.toSpliced(before.indexOf(current.item!) + 1, 0, ...part));
    }
    // Play later: the new songs belong behind the songs added before them. The fewer ones move.
    if (earlier.length && fresh.length) {
      const move = async (id: number, beside: number, after: boolean) => {
        unlink(id);
        await control.request(`move ${id} ${beside} ${after ? 1 : 2}`).catch(unless);
        // Behind the last entry Apple lists, the moved one is not listed any more.
        await syncUntil(() => { const at = order.indexOf(beside); return after ? at < 0 || at === order.length - 1 ? !order.includes(id) : order.indexOf(id) === at + 1
          // In front of an entry, the moved one can push that entry out of what Apple lists and be the last one there.
          : at < 0 ? !order.includes(id) || order.at(-1) === id : order.indexOf(id) === at - 1; }, "Apple Music did not move the added songs.");
      };
      if (fresh.length <= earlier.length) { let last = earlier.at(-1)!; for (const id of fresh) { await move(id, last, true); last = id; } }
      else for (const id of earlier) await move(id, fresh[0]!, false);
      const moved = new Set([...earlier, ...fresh]), ids = [...order, ...hidden()].filter(id => !moved.has(id));
      if (!shuffle) plan(ids.toSpliced(ids.indexOf(current.item!) + 1, 0, ...earlier, ...fresh));
    }
    if (fresh.length < playable.length) {
      throw new Error(fresh.length ? `Apple Music queued ${fresh.length} of ${playable.length} songs. Try again for the rest.`
        : `Apple Music did not take ${playable.length === 1 ? "the song" : "the songs"} after three tries. Check the network, then try again.`);
    }
  }

  // Every entry in order has a song. One Apple added by itself and the host never saw gets a
  // placeholder until the next read of the queue.
  const known = (id: number) => entries.get(id) ?? sent.get(batchOf(id))?.[id % 2 ** 32];
  const songOf = (id: number): Media => known(id)?.song ?? { id: "", type: "songs", name: "", artist: "", album: "", duration: 0 };
  const position = () => {
    if (finished) { const at = [...order, ...hidden()].indexOf(finished.item); if (at >= 0) return at; }
    return Math.max(0, order.indexOf(current.item ?? -1));
  };
  // The whole queue: Apple's entries the host knows, the sent entries Apple does not list yet,
  // and the songs not sent yet. Queue indexes count in this list.
  function whole() {
    const ids = [...order, ...hidden()];
    return [...ids.map(id => ({ id, song: songOf(id), added: !!known(id)?.added })), ...rest.map(entry => ({ id: undefined, song: entry.song, added: entry.added }))];
  }
  // The whole list in its own order, also with the songs in earlier, and the place in it of an entry
  // of whole(). The songs repeat all sent behind the last one are its start. Of the songs that
  // follow once more after those, only the copy that is still to play counts.
  function full() {
    const list = [...[...order, ...hidden()].map(id => ({ id: id as number | undefined, song: songOf(id), added: !!known(id)?.added, round: inRound(id), again: again.has(batchOf(id)) })),
      ...rest.map(({ song, added, round = false, again = false }) => ({ id: undefined, song, added, round, again }))];
    // A song the listener added belongs with the one before it.
    const parts: { once: typeof list; start: typeof list; again: typeof list } = { once: [], start: [], again: [] };
    let part: keyof typeof parts = "once";
    const kinds = list.map(entry => { part = entry.round ? "start" : entry.again ? "again" : part; parts[part].push(entry); return part; }), playing = kinds[position()];
    const before = earlier.map(({ song }) => ({ id: undefined, song, added: false, round: false, again: false }));
    const all = !list.length ? [] : [...parts.start, ...before, ...parts.again.length && playing !== "once" ? parts.again : parts.once];
    return { all, place: (index: number) => Math.max(0, all.indexOf(list[index]!)) };
  }
  // Starts the whole list again at one of its songs. Paused music stays paused, without a sound.
  async function reopen(all: { song: Media; added: boolean }[], index: number) {
    const playing = wanted, ticket = choices;
    try {
      if (!playing) { muted = true; await control.request("volume 0"); }
      await playList(all.map(entry => entry.song), index, new Set(all.flatMap((entry, at) => entry.added ? [at] : [])), true, ticket);
      if (!playing) { await step("pause", stopped); await unmute(); }
    } catch (error) {
      if (error instanceof Replaced) return;
      if (!playing) await silence();
      throw error;
    }
  }
  const songAt = (index: number) => index < order.length ? entries.get(order[index]!)?.song : whole()[index]?.song;
  const check = (index: number, expected?: string) => {
    if (expected && songAt(index)?.id !== expected) throw new Error("The queue changed in another Peel. Try again.");
  };

  function revision() {
    let hash = 0x811c9dc5;
    const add = (text: string) => { for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193); } };
    add(String(position()));
    for (const id of order) add(`|${id}${entries.get(id)?.added ? "+" : ""}`);
    add(`|${hidden().length}|${rest.length}`);
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  // A library song is rated by its library ID, a catalog song by its catalog ID.
  const ratingPath = (song?: Media) => song && /^i\.\w+$/.test(song.id) ? `v1/me/ratings/library-songs/${song.id}` : song && catalogOf(song) ? `v1/me/ratings/songs/${catalogOf(song)}` : "";
  async function readRating(song?: Media) {
    const path = ratingPath(song);
    if (!path) return 0;
    const at = path.lastIndexOf("/");
    try { return (await apple.request(`${path.slice(0, at)}?ids=${path.slice(at + 1)}`)).data?.[0]?.attributes?.value ?? 0; }
    catch { return undefined; }
  }
  const playingSong = () => known((finished?.shown ?? current).item ?? -1)?.song;
  // Apple Music can play a song Peel did not queue, such as one a host before this one queued
  // before it restarted. sync knows only its title. Each such song is looked up in the catalog
  // once, for its cover and heart, and the result fills every placeholder of it, also later ones.
  // A failed lookup of a song is tried again after 30 seconds.
  const looked = new Map<string, { song?: Media; pending?: boolean; failed?: number }>();
  const fill = (id: string, song: Media) => {
    for (const known of entries.values()) if (known.unknown && known.song.id === id) { known.song = song; known.unknown = false; }
  };
  function lookUp() {
    const entry = entries.get(current.item ?? -1), id = entry?.song.id;
    if (!entry?.unknown || !id || !/^\d+$/.test(id)) return;
    const known = looked.get(id);
    if (known?.song) return fill(id, known.song);
    if (known?.pending || known?.failed && Date.now() - known.failed < 30000) return;
    const lookup: { song?: Media; pending?: boolean; failed?: number } = { pending: true };
    looked.delete(id); looked.set(id, lookup);
    // Keeps the newest 200 songs.
    for (const old of looked.keys()) { if (looked.size <= 200) break; looked.delete(old); }
    void apple.request(`v1/catalog/$STOREFRONT/songs/${encodeURIComponent(id)}`)
      .then(response => {
        const item = response.data?.[0];
        if (!item) { lookup.failed = Date.now(); return; }
        lookup.song = media(item);
        fill(id, lookup.song);
      })
      .catch(() => { lookup.failed = Date.now(); })
      .finally(() => { lookup.pending = false; });
  }
  async function checkRating() {
    const song = playingSong();
    if (!song) return;
    rated = { id: song.id, value: rated.id === song.id ? rated.value : undefined, checked: Date.now() };
    const value = await readRating(song);
    if (playingSong()?.id === song.id && value !== undefined) rated = { id: song.id, value, checked: Date.now() };
  }

  // The playing song's own rate, from the audio track Apple Music plays it on, and the rate its
  // device in PipeWire runs at (or its stream's, while the device's is unknown), read by the
  // silence watcher.
  function rates(): Pick<Playback, "sampleRate" | "outputRate"> {
    const song = current.rateItem === current.item ? current.songRate : undefined;
    const output = deviceRate() ?? knownRate();
    return { ...song ? { sampleRate: song } : {}, ...output ? { outputRate: output } : {} };
  }

  function playback(): Playback {
    if (current.title) lookUp();
    // After the last song, Peel shows it at its end instead of the entry Apple went back to.
    const shown = finished?.shown ?? current;
    const song = playingSong();
    const playing = !finished && (current.state === PLAYING || wanted && (current.state === BUFFERING || current.state === CONNECTING));
    if (song && Date.now() - rated.checked > (rated.id !== song.id || rated.value === undefined ? 3000 : 30000)) void checkRating();
    return {
      state: playing ? "playing" : shown.item !== undefined && shown.title ? "paused" : "stopped",
      nowPlaying: shown.title ? {
        name: shown.title, artistName: shown.artist, albumName: shown.album,
        artwork: { url: song?.artwork }, playParams: { id: song?.id ?? shown.id, catalogId: shown.id },
        inFavorites: song && rated.id === song.id && rated.value !== undefined ? rated.value === 1 : undefined,
      } : null,
      time: { currentTime: (shown.position ?? 0) / 1000, duration: (shown.duration ?? 0) / 1000 },
      volume, repeatMode: repeats[repeat] ?? "none", shuffleMode: shuffle, queueRevision: revision(),
      ...shown.title ? rates() : {},
      ...(notice ? { error: notice } : current.error ? { error: current.error } : note && Date.now() <= note.until ? { error: note.text } : {}),
    };
  }

  // Apple mixes the songs after the playing one when shuffle turns on, and restores their order
  // when it turns off. The new order shows in its queue a moment later.
  // Songs of a long list not sent yet are mixed and put back here, in the same way.
  async function setShuffle(enabled: boolean) {
    if (enabled !== shuffle) { if (enabled) mix(rest); else rest.sort((a, b) => a.at - b.at); }
    if (enabled && !shuffle) { shuffle = true; unmixed(); }
    shuffle = enabled;
    const before = order.join();
    await control.request(`shuffle ${enabled ? 1 : 0}`);
    if (order.length - position() > 2) await syncUntil(() => order.join() !== before, "Apple Music did not change shuffle.").catch(() => {});
  }

  const setVolume = async (value: number) => {
    volume = Math.min(1, Math.max(0, value));
    await control.request(`volume ${volume}`);
    muted = false;
    await writeJson("volume.json", { volume });
  };

  // Android's volume is at 0 while muted, and volume keeps the listener's own level for later.
  let muted = false;
  async function unmute() { await control.request(`volume ${volume}`); muted = false; }
  // Stops what plays after a failed command. Without a confirmed pause or stop, Android stays
  // muted until the next playback command succeeds.
  async function silence() {
    wanted = false;
    for (const command of ["pause", "stop"]) {
      try {
        await step(command, stopped);
        if (muted) await unmute().catch(error => say(`could not turn the volume back on after a failed import: ${message(error)}`));
        return;
      } catch (error) { say(`could not ${command} after a failed import: ${message(error)}`); }
    }
    muted = true;
    await control.request("volume 0").catch(error => say(`could not turn the volume off after a failed import: ${message(error)}`));
    notice = "Hi-res playback could not confirm that it stopped, so its volume is off until you play again.";
  }

  // Moves within the playing song to target milliseconds, and waits until Apple Music shows it.
  const seekTo = (target: number, within = 3000) => step(`seek ${target}`, state => Math.abs((state.position ?? 0) - target) < 1500, `Apple Music did not move to ${clock(target)}.`, within);

  // Takes over a queue from another device. A paused queue starts silent, seeks, and pauses, and
  // its volume returns only once Android confirms the pause. A failed import leaves this device
  // silent: paused, or muted when even the pause can't be confirmed.
  // A recovery continues the same queue after a restart of Apple Music. Once Apple Music confirmed
  // the right song plays, a later step that fails does not pause it. Each later step then runs on
  // its own, so one that fails does not keep the others from running, and the answer names each
  // step that failed. Apple Music can take longer to seek right after a restart, so the seek gets
  // more time then.
  async function restore({ items = [], position: start = 0, added = [], time = 0, playing = false, repeatMode = "none", shuffleMode = false }: Saved = {}, recovery = false): Promise<string[] | undefined> {
    wanted = false;
    if (!items.length) { await control.request("stop"); return; }
    let selected: number;
    try {
      if (!playing) { muted = true; await control.request("volume 0"); }
      // The queue arrives in its played order. Shuffle is applied afterwards, as it was there.
      if (shuffle) { shuffle = false; await control.request("shuffle 0"); }
      selected = await playList(items, start, new Set(added));
    } catch (error) {
      await silence();
      throw error;
    }
    // The saved time belongs to the song that played there. A song played in its place starts at 0.
    const target = time > 1 && selected === start ? Math.round(time * 1000) : undefined;
    if (recovery) return await continueAfterRestart(target, repeatMode, shuffleMode);
    try {
      if (target !== undefined) await seekTo(target);
      repeat = Math.max(0, repeats.indexOf(repeatMode)); await control.request(`repeat ${repeat}`);
      if (shuffleMode) await setShuffle(true);
      if (!playing) await step("pause", stopped);
      if (muted) await unmute();
      wanted = playing;
    } catch (error) {
      await silence();
      throw error;
    }
  }

  // The steps of a recovery after the right song plays again. Each failed step logs why and adds
  // what the listener needs to know to the answer. Peel then shows repeat and shuffle as Apple
  // Music has them where the host can know it, and the answer says where it cannot.
  async function continueAfterRestart(target: number | undefined, repeatMode: (typeof repeats)[number], shuffleMode: boolean) {
    const problems: string[] = [];
    const failed = (what: string, error: unknown, problem: string) => { say(`could not ${what} after the restart: ${message(error)}`); problems.push(problem); };
    if (target !== undefined) await seekTo(target, 8000).catch(error => failed(`move to ${clock(target)}`, error, `Apple Music did not move to ${clock(target)}`));
    // Apple Music does not tell its repeat mode, so after a failed repeat command the host cannot
    // know it. Peel keeps showing the listener's mode, and the next change of repeat sets Apple
    // Music's mode again.
    repeat = Math.max(0, repeats.indexOf(repeatMode));
    const labels = { none: "off", one: "one song", all: "all songs" } as const;
    await control.request(`repeat ${repeat}`).catch(error => failed("set repeat", error,
      `Apple Music did not set repeat to ${labels[repeats[repeat]!]}, so it may repeat differently from what Peel shows until you change repeat`));
    if (shuffleMode) {
      // restore turned shuffle off before the list, so Apple Music plays the queue in the order
      // it had. Without a confirmed shuffle, the host turns it off once more, so Peel shows it off
      // as Apple Music has it. The songs then stay in the order they were shuffled into.
      await setShuffle(true).catch(async error => {
        shuffle = false; rest.sort((a, b) => a.at - b.at);
        const off = await control.request("shuffle 0").then(() => true, () => false);
        failed("turn shuffle on", error, off
          ? "Apple Music did not turn shuffle on again, so shuffle is off and the songs stay in their shuffled order"
          : "Apple Music did not turn shuffle on again. Peel shows shuffle off, but cannot tell whether Apple Music shuffles. Turn shuffle on or off to set it");
        await sync().catch(() => {});
      });
    }
    if (muted) await unmute().catch(error => failed("turn the volume back on", error, "Android's volume stayed off. Change the volume to turn it on"));
    wanted = true;
    return problems.length ? problems : undefined;
  }

  const methods: Record<string, (...args: any[]) => unknown> = {
    tokens: () => { throw new Error("The hi-res player has no Apple sign-in."); },
    failed: (text: string) => { notice = text; },
    quality: () => "lossless",
    // Only a confirmed pause counts, not a song that is still buffering, so a device that moves
    // the music away never resumes while this one starts after all.
    pause: async () => { wanted = false; await step("pause", stopped); },
    stop: async () => { wanted = false; await step("stop", stopped); },
    resume: async () => { wanted = true; notice = undefined; await step("play", state => state.state === PLAYING || state.state === BUFFERING); },
    toggle: async () => {
      await read().catch(() => {});
      const playing = current.state === PLAYING || current.state === BUFFERING;
      wanted = !playing;
      await step(playing ? "pause" : "play", state => playing ? stopped(state) : state.state === PLAYING || state.state === BUFFERING);
    },
    // Nothing comes after the last song once it ended.
    next: async () => {
      if (finished) return;
      // Apple would go back to the first song it was sent, which is not the first of the list.
      if (repeat === 2 && earlier.length && order.length && !upcoming()) { const { all, place } = full(); return reopen(all, (place(position()) + 1) % all.length); }
      await step("next", (state, before) => state.item !== before.item);
    },
    // Previous restarts a song that played for a few seconds, so a position back at the start counts too.
    // After the last song, it plays that song again. Before the first song Apple was sent, the list
    // starts again at the song before it.
    previous: async () => {
      if (!finished && earlier.length && order.length) {
        await read().catch(() => {});
        if (position() === 0 && (current.position ?? 0) < 3000) {
          // The nearest one Apple can play. One without a catalog ID is looked up only right before.
          const { all, place } = full(), end = place(0), from = Math.max(0, end - 20);
          const songs = await playableSongs(all.slice(from, end).map(entry => entry.song), at => from + at === end - 1, 1500);
          const at = songs.findLastIndex(song => catalogOf(song));
          if (at >= 0) return reopen(all, from + at);
        }
      }
      if (!finished) return step("previous", (state, before) => state.item !== before.item || (state.position ?? 0) < 2000);
      const target = finished.item;
      wanted = true; finished = undefined;
      await step(`skip ${target}`, state => state.item === target);
    },
    seek: async (time: number) => {
      if (finished) return;
      const target = Math.max(0, Math.round(time * 1000));
      return step(`seek ${target}`, state => Math.abs((state.position ?? 0) - target) < 1500);
    },
    volume: setVolume,
    shuffle: (enabled: boolean) => setShuffle(!!enabled),
    toggleShuffle: () => setShuffle(!shuffle),
    toggleRepeat: async () => { repeat = (repeat + 1) % 3; await control.request(`repeat ${repeat}`); if (repeat === 0) await dropRound(); },
    // A song inside its collection. Songs added and not heard yet stay queued after it.
    play: async (items: Media[], index = 0, ticket?: number) => {
      if (replaced(ticket)) return;
      wanted = true; notice = undefined;
      const at = position(), waiting = whole().slice(at + 1).filter(entry => entry.added).map(entry => entry.song);
      let playing: number;
      try { playing = await playList(items, index, new Set(), true, ticket); }
      catch (error) { if (error instanceof Replaced) return; throw error; }
      if (playing !== index && items[index]) notice = `Hi-res cannot play "${items[index]!.name}", because Apple's catalog no longer has it or did not answer. The next song plays.`;
      // The new songs play either way, so a song that could not be queued again is only reported.
      if (waiting.length) await insert(waiting, true).catch(error => { notice = error instanceof Error ? error.message : String(error); });
    },
    // Songs added while nothing is queued, also after the last song ended, start playing.
    enqueue: async (items: Media[], next: boolean, last = false) => {
      if (finished || !order.length || current.item === undefined) {
        wanted = true;
        await playList(items, 0, new Set(items.map((_, at) => at).slice(1)), true);
        return;
      }
      // The next songs of a station go behind everything as a part of the list that plays.
      if (last) { const at = Math.max(0, ...rest.map(entry => entry.at + 1)); rest.push(...items.map((song, index) => ({ song, added: false, at: at + index }))); return; }
      await insert(items, next);
    },
    move: async (from: number, to: number, expected?: string, target?: string) => {
      check(from, expected); check(to, target);
      if (Math.max(from, to) >= order.length) throw new Error("Only the songs Apple Music lists next can be moved.");
      const at = position();
      if (Math.min(from, to) <= at) return;
      const id = order[from]!, beside = order[to]!, after = to > from;
      unlink(id);
      await control.request(`move ${id} ${beside} ${after ? 1 : 2}`).catch(unless);
      await syncUntil(() => order.indexOf(id) === order.indexOf(beside) + (after ? 1 : -1), "Apple Music did not move the song.");
      if (!shuffle) plan([...order, ...hidden()]);
    },
    remove: async (index: number, expected?: string) => {
      check(index, expected);
      if (index <= position()) return;
      const list = whole(), id = list[index]?.id;
      if (id === undefined) { rest.splice(index - (list.length - rest.length), 1); return; }
      // The entry counts as removed at once, so a read of Apple's queue meanwhile does not take it
      // for one Apple played. When Apple does not remove it, it counts again.
      removed.add(id); forget([id]);
      try {
        await control.request(`remove ${id}`).catch(unless);
        await syncUntil(() => !order.includes(id), "Apple Music did not remove the song.");
      } catch (error) { removed.delete(id); throw error; }
    },
    // A song Apple has queued plays from its queue. One not sent yet starts a new window there.
    // The Queue view names the song and counts as queue does. Without a name, as after several quick
    // presses of Next or Previous, the index counts in the whole list, as position does.
    jump: async (index: number, expected?: string) => {
      const { all, place } = full();
      if (expected !== undefined) { check(index, expected); index = place(index); }
      if (!all[index]) return;
      wanted = true;
      const target = all[index]!.id;
      if (target === undefined) {
        await playList(all.map(entry => entry.song), index, new Set(all.flatMap((entry, at) => entry.added ? [at] : [])), true);
        return;
      }
      await step(`skip ${target}`, state => state.item === target);
    },
    queue: () => ({ position: position(), items: whole().map((entry, index) => ({ ...describe(entry.song), added: index > position() && entry.added })) }),
    added: (offset = 0, limit = 100) => {
      const at = position(), list = whole().map((entry, index) => ({ ...entry, index })).filter(({ added, index }) => index > at && added);
      return { more: offset + limit < list.length, items: list.slice(offset, offset + limit).map(({ song, index }) => ({ ...describe(song), queueIndex: index })) };
    },
    position: () => { const { all, place } = full(); return { position: place(position()), total: all.length }; },
    exportPlayback: () => {
      const { all, place } = full(), at = place(position());
      return {
        items: all.map(entry => entry.song), position: at,
        added: all.flatMap((entry, index) => index > at && entry.added ? [index] : []),
        time: ((finished?.shown ?? current).position ?? 0) / 1000, playing: !finished && current.state === PLAYING, repeatMode: repeats[repeat], shuffleMode: shuffle,
      };
    },
    importPlayback: (saved: Saved = {}) => restore(saved),
    // Restarts Apple Music and continues the queue where it stalled or went silent, or pauses
    // after a second stall. watchStall and the silence check in listen run it, and say which with
    // reason. A listener who paused meanwhile keeps the pause. A restart after silence says so in
    // a note, and so does a recovery whose song plays again after a step failed. A recovery that
    // failed says so in a notice.
    // A command sent while the song stalled or played silent runs first. When another entry plays
    // then, or the stalled one plays or moved on, or the silent one stopped, the recovery has no
    // cause any more and does nothing, so it neither restarts Apple Music nor pauses a song that
    // started fine. A stall it skips does not count toward the pause after a second stall.
    recover: async (again: boolean, reason: "silence" | "stall", seen: Cause) => {
      const rate = seen.rate, what = reason === "stall" ? "a stall" : reason;
      if (!wanted) { say(`no restart after ${what}, since the music was paused meanwhile: ${where(rate)}`); return; }
      await read().catch(() => {});
      const still = current.item === seen.item && (reason === "stall" ? current.state === BUFFERING && current.position === seen.position : current.state === PLAYING);
      if (!still) {
        // A song seen playing since allows the next recovery already.
        if (reason === "stall" && recovered) recovered = again;
        say(`no restart after ${what}, since the music changed meanwhile: ${where(rate)}`);
        return;
      }
      if (again) {
        say(`stalled again after a restart, so the music pauses: ${where(rate)}`);
        wanted = false;
        await step("pause", stopped).catch(error => say(`could not pause after the second stall: ${message(error)}`));
        notice = "Apple Music stopped streaming, also after a restart. Check the network, or try another song.";
        return;
      }
      const cause = reason === "silence" ? "Apple Music played silence" : "Apple Music stopped streaming";
      // Silence soon after this restart only says so, in listen.
      if (reason === "silence") silenced = Date.now();
      say(`restarting Apple Music after ${what}: ${where(rate)}`);
      // The note shows while Apple Music restarts, and stays with the song once it plays again.
      const silenceNote = "Apple Music played silence, so Peel restarted it. The song continues where it was.";
      note = reason === "silence" ? { text: silenceNote, position: 0, until: Infinity } : undefined;
      const began = Date.now(), saved = methods.exportPlayback!() as Saved;
      let stage = "restart";
      try {
        await control.restart();
        // Apple Music starts again with the next command, and its session can take a few seconds.
        // A queue sent before it is there is lost.
        stage = "wait for Apple Music";
        for (const end = Date.now() + 15000; ; await sleep(500)) {
          try { await control.request("state"); break; } catch (error) { if (Date.now() > end) throw error; }
        }
        stage = "continue the queue";
        const problems = await restore({ ...saved, playing: true }, true);
        const took = ((Date.now() - began) / 1000).toFixed(1);
        if (problems) {
          say(`the song plays again after ${took} s, but ${problems.length === 1 ? "a step" : `${problems.length} steps`} failed: ${spot()}`);
          keepNote(`${cause}, so Peel restarted Apple Music. The song plays again, but ${problems.map(sentence).join(" ")}`);
          return;
        }
        say(`recovered after ${took} s: ${spot()}`);
        if (reason === "silence") keepNote(silenceNote);
      } catch (error) {
        note = undefined;
        notice = stage === "continue the queue"
          ? `${cause}, so Peel restarted Apple Music, but the song did not start again: ${sentence(message(error))} Play it to try again.`
          : `${cause}, and Peel could not restart Apple Music: ${sentence(message(error))}`;
        throw new Error(`${stage}: ${message(error)}`);
      }
    },
    extend, dropLate,
    rating: async () => await readRating(playingSong()) ?? -1,
    rate: async (value: number, expected?: string) => {
      const song = playingSong(), path = ratingPath(song);
      if (expected && song?.id !== expected) throw new Error("The playing song changed. Nothing was rated.");
      if (!path) throw new Error("This song cannot be rated.");
      await apple.request(path, value ? { method: "PUT", body: JSON.stringify({ type: "rating", attributes: { value } }) } : { method: "DELETE" });
      rated = { id: song!.id, value: value ? 1 : 0, checked: Date.now() };
    },
  };
  const playbackMethods = new Set(["pause", "stop", "resume", "toggle", "next", "previous", "seek", "play", "jump", "enqueue", "importPlayback", "recover"]);

  // Each Peel sends its process ID. Once every Peel that used the host has exited, the music
  // pauses, Apple Music stops and the host exits. Apple Music holds about 600 MB while it runs,
  // and the next Peel starts it again in about 2 seconds while the listener browses.
  // An SSH helper marks itself remote. When the last Peel on this computer closes while only Peels
  // controlling it over SSH remain, the music pauses, as it does when that Peel is the last one.
  // Apple Music keeps running for those remote Peels, which can read the state and start the music.
  const owners = new Map<number, boolean>();
  const launcher = Number(process.env.PEEL_OWNER);
  if (Number.isInteger(launcher) && launcher > 0) owners.set(launcher, process.env.PEEL_OWNER_REMOTE === "1");
  // Removes owners, and pauses when the last Peel on this computer left and only remote Peels
  // remain. With no owner left, quitUnowned pauses and stops Apple Music instead.
  const leave = (pids: number[]) => {
    let local = false;
    for (const pid of pids) if (owners.has(pid)) { local ||= !owners.get(pid); owners.delete(pid); }
    if (owners.size && local && ![...owners.values()].includes(false)) void call("pause").catch(() => {});
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };
  // Stopping runs between controller requests, so a Peel that attaches meanwhile waits and its
  // first request starts Apple Music again, instead of playing into one that is stopping. A
  // test's stand-in player (PEEL_HIRES_COMMAND) stops on `session idle`, and a Peel that attaches
  // sends it USR1, which ends its wait.
  let idle: ReturnType<typeof Bun.spawn> | undefined;
  const stopPlayer = () => control.exclusive(async () => {
    const command = hiresCommand();
    if (!command) { await atlStop(); return; }
    const run = Bun.spawn([...command, "session", "idle"], { stdout: "ignore", stderr: "ignore" });
    idle = run;
    const timer = setTimeout(() => run.kill(), 150000);
    await run.exited;
    clearTimeout(timer);
    idle = undefined;
  });
  // Apple Music runs as the host's child, so it stops with the host. A Peel that asks the host to
  // quit while Peels still use it starts a newer host right after, which starts Apple Music again.
  // Before Apple Music is ready, a stop must not wait behind its start, which can take minutes.
  const stopStarting = async () => { if (hiresCommand()) await stopPlayer(); else await atlStop(); };
  // The same once ready, when Apple Music crashed and its restart still runs: a pause would wait for it.
  const notRunning = () => !ready || (!hiresCommand() && !atlRunning());
  const quit = async () => {
    if (notRunning()) { await stopStarting(); process.exit(0); }
    await control.request("pause").catch(() => {});
    await stopPlayer();
    process.exit(0);
  };
  // A Peel that attaches while the last one leaves keeps the host: ownership is checked again
  // before the pause, before Apple Music stops, and once more before exiting. A Peel that attached
  // while it stopped starts it again through the controller.
  let leaving = false;
  const quitUnowned = async () => {
    if (owners.size || leaving) return;
    leaving = true;
    try {
      if (notRunning()) { await stopStarting(); process.exit(0); }
      await control.request("pause").catch(() => {});
      if (owners.size) return;
      await stopPlayer();
      if (!owners.size) process.exit(0);
    } finally { leaving = false; }
  };
  setInterval(() => {
    if (!owners.size) return;
    leave([...owners.keys()].filter(pid => !alive(pid)));
    if (!owners.size) void quitUnowned();
  }, 1000).unref();

  // Calls run one at a time, as in the web engine.
  let calling: Promise<unknown> = Promise.resolve();
  const call = (method: string, args: unknown[] = []) => {
    const run = methods[method];
    if (!run) return Promise.reject(new Error(`Hi-res playback has no method ${method}.`));
    const result = calling.catch(() => {}).then(async () => {
      busy++;
      try {
        // A playback command makes the note of the last recovery old news.
        if (playbackMethods.has(method) && method !== "recover") note = undefined;
        const value = await run(...args);
        if (playbackMethods.has(method)) await read().catch(() => {});
        // A playback command that worked hands control back to the listener, so a volume muted
        // after a failure returns.
        if (muted && playbackMethods.has(method) && method !== "importPlayback") await unmute().catch(() => {});
        return value;
      } finally { busy--; }
    });
    calling = result;
    return result;
  };

  const key = crypto.getRandomValues(new Uint8Array(24)).reduce((text, byte) => text + byte.toString(16).padStart(2, "0"), "");
  Bun.serve({
    hostname: "127.0.0.1", port: hiresPort,
    async fetch(request) {
      const reply = (status: number, value: unknown) => Response.json(value ?? null, { status });
      if (request.headers.get("x-peel-key") !== key) return reply(403, { error: "Wrong engine key" });
      const owner = Number(request.headers.get("x-peel-owner"));
      const known = Number.isInteger(owner) && owner > 0;
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/release") {
        if (known) leave([owner]);
        if (!owners.size) setTimeout(() => void quitUnowned(), 10);
        return reply(200, null);
      }
      if (known && !owners.has(owner)) {
        owners.set(owner, request.headers.get("x-peel-remote") === "1");
        idle?.kill("SIGUSR1");
      }
      try {
        if (path === "/retain") return reply(200, null);
        if (path === "/state") {
          // others counts the Peels besides the one asking, so the SSH helper can tell whether
          // restarting this host for an update would interrupt someone.
          const others = [...owners.keys()].filter(pid => pid !== owner).length;
          if (!ready) return reply(200, { ready: false, signIn: false, playback: control.error ? { error: control.error } : undefined, version, build, instance, others });
          await read(!busy).catch(error => { notice = error.message; });
          return reply(200, { ready: true, signIn: false, playback: playback(), version, build, instance, others });
        }
        if (path === "/quit" && request.method === "POST") { setTimeout(() => void quit(), 10); return reply(200, null); }
        if (path === "/call" && request.method === "POST") {
          const { method, args = [] } = await request.json() as { method: string; args?: unknown[] };
          if (method === "play") return reply(200, await call(method, [args[0], args[1] ?? 0, ++choices]) ?? null);
          return reply(200, await call(method, args) ?? null);
        }
        return reply(404, { error: "Not found" });
      } catch (error) { return reply(500, { error: error instanceof Error ? error.message : String(error) }); }
    },
  });
  await writeJson("key.json", { port: hiresPort, key });

  // Apple Music starts in the background, so Peel's interface can say so.
  for (;;) {
    try {
      await control.request("ping");
      await control.request("repeat 0");
      await control.request("shuffle 0");
      await read().catch(() => {});
      ready = true; control.error = undefined;
      // Opens the connection to Apple's API and learns the account's country now, so the first song's
      // catalog check does not wait for them.
      void apple.request("v1/storefronts/$STOREFRONT").catch(() => {});
      break;
    } catch (error) {
      control.error = error instanceof Error ? error.message : String(error);
      await sleep(3000);
    }
  }
}

if (import.meta.main && process.argv.includes("--hires-host")) await runHiresHost();
