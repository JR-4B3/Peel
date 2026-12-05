// Checks hi-res playback on this computer end to end: the real hi-res host starts Apple Music
// under ATL from `peel --hires setup`, plays four songs at 44.1, 96, 48 and 192 kHz, and every
// sample of each song's stream must reach PipeWire unchanged, at the song's own rate. Then pause,
// seek and quit.
//
// It plays into a silent sink it adds for the test, so nothing is heard, and works on a copy of
// the signed-in app's data, so the listener's own player is not touched. Run it while no hi-res
// Peel plays: bun scripts/check-hires.ts
//
// Apple's catalog is a local stand-in with fixed answers; only Apple Music itself goes online.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atlDirs, atlReady } from "../src/atl";

const SONGS = [
  { id: "1445215790", rate: 44100, bits: 16 }, { id: "1065973706", rate: 96000, bits: 24 },
  { id: "1521729317", rate: 48000, bits: 24 }, { id: "268443097", rate: 192000, bits: 24 },
];
const dirs = atlDirs();
if (!atlReady()) { console.error("Hi-res is not set up. Run: peel --hires setup"); process.exit(2); }
try {
  const pids: number[] = JSON.parse(readFileSync(join(dirs.state, "player.json"), "utf8"));
  if (pids.some(pid => existsSync(`/proc/${pid}`) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(dirs.runtime))) {
    console.error("A hi-res player is running. Close Peel first."); process.exit(2);
  }
} catch {}

const run = (...command: string[]) => {
  const result = spawnSync(command[0]!, command.slice(1), { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command.join(" ")}: ${result.stderr}`);
  return result.stdout;
};
const failures: string[] = [];
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const check = (ok: boolean, what: string) => { say(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures.push(what); };

// A copy of the setup: the APKs and runtime linked, the app's data copied. ART compiles the app
// again for the copy, which takes about 10 seconds, in a cache removed with the copy.
const temporary = await mkdtemp(join(tmpdir(), "peel-check-hires-"));
const data = join(temporary, "data", "peel", "hires"), cache = join(temporary, "cache", "peel", "hires");
await mkdir(data, { recursive: true }); await mkdir(cache, { recursive: true });
await symlink(dirs.apk, join(data, "apk"));
await symlink(dirs.runtime, join(cache, "runtime"));
run("cp", "-a", "--reflink=auto", dirs.app, join(data, "app"));
await mkdir(join(temporary, "peel-cache"));
await writeFile(join(temporary, "peel-cache", "apple-developer-token.json"), JSON.stringify({ token: "offline", expires: Date.now() + 86400000 }));
const sink = `peel_check_${process.pid}`;
const module = run("pactl", "load-module", "module-null-sink", `sink_name=${sink}`, "sink_properties=device.description=Peel-hi-res-check").trim();
const catalog = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
  const url = new URL(request.url);
  if (url.pathname.endsWith("/v1/me/storefront")) return Response.json({ data: [{ id: "us", type: "storefronts" }] });
  const ids = url.searchParams.get("ids")?.split(",") ?? [];
  return Response.json({ data: ids.map(id => ({ id, type: "songs", attributes: { name: `Song ${id}`, playParams: { id, kind: "song" } } })) });
} });
const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = reservation.port!; reservation.stop(true);
const home = join(temporary, "host");
const host = Bun.spawn([process.execPath, new URL("../src/hires.ts", import.meta.url).pathname, "--hires-host"], {
  env: { PATH: process.env.PATH!, HOME: process.env.HOME!, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR!,
    PEEL_HIRES_HOME: home, PEEL_HIRES_PORT: String(port), PEEL_CONFIG_DIR: join(temporary, "config"), PEEL_CACHE_DIR: join(temporary, "peel-cache"),
    APPLE_MUSIC_USER_TOKEN: "offline", APPLE_MUSIC_API_BASE: catalog.url.toString(), PEEL_OWNER: String(process.pid),
    XDG_DATA_HOME: join(temporary, "data"), XDG_CACHE_HOME: join(temporary, "cache"), XDG_STATE_HOME: join(temporary, "state"),
    PEEL_ATL_RUNTIME: dirs.runtime, PEEL_HIRES_SINK: sink },
  stdout: "ignore", stderr: "inherit",
});

let key = "";
async function send(path: string, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "x-peel-key": key, "x-peel-owner": String(process.pid) } });
  return { status: response.status, body: await response.json() as any };
}
const call = (method: string, ...args: unknown[]) => send("/call", { method, args });
const playback = async () => (await send("/state")).body.playback;
async function until<T>(seconds: number, probe: () => Promise<T | undefined>) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(200)) { const value = await probe(); if (value) return value; }
}
const streams = () => (JSON.parse(run("pactl", "-f", "json", "list", "sink-inputs")) as any[]).filter(input => input.properties["application.name"] === "Peel");

// Records a PipeWire node's own output ports for a few seconds, as 32-bit float stereo.
async function record(node: number, seconds: number, rate: number) {
  const name = `peel-check-${process.pid}`, file = join(temporary, "capture.f32");
  const recorder = Bun.spawn(["pw-record", "-P", `{ node.autoconnect=false node.name=${name} }`, "--rate", String(rate), "--channels", "2", "--format", "f32", "--raw", file], { stdout: "ignore", stderr: "ignore" });
  try {
    const ports = await until(5, async () => {
      const objects = JSON.parse(run("pw-dump")) as any[];
      const capture = objects.find(o => o.type?.endsWith("Node") && o.info?.props?.["node.name"] === name)?.id;
      if (capture === undefined) return;
      const port = (owner: number, direction: string, channel: string) => objects.find(o => o.type?.endsWith("Port") && o.info.direction === direction
        && Number(o.info.props["node.id"]) === owner && o.info.props["audio.channel"] === channel)?.id;
      const found = ["FL", "FR"].map(channel => [port(node, "output", channel), port(capture, "input", channel)]);
      return found.flat().every(id => id !== undefined) ? found : undefined;
    });
    if (!ports) throw new Error("the recorder's ports did not appear");
    for (const [output, input] of ports) run("pw-link", String(output), String(input));
    await Bun.sleep(seconds * 1000);
  } finally { recorder.kill("SIGINT"); await recorder.exited; }
  const bytes = readFileSync(file);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 4));
}

try {
  key = (await until(10, async () => { try { return (await Bun.file(join(home, "key.json")).json()).key as string; } catch {} })) ?? "";
  const ready = await until(240, async () => (await send("/state")).body.ready);
  say(`host ready: ${!!ready}`);
  if (!ready) throw new Error("the hi-res host did not get ready");
  check((await call("play", SONGS.map(song => ({ id: song.id, type: "songs", name: `Song ${song.id}`, artist: "Check", album: "Check", duration: 300 })), 0)).status === 200, "play four songs");
  for (const [index, song] of SONGS.entries()) {
    if (index) await call("next");
    const now = await until(60, async () => { const p = await playback(); return p?.state === "playing" && p.nowPlaying?.playParams?.id === song.id && p.time?.currentTime > 1 ? p : undefined; });
    check(!!now, `song ${index + 1} plays`);
    const running = await until(5, async () => { const list = streams().filter(input => !input.corked); return list.length === 1 && list[0].sample_specification.includes(` ${song.rate}Hz`) ? list : undefined; });
    check(!!running, `one stream at ${song.rate} Hz (${streams().map(input => `${input.sample_specification}${input.corked ? " corked" : ""}`).join(", ")})`);
    if (!running) continue;
    const samples = await record(Number(running[0].properties["object.id"]), 2, song.rate);
    const scale = 2 ** (song.bits - 1);
    let nonzero = 0, onGrid = 0;
    for (const sample of samples) if (sample !== 0) { nonzero++; if (Number.isInteger(sample * scale)) onGrid++; }
    check(nonzero > song.rate && onGrid === nonzero, `${song.rate} Hz bit-perfect: ${onGrid} of ${nonzero} samples on the ${song.bits}-bit grid`);
  }
  await call("pause");
  check(!!await until(5, async () => (await playback())?.state === "paused" && streams().every(input => input.corked)), "pause corks the stream");
  await call("seek", 60);
  check(!!await until(5, async () => Math.abs((await playback())?.time?.currentTime - 60) < 2), "seek to 60 s");
} catch (error) {
  check(false, (error as Error).message);
} finally {
  await send("/quit", {}).catch(() => {});
  await Promise.race([host.exited, Bun.sleep(10000)]);
  host.kill(); catalog.stop(true);
  spawnSync("pactl", ["unload-module", module]);
  const left = spawnSync("pgrep", ["-f", `${dirs.runtime}/[l]ib/ld-musl`], { encoding: "utf8" }).stdout.trim();
  check(!left, "the player stopped with the host");
  if (failures.length) console.log(`Logs: ${join(temporary, "state", "peel-hires")}`);
  // The logs stay after a failure; the copy of the app's data and its compiled code do not.
  for (const dir of failures.length ? [join(temporary, "data"), join(temporary, "cache")] : [temporary]) await rm(dir, { recursive: true, force: true });
  console.log(failures.length ? `CHECK FAILED: ${failures.length}` : "CHECK PASSED");
  process.exit(failures.length ? 1 : 0);
}
