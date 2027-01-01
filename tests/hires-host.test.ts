// Runs the real hi-res host against a simulated controller and Apple API. It never reaches
// Android or Apple. The simulated controller applies commands as Apple Music does, and each test
// can make it fail a command, ignore it, or drop the connection after applying it.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { closeSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The host starts the controller through a shell script, which Windows cannot run.
const supported = process.platform !== "win32";

interface Item { queueId: number; id: string; title: string }
const android = {
  batch: 0, selected: 0, position: 0, state: 2, volume: 1, queue: [] as Item[],
  // Repeat and shuffle as Apple Music has them, and the queue's order before shuffle mixed it.
  // A restart of Apple Music turns both off, so a recovery must set them again.
  repeat: 0, shuffle: false, unshuffled: undefined as Item[] | undefined,
  // Apple Music's own error for the playing song, which its state reports.
  error: undefined as string | undefined,
  // What the next commands do instead of their usual effect. fail takes a command's name, or the
  // whole command such as "shuffle 1".
  ignore: new Set<string>(), fail: new Set<string>(), dropAfter: new Set<string>(), partialAdd: false,
  // While above zero, a start stays buffering, as when Apple Music stops renewing its stream
  // lease. Each restart of Apple Music takes one off.
  stall: 0, restarts: 0,
  // While above zero, every sample of Android's stream is zero although Apple Music reports
  // playing. Each restart of Apple Music takes one off.
  silent: 0,
  // A seek shows only after this many milliseconds, as a slow seek right after a restart.
  seekDelay: 0,
  // The next play starts buffering, then Apple pauses by itself.
  undoPlay: false, ignoreLists: 0,
  // The next additions Apple Music drops because its request for the songs failed, and the next
  // ones it takes only after lateBy milliseconds, because that request was slow.
  ignoreAdds: 0, lateAdds: 0, lateBy: 0,
  // Like Apple Music, the controller ignores a list or addition of more songs than limit, and its
  // queue answer lists only the playing entry and the next view - 1. The host's window is the
  // same size in these tests.
  limit: 20, view: 8,
  // Songs Apple Music leaves out of a list or addition without a word, as it does with songs it
  // cannot play, and songs the catalog no longer has.
  drops: new Set<string>(), gone: new Set<string>(), catalogDown: false,
  // A state reply is split at this byte offset into two packets.
  splitAt: undefined as number | undefined,
  commands: [] as string[],
  // When Apple Music was last restarted.
  restartedAt: 0,
  // The rate of the playing song's track, which belongs to the playing entry unless rateItem names
  // another. Unset, the controller reports none, like one whose track has not opened yet.
  songRate: undefined as number | undefined, rateItem: undefined as number | undefined,
  // Until this time Apple Music's player is starting, so commands that need its session answer
  // no-session, as right after the player started.
  noSessionUntil: 0,
};
// The simulated pactl reports Apple Music's stream at this rate.
const streamRate = (hz: number) => writeFileSync(join(temporary, "rate"), String(hz));
// The host's stderr, which the systemd journal records. Its lines from a mark on.
const hostLog = () => readFileSync(join(temporary, "host.log"), "utf8");
const logSince = (mark: number) => hostLog().slice(mark).split("\n").filter(line => line.startsWith("hires-recovery: "));
// The simulated pactl reports Android's stream as muted on the computer while this file exists.
const muteStream = (muted: boolean) => muted ? writeFileSync(join(temporary, "muted"), "") : rmSync(join(temporary, "muted"), { force: true });
// How many times the simulated pactl and pacat ran.
const pactlRuns = () => readFileSync(join(temporary, "pactl-runs"), "utf8").length;
const pacatRuns = () => readFileSync(join(temporary, "pacat-runs"), "utf8").length;
// The simulated pactl lists no stream while noStream is on. With oldStream it also lists an older
// stream at that rate, before the playing one, as Android does for a moment after a rate change.
const noStream = (on: boolean) => on ? writeFileSync(join(temporary, "no-stream"), "") : rmSync(join(temporary, "no-stream"), { force: true });
const oldStream = (hz?: number) => hz ? writeFileSync(join(temporary, "old-stream"), String(hz)) : rmSync(join(temporary, "old-stream"), { force: true });
// The rate the host reports Android sends at, read from PipeWire while Peel polls, or undefined
// after a while.
const reportedRate = async (within = 4000) => {
  for (const end = Date.now() + within; Date.now() < end; await Bun.sleep(40)) {
    const rate = (await send("/state")).body.playback?.outputRate;
    if (rate) return rate as number;
  }
  return undefined;
};
// A silence soon after the last restart only says so. Waits until a silence would restart Apple
// Music again, as PEEL_HIRES_SILENCE_AGAIN_MS sets it below.
const afterLastRestart = () => Bun.sleep(Math.max(0, android.restartedAt + 4000 - Date.now()));
// The simulated pacat records zeros while this file exists.
const silence = (times: number) => {
  android.silent = Math.max(0, times);
  if (android.silent) writeFileSync(join(temporary, "silent"), ""); else rmSync(join(temporary, "silent"), { force: true });
};
function reset() {
  // Queue IDs keep counting, as Apple's do: a new queue never reuses an old entry's ID.
  Object.assign(android, { selected: 0, position: 0, state: 2, volume: 1, queue: [], partialAdd: false, splitAt: undefined, commands: [], stall: 0, restarts: 0, seekDelay: 0, undoPlay: false, ignoreLists: 0, ignoreAdds: 0, lateAdds: 0, lateBy: 0, noSessionUntil: 0, catalogDown: false,
    repeat: 0, shuffle: false, unshuffled: undefined, error: undefined, songRate: undefined, rateItem: undefined });
  silence(0); streamRate(96000); muteStream(false); noStream(false); oldStream();
  android.ignore.clear(); android.fail.clear(); android.dropAfter.clear(); android.drops.clear(); android.gone.clear();
}
const snapshot = () => {
  const item = android.queue[android.selected];
  return { state: android.state, position: android.position, item: item?.queueId ?? -1, id: item?.id, title: item?.title, duration: 300000, ...android.error ? { error: android.error } : {},
    ...android.songRate ? { songRate: android.songRate, rateItem: android.rateItem ?? item?.queueId ?? -1 } : {} };
};
const batchOf = (ids: string[]) => { android.batch++; return ids.filter(id => !android.drops.has(id)).map((id, index) => ({ queueId: android.batch * 2 ** 32 + index, id, title: `Song ${id}` })); };

function apply(name: string, args: string[]): unknown {
  if (!["ping", "rate", "restart"].includes(name) && Date.now() < android.noSessionUntil) return { error: "no-session" };
  if (android.ignore.has(name)) return undefined;
  if (name === "list" && android.ignoreLists > 0) { android.ignoreLists--; return undefined; }
  if (android.fail.has(name) || android.fail.has([name, ...args].join(" "))) return { error: `simulated ${name} failure` };
  switch (name) {
    case "ping": return { ok: true };
    case "queue": return { queue: android.queue.slice(android.selected, android.selected + android.view) };
    case "list": if (args[1]!.split(",").length > android.limit) return undefined; android.queue = batchOf(args[1]!.split(",")); android.unshuffled = [...android.queue]; android.selected = Number(args[0]); android.position = 0; android.state = android.stall ? 6 : android.undoPlay ? 2 : 3; break;
    case "restart": android.restarts++; android.restartedAt = Date.now(); android.stall = Math.max(0, android.stall - 1); silence(android.silent - 1); android.queue = []; android.selected = 0; android.state = 1; android.repeat = 0; android.shuffle = false; return { ok: true };
    case "repeat": android.repeat = Number(args[0]); break;
    // Shuffle reverses the songs after the playing one, and turning it off puts the order back.
    case "shuffle": {
      const on = args[0] === "1", playing = android.queue[android.selected];
      if (on && !android.shuffle) { android.unshuffled = [...android.queue]; android.queue = [...android.queue.slice(0, android.selected + 1), ...android.queue.slice(android.selected + 1).reverse()]; }
      if (!on && android.shuffle && android.unshuffled) { android.queue = android.unshuffled; android.selected = Math.max(0, android.queue.indexOf(playing!)); }
      android.shuffle = on;
      break;
    }
    case "add": {
      let ids = args[1]!.split(",");
      if (ids.length > android.limit) return undefined;
      if (android.ignoreAdds > 0) { android.ignoreAdds--; return undefined; }
      if (android.lateAdds > 0) { android.lateAdds--; setTimeout(() => apply(name, args), android.lateBy); return undefined; }
      if (android.partialAdd) ids = ids.slice(0, 1);
      android.queue.splice(args[0] === "end" ? android.queue.length : android.selected + 1, 0, ...batchOf(ids));
      break;
    }
    case "remove": {
      if (android.lateBy && args[1] !== "now") { setTimeout(() => apply(name, [args[0]!, "now"]), 300); break; }
      const at = android.queue.findIndex(item => item.queueId === Number(args[0]));
      if (at >= 0) { android.queue.splice(at, 1); if (at < android.selected) android.selected--; }
      break;
    }
    // Moves an entry right after (1) or right before (2) another one.
    case "move": {
      const at = android.queue.findIndex(item => item.queueId === Number(args[0]));
      if (at < 0) break;
      const [item] = android.queue.splice(at, 1), beside = android.queue.findIndex(other => other.queueId === Number(args[1]));
      android.queue.splice(beside + (args[2] === "1" ? 1 : 0), 0, item!);
      break;
    }
    case "skip": { const at = android.queue.findIndex(item => item.queueId === Number(args[0])); if (at >= 0) { android.selected = at; android.position = 0; android.state = 3; } break; }
    case "seek": {
      const target = Number(args[0]);
      if (android.seekDelay) setTimeout(() => { android.position = target; }, android.seekDelay); else android.position = target;
      break;
    }
    case "volume": android.volume = Number(args[0]); break;
    case "pause": android.state = 2; break;
    case "stop": android.state = 1; break;
    case "play":
      android.state = android.stall ? 6 : 3;
      // Apple undoes a play that came while it set up the new queue: it pauses a moment later.
      if (android.undoPlay) { android.undoPlay = false; android.state = 6; setTimeout(() => { android.state = 2; }, 100); }
      break;
    // A song that plays or buffers goes on with the next one, which buffers while a stall lasts.
    // With repeat all, the first entry follows the last one.
    case "next": if (android.repeat === 2 && android.selected + 1 === android.queue.length) { android.selected = 0; android.position = 0; } else if (android.selected + 1 < android.queue.length) { android.selected++; android.position = 0; if (android.state === 3 || android.state === 6) android.state = android.stall ? 6 : 3; } break;
    // Back goes to the song before, or to the start of a song that played for a few seconds.
    case "previous": if (android.position < 3000 && android.selected > 0) android.selected--; android.position = 0; break;
  }
  return undefined;
}

let controller: Server, api: ReturnType<typeof Bun.serve>, host: ReturnType<typeof Bun.spawn>, temporary: string, hostErrors: number;
let port = 0, key = "";
const lookups: string[] = [];
async function send(path: string, body?: unknown, owner = process.pid, remote = false) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "x-peel-key": key, "x-peel-owner": String(owner), ...remote ? { "x-peel-remote": "1" } : {} },
  });
  return { status: response.status, body: await response.json() as any };
}
const call = (method: string, ...args: unknown[]) => send("/call", { method, args });
const song = (id: string, name = `Song ${id}`) => ({ id, type: "songs", name, artist: "Review", album: "Review", duration: 300 });
const play = async (...ids: string[]) => expect((await call("play", ids.map(id => song(id)), 0)).status).toBe(200);

beforeAll(async () => {
  if (!supported) return;
  temporary = await mkdtemp(join(tmpdir(), "peel-hires-host-"));
  controller = createServer(socket => {
    let buffer = "";
    socket.on("data", bytes => {
      buffer += bytes.toString();
      for (let end; (end = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        const command = line.slice(line.indexOf(" ") + 1);
        android.commands.push(command);
        const [name, ...args] = command.split(" ");
        const answer = apply(name!, args);
        if (android.dropAfter.delete(name!)) { socket.destroy(); return; }
        const reply = Buffer.from(JSON.stringify(answer ?? snapshot()) + "\n");
        if (name === "state" && android.splitAt !== undefined) {
          socket.write(reply.subarray(0, android.splitAt));
          setTimeout(() => socket.write(reply.subarray(android.splitAt!)), 20);
          continue;
        }
        socket.write(reply);
      }
    });
  });
  await new Promise<void>(resolve => controller.listen(0, "127.0.0.1", resolve));
  const controlPort = (controller.address() as any).port;
  // The catalog knows song 301, which the cover test plays without Peel queuing it.
  api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const url = new URL(request.url), path = url.pathname;
    lookups.push(path);
    // The catalog has every song asked for by ID, except the ones a test took out of it.
    if (path.endsWith("/v1/catalog/de/songs") && url.searchParams.has("ids")) {
      if (android.catalogDown) return new Response("", { status: 500 });
      const ids = url.searchParams.get("ids")!.split(",").filter(id => !android.gone.has(id));
      return Response.json({ data: ids.map(id => ({ id, type: "songs", attributes: { name: `Song ${id}`, playParams: { id, kind: "song" } } })) });
    }
    if (/\/v1\/catalog\/de\/songs\/30[23]$/.test(path)) return new Response("unavailable", { status: 503 });
    if (path.endsWith("/v1/me/storefront")) return Response.json({ data: [{ id: "de", type: "storefronts" }] });
    if (path.endsWith("/v1/catalog/de/songs/301")) return Response.json({ data: [{ id: "301", type: "songs", attributes: { name: "Song 301", artistName: "Catalog", albumName: "Lookup", artwork: { url: "https://art.example/{w}x{h}.jpg" } } }] });
    return Response.json({ results: { songs: { data: [] } } });
  } });
  const cache = join(temporary, "cache");
  await mkdir(cache);
  await writeFile(join(cache, "apple-developer-token.json"), JSON.stringify({ token: "offline", expires: Date.now() + 7 * 86400000 }));
  // The simulated player records each call, answers `controller` with the control socket's
  // address, and takes half a second to stop, or 5 seconds while the idle-waits file exists.
  // USR1 interrupts it.
  const command = join(temporary, "controller"), log = join(temporary, "calls");
  await writeFile(command, [
    "#!/bin/sh",
    `echo "$*" >> '${log}'`,
    // The key changes when a test writes another into the key file, as for a new player.
    `key=offline; [ -e '${join(temporary, "key")}' ] && read -r key < '${join(temporary, "key")}'`,
    `[ "$1" = controller ] && printf '%s\\n' '{"host":"127.0.0.1","port":${controlPort},"key":"'$key'"}'`,
    `[ "$1 $2" = "session idle" ] && { trap "echo interrupted >> '${log}'; exit 0" USR1; echo waiting >> '${log}'; t=0.5; [ -e '${join(temporary, "idle-waits")}' ] && t=5; /bin/sleep $t & wait $!; echo stopped >> '${log}'; }`,
    "exit 0", "",
  ].join("\n"), { mode: 0o700 });
  // PulseAudio's tools, simulated: one playing stream of Apple Music at the rate in the rate file,
  // recorded as zeros while Android is silent and as music otherwise. pactl and pacat note each
  // run. pactl lists no stream while the no-stream file exists, and while the old-stream file
  // exists it lists an older stream at the rate in that file before the playing one. Its device
  // runs at the rate in the device-rate file, or follows the stream without it. Only the stream
  // listings count as runs.
  await mkdir(join(temporary, "bin"));
  const rate = join(temporary, "rate"), old = join(temporary, "old-stream");
  const muted = join(temporary, "muted"), runs = join(temporary, "pactl-runs");
  writeFileSync(runs, ""); writeFileSync(join(temporary, "pacat-runs"), "");
  await writeFile(join(temporary, "bin", "pactl"), [
    "#!/bin/sh",
    `if [ "$4" = sinks ]; then device=96000; [ -e '${rate}' ] && read -r device < '${rate}'; [ -e '${join(temporary, "device-rate")}' ] && read -r device < '${join(temporary, "device-rate")}'; echo '[{"index":1,"sample_specification":"s32le 2ch '$device'Hz"}]'; exit 0; fi`,
    `printf x >> '${runs}'`,
    `if [ -e '${join(temporary, "no-stream")}' ]; then echo '[]'; exit 0; fi`,
    `rate=96000; [ -e '${rate}' ] && read -r rate < '${rate}'`,
    `mute=false; [ -e '${muted}' ] && mute=true`,
    `older=; [ -e '${old}' ] && { read -r was < '${old}'; older='{"index":6,"corked":false,"mute":'$mute',"sample_specification":"float32le 2ch '$was'Hz","properties":{"application.name":"Peel"}},'; }`,
    `echo '['$older'{"index":7,"sink":1,"corked":false,"mute":'$mute',"sample_specification":"float32le 2ch '$rate'Hz","properties":{"application.name":"Peel"}}]'`, "",
  ].join("\n"), { mode: 0o700 });
  await writeFile(join(temporary, "bin", "pacat"), `#!/bin/sh\nprintf x >> '${join(temporary, "pacat-runs")}'\nif [ -e '${join(temporary, "silent")}' ]; then /usr/bin/head -c 96000 /dev/zero; else /usr/bin/head -c 96000 /dev/urandom; fi\nexec /bin/sleep 5\n`, { mode: 0o700 });
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  port = reservation.port!; reservation.stop(true);
  const home = join(temporary, "host");
  hostErrors = openSync(join(temporary, "host.log"), "a");
  host = Bun.spawn([process.execPath, new URL("../src/hires.ts", import.meta.url).pathname, "--hires-host"], {
    env: { ...process.env, PEEL_HIRES_HOME: home, PEEL_HIRES_PORT: String(port), PEEL_HIRES_COMMAND: command,
      PEEL_CONFIG_DIR: join(temporary, "config"), PEEL_CACHE_DIR: cache, APPLE_MUSIC_USER_TOKEN: "offline", PEEL_HIRES_STALL_MS: "300", PEEL_HIRES_SILENCE_MS: "300", PEEL_HIRES_WINDOW: "20", PEEL_HIRES_AGAIN_MS: "600", PEEL_HIRES_VIEW: "8",
      PEEL_HIRES_SILENCE_AGAIN_MS: "4000", PEEL_HIRES_NOTE_MS: "3000", XDG_STATE_HOME: join(temporary, "state"),
      APPLE_MUSIC_API_BASE: api.url.toString(), PEEL_OWNER: String(process.pid), PATH: join(temporary, "bin") },
    stdout: "ignore", stderr: hostErrors,
  });
  for (let attempt = 0; attempt < 200 && !key; attempt++) {
    try { key = (await Bun.file(join(home, "key.json")).json()).key; } catch { await Bun.sleep(25); }
  }
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await send("/state")).body.ready) break;
    await Bun.sleep(25);
  }
});
afterAll(async () => {
  if (!supported) return;
  host.kill(); await host.exited; closeSync(hostErrors);
  controller.close(); api.stop(true);
  await rm(temporary, { recursive: true, force: true });
});
beforeEach(() => { if (supported) reset(); });

// The SSH helper restarts an older host only when no other Peel uses it, so others leaves out the
// Peel that asks. This test runs as the Peel that started the host, and two sleeping processes
// stand in for other Peels, since the host forgets owners whose process has ended.
test.skipIf(!supported)("the host counts the other Peels that use it, without the one asking", async () => {
  const peels = [Bun.spawn(["/bin/sleep", "30"]), Bun.spawn(["/bin/sleep", "30"])];
  const [second, third] = peels.map(peel => peel.pid);
  try {
    expect((await send("/state")).body.others).toBe(0);
    expect((await send("/retain", undefined, second)).status).toBe(200);
    expect((await send("/state")).body.others).toBe(1);
    expect((await send("/state", undefined, second)).body.others).toBe(1);
    // A Peel's first request adds it, and it does not count itself.
    expect((await send("/state", undefined, third)).body.others).toBe(2);
    expect((await send("/state")).body.others).toBe(2);
    await send("/release", {}, second);
    await send("/release", {}, third);
    expect((await send("/state")).body.others).toBe(0);
    expect((await send("/state")).body.build).toMatchObject({ version: expect.any(String), hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  } finally { for (const peel of peels) peel.kill(); }
});

test.skipIf(!supported)("an addition the controller ignores or applies only in part fails", async () => {
  await play("101", "102");
  android.ignore.add("add");
  const ignored = await call("enqueue", [song("103")], true);
  expect(ignored.status).toBe(500);
  expect(android.queue.map(item => item.id)).toEqual(["101", "102"]);
  android.ignore.clear();

  android.partialAdd = true;
  const partial = await call("enqueue", [song("104"), song("105")], true);
  expect(partial.status).toBe(500);
  expect(partial.body.error).toContain("1 of 2");
  // The song that arrived keeps its own metadata.
  const queue = (await call("queue")).body.items;
  expect(queue.find((item: any) => item.id === "104")?.attributes.name).toBe("Song 104");
  android.partialAdd = false;

  const complete = await call("enqueue", [song("106"), song("107")], true);
  expect(complete.status).toBe(200);
  expect(android.queue.map(item => item.id)).toContain("107");
}, 20000);

const fresh = async (...list: string[]) => { await call("importPlayback", { items: list.map(id => song(id)), playing: true }); android.commands = []; };
const names = () => android.queue.map(item => item.id);
const until = async (done: () => boolean) => { for (const end = Date.now() + 5000; !done() && Date.now() < end;) { await send("/state"); await Bun.sleep(40); } };

test.skipIf(!supported)("an addition Apple Music drops is sent again, once or twice, and appears once", async () => {
  for (const lost of [1, 2]) for (const next of [true, false]) {
    await fresh("101", "102", "103");
    android.ignoreAdds = lost;
    expect((await call("enqueue", [song("104")], next)).status).toBe(200);
    expect(names()).toEqual(["101", "104", "102", "103"]);
    expect(android.commands.filter(command => command.startsWith("add "))).toHaveLength(lost + 1);
  }
}, 20000);

test.skipIf(!supported)("an addition that arrives late, after it was sent again, does not stay twice", async () => {
  await fresh("101", "102", "103");
  Object.assign(android, { lateAdds: 1, lateBy: 1200 });
  expect((await call("enqueue", [song("104"), song("105")], true)).status).toBe(200);
  expect(names()).toEqual(["101", "104", "105", "102", "103"]);
  await until(() => android.queue.length === 7); await until(() => android.queue.length === 5);
  expect(names()).toEqual(["101", "104", "105", "102", "103"]);
  expect(ids((await call("queue")).body.items)).toEqual(["101", "104", "105", "102", "103"]);
  // The same song added on purpose afterwards stays.
  expect((await call("enqueue", [song("104")], true)).status).toBe(200);
  await until(() => false);
  expect(names()).toEqual(["101", "104", "104", "105", "102", "103"]);
}, 30000);

test.skipIf(!supported)("songs that arrive after Peel gave up leave again", async () => {
  await fresh("101", "102");
  Object.assign(android, { lateAdds: 3, lateBy: 2400 });
  const failed = await call("enqueue", [song("104")], true);
  expect(failed.status).toBe(500); expect(failed.body.error).toContain("after three tries");
  await until(() => android.queue.length === 5); await until(() => android.queue.length === 2);
  expect(names()).toEqual(["101", "102"]);
}, 30000);

test.skipIf(!supported)("more songs than Apple Music lists or takes at once are all added, in order", async () => {
  const many = Array.from({ length: 45 }, (_, at) => String(600 + at)), list = many.map(id => song(id));
  for (const next of [true, false]) {
    await fresh("101", "102", "103");
    expect((await call("enqueue", [song("104"), song("105")], false)).status).toBe(200);
    expect((await call("enqueue", list, next)).status).toBe(200);
    const wanted = next ? ["101", ...many, "104", "105", "102", "103"] : ["101", "104", "105", ...many, "102", "103"];
    expect(names()).toEqual(wanted);
    // Peel shows the same order, also for the songs Apple does not list.
    expect(ids((await call("queue")).body.items)).toEqual(wanted);
    const added = (await call("added", 0, 100)).body.items;
    expect(added).toHaveLength(47); expect(added.at(-1).queueIndex).toBe(47);
    // A song chosen now keeps them queued after it.
    expect((await call("play", [song("201"), song("202")], 0)).status).toBe(200);
    expect(names()).toEqual(["201", ...wanted.slice(1, -2), "202"]);
  }
}, 40000);

test.skipIf(!supported)("a part of a long list that arrives with an added song does not make it fail", async () => {
  await fresh("999");
  Object.assign(android, { lateAdds: 1, lateBy: 5300 });
  expect((await call("play", longList.map(id => song(id)), 0)).status).toBe(200);
  // With few songs left, Apple Music gets the next part, which arrives while the song is on its way.
  expect((await call("jump", 10)).status).toBe(200);
  await until(() => android.commands.some(command => command.startsWith("add end ")));
  Object.assign(android, { lateAdds: 1, lateBy: 500 });
  expect((await call("enqueue", [song("104")], true)).status).toBe(200);
  await until(() => android.queue.length > 13);
  expect(android.queue.length).toBeGreaterThan(13);
  expect(names().filter(id => id === "104")).toHaveLength(1);
  expect(names()[android.selected + 1]).toBe("104");
}, 30000);

const longList = Array.from({ length: 60 }, (_, at) => String(1000 + at));

test.skipIf(!supported)("the next songs of a station go to the end and leave with it", async () => {
  await fresh("1", "2");
  expect((await call("enqueue", [song("71")], false)).status).toBe(200);
  expect((await call("enqueue", [song("3"), song("4")], false, true)).status).toBe(200);
  await until(() => names().length === 5);
  expect(names()).toEqual(["1", "71", "2", "3", "4"]);
  expect((await call("added")).body.items.map((item: any) => item.id)).toEqual(["71"]);
  // Only the song the listener added stays after another choice.
  await play("900", "901");
  expect(names()).toEqual(["900", "71", "901"]);
}, 20000);

test.skipIf(!supported)("a list longer than Apple Music takes plays in parts, in order, to its end", async () => {
  // Clears songs added in earlier tests, which play would keep.
  await call("importPlayback", { items: [song("999")], playing: true });
  android.commands = [];
  expect((await call("play", longList.map(id => song(id)), 30)).status).toBe(200);
  // Apple first gets a short window around the chosen song, with three songs before it, so the
  // song starts sooner.
  expect(android.commands.filter(command => command.startsWith("list "))).toHaveLength(1);
  expect(android.queue.map(entry => entry.id)).toEqual(longList.slice(27, 39));
  expect(android.queue[android.selected]?.id).toBe("1030");
  // The queue lists the rest of the list, also the songs Apple does not list or has not got yet.
  const queue = (await call("queue")).body;
  expect(queue.items.map((item: any) => item.id)).toEqual(longList.slice(27));
  expect(queue.items[queue.position].id).toBe("1030");
  expect(queue.items.at(-1).attributes.name).toBe("Song 1059");

  // Next plays every song to the end, as the host adds the rest in parts.
  const played = ["1030"];
  for (let step = 0; step < 29; step++) {
    expect((await call("next")).status).toBe(200);
    played.push(android.queue[android.selected]!.id);
  }
  expect(played).toEqual(longList.slice(30));
  const parts = android.commands.filter(command => command.startsWith("add end "));
  expect(parts.length).toBeGreaterThan(0);
  expect(parts.every(command => command.split(" ")[2]!.split(",").length <= android.limit)).toBe(true);
  expect((await send("/state")).body.playback.nowPlaying.name).toBe("Song 1059");
}, 30000);

test.skipIf(!supported)("a long list moves to another device whole, and a song not sent yet plays when chosen", async () => {
  // An import, unlike play, keeps no songs added before.
  expect((await call("importPlayback", { items: longList.map(id => song(id)), position: 0, playing: true })).status).toBe(200);
  const exported = (await call("exportPlayback")).body;
  expect(exported.items.map((item: any) => item.id)).toEqual(longList);
  expect(exported.position).toBe(0);

  // A song Apple has queued but does not list yet plays from Apple's queue, and the songs before
  // it stay in the queue as history.
  expect((await call("jump", 15, "1015")).status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe("1015");
  expect(android.commands.filter(command => command.startsWith("list "))).toHaveLength(1);
  let queue = (await call("queue")).body;
  expect(queue.items.map((item: any) => item.id)).toEqual(longList);
  expect(queue.position).toBe(15);

  expect((await call("jump", 50, "1050")).status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe("1050");
  queue = (await call("queue")).body;
  expect(queue.items[queue.position].id).toBe("1050");
  expect(queue.items.at(-1).id).toBe("1059");
}, 30000);

test.skipIf(!supported)("a song added to a long list pushes none of its songs out of the queue", async () => {
  expect((await call("importPlayback", { items: longList.map(id => song(id)), position: 0, playing: true })).status).toBe(200);
  // The added song moves the last song Apple listed out of its answer.
  expect((await call("enqueue", [song("777")], true)).status).toBe(200);
  const queue = (await call("queue")).body.items.map((item: any) => item.id);
  expect(queue).toEqual(["1000", "777", ...longList.slice(1)]);
  expect((await call("position")).body).toEqual({ position: 0, total: 61 });
  expect((await call("exportPlayback")).body.items).toHaveLength(61);
}, 20000);

const ids = (items: any[]) => items.map(item => item.id);

// When the last song ends, Apple Music goes back to the first entry of its queue, paused, and
// lists every entry again. Peel must not show the songs it played as upcoming again.
async function playToTheEnd() {
  // 304 is a song the listener added.
  expect((await call("importPlayback", { items: ["301", "302", "303", "304"].map(id => song(id)), position: 0, added: [3], playing: true })).status).toBe(200);
  expect((await call("jump", 3, "304")).status).toBe(200);
  // The last song plays, then Apple goes back to the start by itself.
  expect((await send("/state")).body.playback.state).toBe("playing");
  android.selected = 0; android.state = 2; android.position = 0;
  return (await send("/state")).body.playback;
}

test.skipIf(!supported)("after the last song the queue stays played instead of starting over", async () => {
  const playback = await playToTheEnd();
  expect(playback.nowPlaying.name).toBe("Song 304");
  expect(playback.state).toBe("paused");
  expect(playback.time.currentTime).toBe(playback.time.duration);
  const queue = (await call("queue")).body;
  expect(queue.position).toBe(3);
  expect(queue.items[queue.position].id).toBe("304");
  expect((await call("added")).body.items).toEqual([]);
  expect((await call("exportPlayback")).body).toMatchObject({ position: 3, playing: false, added: [] });
  // Next does nothing, and Back plays the last song again.
  expect((await call("next")).status).toBe(200);
  expect(android.selected).toBe(0);
  expect(android.state).toBe(2);
  expect((await call("previous")).status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe("304");
  const again = (await send("/state")).body.playback;
  expect(again.state).toBe("playing");
  expect(again.nowPlaying.name).toBe("Song 304");
}, 20000);

// A song chosen far into a list starts with a short list, so the songs before it are not in Apple's queue.
const album = Array.from({ length: 18 }, (_, index) => song(String(1001 + index)));
const playingId = () => android.queue[android.selected]!.id;
const chooseLate = async () => { await fresh("900"); expect((await call("play", album, 14)).status).toBe(200); expect(playingId()).toBe("1015"); expect(names()).not.toContain("1001"); };

test.skipIf(!supported)("Previous goes back through the whole list, also past the songs Apple was sent, and queued songs stay queued", async () => {
  await chooseLate();
  expect((await call("enqueue", [song("71")], false)).status).toBe(200);
  const heard: string[] = [];
  for (let press = 0; press < 14; press++) { expect((await call("previous")).status).toBe(200); heard.push(playingId()); }
  expect(heard).toEqual(ids(album).slice(0, 14).reverse());
  // The first song has none before it. The queued song is still there, once, and so is every other song.
  expect((await call("previous")).status).toBe(200); expect(playingId()).toBe("1001");
  const exported = (await call("exportPlayback")).body;
  expect([exported.position, ids(exported.items).filter(id => id === "71")]).toEqual([0, ["71"]]);
  expect(ids(exported.items).filter(id => id !== "71")).toEqual(ids(album));
}, 30000);

test.skipIf(!supported)("Previous restarts a song that played for a few seconds, skips a song nobody has, and keeps paused music paused", async () => {
  await chooseLate();
  while (playingId() !== names()[0]) await call("previous");
  const first = playingId(); android.position = 8000;
  await call("previous"); expect([playingId(), android.position]).toEqual([first, 0]);
  await call("pause"); android.gone.add(String(Number(first) - 1)); android.commands = [];
  expect((await call("previous")).status).toBe(200);
  // The volume is off until the pause, so nothing sounds.
  expect([playingId(), android.state, android.volume]).toEqual([String(Number(first) - 1), 2, 1]);
  expect(android.commands.indexOf("volume 0")).toBeLessThan(android.commands.findIndex(command => command.startsWith("list")));
}, 30000);

test.skipIf(!supported)("repeat all plays the whole list again from its first song, and turning it off takes those songs out", async () => {
  await chooseLate();
  await call("toggleRepeat"); await call("toggleRepeat"); expect(android.repeat).toBe(2);
  await call("next"); await until(() => names().includes("1001"));
  expect(names().slice(names().indexOf("1018"))).toEqual(["1018", ...ids(album).slice(0, 6)]);
  await call("toggleRepeat"); expect(android.repeat).toBe(0);
  expect(names().at(-1)).toBe("1018");
  expect(ids((await call("exportPlayback")).body.items)).toEqual(ids(album));
  // On again, the list goes round twice in its own order.
  await call("toggleRepeat"); await call("toggleRepeat"); await until(() => names().includes("1006"));
  const heard = [playingId()];
  for (let press = 0; press < 38; press++) { expect((await call("next")).status).toBe(200); heard.push(playingId()); await send("/state"); }
  expect(heard).toEqual(Array.from({ length: 39 }, (_, at) => String(1001 + (15 + at) % 18)));
  while (android.repeat) await call("toggleRepeat");
}, 40000);

test.skipIf(!supported)("Next after the last song starts a repeated list at its first song at once, and repeat off then plays to the end", async () => {
  await fresh("900"); expect((await call("play", album, 17)).status).toBe(200);
  await call("toggleRepeat"); android.ignore.add("add"); await call("toggleRepeat");
  expect((await call("next")).status).toBe(200); android.ignore.clear();
  expect(playingId()).toBe("1001");
  while (android.repeat) await call("toggleRepeat");
  const heard = [playingId()];
  for (let press = 0; press < 17; press++) { await until(() => android.selected + 1 < android.queue.length); await call("next"); heard.push(playingId()); }
  expect(heard).toEqual(ids(album));
}, 40000);

test.skipIf(!supported)("a list goes on to its end when repeat all is turned off after it started over", async () => {
  await chooseLate();
  await call("toggleRepeat"); await call("toggleRepeat"); await call("next"); await until(() => names().includes("1001"));
  while (playingId() !== "1002") await call("next");
  await call("toggleRepeat"); expect(android.repeat).toBe(0);
  const heard = [playingId()];
  for (let press = 0; press < 16; press++) { await until(() => android.selected + 1 < android.queue.length); await call("next"); heard.push(playingId()); }
  expect(heard).toEqual(ids(album).slice(1));
  // The songs that followed once more count once.
  const exported = (await call("exportPlayback")).body;
  expect([ids(exported.items), exported.position]).toEqual([ids(album), 17]);
}, 40000);

// What Peel does for several quick presses of Next or Previous: one jump by the places it counts.
const skip = async (count: number, around = false) => {
  const { position, total } = (await call("position")).body, index = around ? (position + count + total) % total : Math.min(total - 1, Math.max(0, position + count));
  expect((await call("jump", index)).status).toBe(200);
};

test.skipIf(!supported)("several quick presses reach the songs before the first one Apple was sent", async () => {
  await chooseLate();
  expect((await call("position")).body).toEqual({ position: 14, total: 18 });
  await skip(-10); expect(playingId()).toBe("1005");
  await skip(-2); expect(playingId()).toBe("1003");
  await skip(12); expect(playingId()).toBe("1015");
  // With repeat all, two presses at the end go on at the start, and with repeat one, Previous goes one back.
  await skip(3); expect(playingId()).toBe("1018");
  await skip(2, true); expect(playingId()).toBe("1002");
  await chooseLate(); while (android.selected > 0) await call("previous");
  const first = Number(playingId()); await skip(-1, true); expect(playingId()).toBe(String(first - 1));
}, 30000);

test.skipIf(!supported)("the list keeps its order while repeat all plays its first songs again, with a queued song in its place", async () => {
  const long = Array.from({ length: 50 }, (_, index) => song(String(2001 + index)));
  await fresh("900"); await call("play", long, 49); await call("toggleRepeat"); await call("toggleRepeat");
  await until(() => names().includes("2001")); while (playingId() !== "2003") await call("next");
  let exported = (await call("exportPlayback")).body;
  expect([ids(exported.items), exported.position]).toEqual([ids(long), 2]);
  expect((await call("enqueue", [song("71")], false)).status).toBe(200);
  exported = (await call("exportPlayback")).body;
  expect([ids(exported.items), exported.position, exported.added]).toEqual([[...ids(long).slice(0, 3), "71", ...ids(long).slice(3)], 2, [3]]);
  await call("toggleRepeat"); expect(android.repeat).toBe(0);
  expect(ids((await call("exportPlayback")).body.items)).toEqual(ids(exported.items));
}, 40000);

test.skipIf(!supported)("many songs go behind many queued ones, in order, also past what Apple lists", async () => {
  const some = (from: number, count: number) => Array.from({ length: count }, (_, index) => song(String(from + index)));
  // Apple lists nine entries here, so the moved songs push the new ones out of its answer.
  for (const [before, added] of [[10, 15], [8, 9], [15, 10]] as const) {
    await fresh("1", "2"); await call("enqueue", some(3001, before), false);
    const result = await call("enqueue", some(4001, added), false); expect([result.status, result.body?.error]).toEqual([200, undefined]);
    expect(names()).toEqual(["1", ...ids(some(3001, before)), ...ids(some(4001, added)), "2"]);
    expect(ids((await call("queue")).body.items)).toEqual(names());
  }
  // Queued songs that were not sent to Apple yet still come first.
  const queued = some(3001, 30), list = [song("1"), ...queued, song("2")];
  expect((await call("importPlayback", { items: list, position: 0, playing: true, added: queued.map((_, index) => index + 1) })).status).toBe(200);
  expect((await call("enqueue", some(5001, 2), false)).status).toBe(200);
  expect(ids((await call("exportPlayback")).body.items)).toEqual(["1", ...ids(queued), "5001", "5002", "2"]);
}, 60000);

test.skipIf(!supported)("a queued song that already played does not come back when a choice gives way to a later one", async () => {
  await fresh("1", "2", "3"); await call("enqueue", [song("71"), song("72")], false);
  await call("next"); await send("/state"); await call("next"); await send("/state"); expect(playingId()).toBe("72");
  await call("enqueue", [song("73")], false);
  // Apple takes the first choice's songs and does not start them, so the second choice comes meanwhile.
  android.undoPlay = true; android.ignore.add("play");
  const first = call("play", [song("100"), song("101")], 0);
  for (const end = Date.now() + 5000; !names().includes("100") && Date.now() < end;) await Bun.sleep(20);
  await Bun.sleep(300); android.undoPlay = false; android.ignore.clear();
  expect((await call("play", [song("200"), song("201")], 0)).status).toBe(200); expect((await first).status).toBe(200);
  expect(names()).toEqual(["200", "73", "201"]);
}, 30000);

test.skipIf(!supported)("an ID that is no Apple ID never reaches the player or Apple", async () => {
  await fresh("101"); lookups.length = 0;
  // Without an answer from Apple's catalog, the host trusts the IDs it has.
  android.catalogDown = true;
  const odd = { ...song("5"), id: "i.odd/../x", catalogId: "7\nstop", reportingId: "8,9/../y" };
  expect((await call("enqueue", [odd], true)).status).toBe(500);
  await call("play", [odd, song("102")], 0); expect(playingId()).toBe("102");
  expect(android.commands.filter(command => command === "stop" || /odd|7|8,9/.test(command.replace(/^volume .*/, "")))).toEqual([]);
  expect(lookups.filter(path => /odd|\.\./.test(path))).toEqual([]);
}, 30000);

test.skipIf(!supported)("a song added after the last song ended starts playing on its own", async () => {
  await playToTheEnd();
  expect((await call("enqueue", [song("305")], false)).status).toBe(200);
  expect(android.queue.map(item => item.id)).toEqual(["305"]);
  const playback = (await send("/state")).body.playback;
  expect(playback.state).toBe("playing");
  expect(playback.nowPlaying.name).toBe("Song 305");
}, 20000);

test.skipIf(!supported)("Apple going back to the start after a command is no end of the queue", async () => {
  expect((await call("importPlayback", { items: ["311", "312", "313"].map(id => song(id)), position: 2, playing: true })).status).toBe(200);
  // Jumping back to the first song is the listener's choice, so the songs after it are upcoming.
  expect((await call("jump", 0, "311")).status).toBe(200);
  android.state = 2;
  const queue = (await call("queue")).body;
  expect(queue.position).toBe(0);
  expect((await send("/state")).body.playback.nowPlaying.name).toBe("Song 311");
}, 20000);

// Shuffle mixes the songs Apple does not list too, so the host cannot know their order. A jump to
// one of them must not take the songs it sent before that one as played (#126). The simulated
// shuffle reverses the songs after the playing one, and Apple's answer lists 8 entries.
const shuffled = Array.from({ length: 20 }, (_, at) => String(9000 + at));
async function jumpShuffled(target: string) {
  expect((await call("importPlayback", { items: shuffled.map(id => song(id)), playing: true })).status).toBe(200);
  expect((await call("shuffle", true)).status).toBe(200);
  const before = (await call("queue")).body;
  expect(ids(before.items).slice(0, 8)).toEqual(["9000", "9019", "9018", "9017", "9016", "9015", "9014", "9013"]);
  expect((await call("jump", ids(before.items).indexOf(target), target)).status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe(target);
  const actual = ids(android.queue);
  return { played: actual.slice(0, android.selected), left: actual.slice(android.selected + 1) };
}
const playingOnce = () => {
  const queue = ids(android.queue);
  expect(new Set(queue).size).toBe(queue.length);
  return { playing: queue[android.selected], left: queue.slice(android.selected + 1) };
};

test.skipIf(!supported)("a jump in a shuffled queue to a song Apple did not list counts the songs it played, each once", async () => {
  // Apple's answer after the jump ends its queue, so every song it leaves out has played.
  const { played, left } = await jumpShuffled("9004");
  const queue = (await call("queue")).body;
  expect(new Set(ids(queue.items)).size).toBe(20);
  expect(queue.position).toBe(played.length);
  expect(ids(queue.items).slice(queue.position + 1)).toEqual(left);
  expect(new Set(ids(queue.items).slice(0, queue.position))).toEqual(new Set(played));
  const exported = (await call("exportPlayback")).body;
  expect(exported.position).toBe(16);
  expect(ids(exported.items).slice(exported.position)).toEqual(["9004", "9003", "9002", "9001"]);

  // Moved to another device, the queue continues with the songs left, and plays none twice.
  expect((await call("importPlayback", exported)).status).toBe(200);
  let now = playingOnce();
  expect(now.playing).toBe("9004");
  expect(new Set(now.left)).toEqual(new Set(left));

  // A recovery after a stall continues the same way.
  android.stall = 1; android.state = 6;
  await poll(() => android.restarts === 1 && android.state === 3);
  now = playingOnce();
  expect(now.playing).toBe("9004");
  expect(new Set(now.left)).toEqual(new Set(left));
}, 20000);

test.skipIf(!supported)("a jump in a shuffled queue whose end Apple does not list counts no song as played that may still come", async () => {
  // Apple's answer after the jump lists 8 entries, so the queue may go on after them. The songs
  // it does not list could come before the jump or after, so they stay upcoming.
  const { played, left } = await jumpShuffled("9010");
  expect(left).toHaveLength(9);
  const queue = (await call("queue")).body, shown = ids(queue.items);
  expect(new Set(shown).size).toBe(20);
  expect(shown[queue.position]).toBe("9010");
  expect(played).toEqual(expect.arrayContaining(shown.slice(0, queue.position)));
  expect(shown.slice(queue.position + 1)).toEqual(expect.arrayContaining(left));

  // Another device gets every song Apple still had, and none twice.
  expect((await call("importPlayback", (await call("exportPlayback")).body)).status).toBe(200);
  const now = playingOnce();
  expect(now.playing).toBe("9010");
  expect(now.left).toEqual(expect.arrayContaining(left));
}, 20000);

// Jumps to a song at the index and with the ID the host's queue gives it, as Peel does.
async function jumpTo(id: string) {
  const queue = (await call("queue")).body;
  const result = await call("jump", ids(queue.items).indexOf(id), id);
  expect(result.body?.error).toBeUndefined();
  expect(result.status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe(id);
}
// The host's queue next to Apple Music's: each song once and no song missing, the same song
// playing, and every song the host counts as played has played. So every song Apple Music still
// has is upcoming in the host's queue too. Returns the host's position.
async function sameAsApple() {
  const queue = (await call("queue")).body, shown = ids(queue.items), actual = ids(android.queue);
  expect(new Set(shown).size).toBe(shown.length);
  expect(new Set(shown)).toEqual(new Set(actual));
  expect(shown[queue.position]).toBe(actual[android.selected]);
  expect(actual.slice(0, android.selected)).toEqual(expect.arrayContaining(shown.slice(0, queue.position)));
  return queue.position as number;
}

test.skipIf(!supported)("a song a shuffled jump counted as played can be jumped to again", async () => {
  // The jump to 9004 counts the songs Apple's answer leaves out as played, 9012 among them.
  await jumpShuffled("9004");
  await jumpTo("9012");
  expect(await sameAsApple()).toBe(8);
}, 20000);

test.skipIf(!supported)("a second jump in a shuffled queue counts no song as played that Apple still has", async () => {
  // After the jump to 9010, Apple lists 9010 to 9003. 9012 comes before 9010, so after the jump
  // to it, 9005 to 9003 still come too.
  await jumpShuffled("9010");
  await jumpTo("9012");
  expect(await sameAsApple()).toBe(8);
  const exported = (await call("exportPlayback")).body, actual = ids(android.queue);
  expect(exported.position).toBe(8);
  expect(ids(exported.items).slice(exported.position)).toEqual(expect.arrayContaining(actual.slice(android.selected)));
  // Apple listed 9005 to 9003 right after 9006, the last song its new answer lists, so they follow it.
  expect(ids(exported.items).slice(15, 18)).toEqual(["9005", "9004", "9003"]);
}, 20000);

test.skipIf(!supported)("jumps back and forth in a shuffled queue keep the songs Apple still has upcoming", async () => {
  // Apple's queue is 9000, then 9019 down to 9001. Each jump compares the host's queue with it.
  await jumpShuffled("9010");
  await sameAsApple();
  // Back past songs Apple's answers never listed, then back into the songs that played.
  await jumpTo("9012");
  expect(await sameAsApple()).toBe(8);
  await jumpTo("9017");
  expect(await sameAsApple()).toBe(3);
  // To the last song, whose answer ends Apple's queue, so every other song has played.
  await jumpTo("9001");
  expect(await sameAsApple()).toBe(19);
  // Back into those songs, with an answer as long as Apple lists.
  await jumpTo("9008");
  expect(await sameAsApple()).toBe(12);
  await jumpTo("9015");
  expect(await sameAsApple()).toBe(5);

  // Another device gets every song Apple still has, and none twice.
  const left = ids(android.queue).slice(android.selected + 1);
  expect((await call("importPlayback", (await call("exportPlayback")).body)).status).toBe(200);
  const now = playingOnce();
  expect(now.playing).toBe("9015");
  expect(now.left).toEqual(expect.arrayContaining(left));
}, 30000);

test.skipIf(!supported)("a song removed near the end of a shuffled queue is gone at once, also from the songs played", async () => {
  // After the jump to 9004, Apple's answer ends its queue, so the songs it leaves out count as
  // played. The removed 9003 must not count among them.
  await jumpShuffled("9004");
  const queue = (await call("queue")).body;
  const result = await call("remove", ids(queue.items).indexOf("9003"), "9003");
  expect(result.body?.error).toBeUndefined();
  expect(result.status).toBe(200);
  expect(ids(android.queue)).not.toContain("9003");
  expect(await sameAsApple()).toBe(16);
  expect(ids((await call("exportPlayback")).body.items)).not.toContain("9003");
}, 20000);

test.skipIf(!supported)("a song Apple drops from a list sent with shuffle on leaves no empty entry", async () => {
  // The shuffled import makes Apple's answers 8 entries long, so the new list's shorter answer
  // ends its queue.
  expect((await call("importPlayback", { items: shuffled.map(id => song(id)), playing: true })).status).toBe(200);
  expect((await call("shuffle", true)).status).toBe(200);
  android.drops.add("9103");
  expect((await call("play", ["9100", "9101", "9102", "9103", "9104", "9105"].map(id => song(id)), 0)).status).toBe(200);
  const exported = (await call("exportPlayback")).body;
  expect(ids(exported.items)).toEqual(ids(android.queue));
  expect(exported.position).toBe(0);
}, 20000);

test.skipIf(!supported)("a song the catalog no longer has stays out of Apple's list, so the chosen song plays", async () => {
  // Clears songs added in earlier tests, which play would keep.
  await call("importPlayback", { items: [song("999")], playing: true });
  android.commands = [];
  android.gone.add("402"); android.drops.add("402");
  expect((await call("play", ["401", "402", "403", "404"].map(id => song(id)), 2)).status).toBe(200);
  expect(android.commands.filter(command => command.startsWith("list "))).toEqual(["list 1 401,403,404"]);
  expect(android.queue[android.selected]?.id).toBe("403");
  const queue = (await call("queue")).body;
  expect(ids(queue.items)).toEqual(["401", "403", "404"]);
  expect(queue.items[queue.position].id).toBe("403");
}, 20000);

test.skipIf(!supported)("a song Apple drops before the chosen one, although the catalog has it, still lets the chosen song play", async () => {
  await call("importPlayback", { items: [song("999")], playing: true });
  android.commands = [];
  android.drops.add("412");
  expect((await call("play", ["411", "412", "413", "414", "415"].map(id => song(id)), 2)).status).toBe(200);
  // Apple's third entry is 414, so the list starts again at 413.
  expect(android.commands.filter(command => command.startsWith("list "))).toEqual(["list 2 411,412,413,414,415", "list 0 413,414,415"]);
  expect(android.queue[android.selected]?.id).toBe("413");
  const queue = (await call("queue")).body;
  expect(ids(queue.items)).toEqual(["413", "414", "415"]);
  expect(queue.items[queue.position].id).toBe("413");
}, 20000);

test.skipIf(!supported)("a list starts without a search for each lost song, and says when the chosen one cannot play", async () => {
  await call("importPlayback", { items: [song("999")], playing: true });
  android.commands = [];
  android.gone.add("432"); android.gone.add("434");
  lookups.length = 0;
  expect((await call("play", ["431", "432", "433", "434", "435"].map(id => song(id)), 0)).status).toBe(200);
  // Only the chosen song may wait on a search. The lost songs are left out and looked up later.
  expect(android.commands.filter(command => command.startsWith("list "))).toEqual(["list 0 431,433,435"]);
  expect((await send("/state")).body.playback.error).toBeUndefined();

  // The catalog search finds no match for a chosen song it lost, so the next song plays and Peel says why.
  expect((await call("play", ["431", "432", "433"].map(id => song(id)), 1)).status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe("433");
  expect((await send("/state")).body.playback.error).toBe('Hi-res cannot play "Song 432", because Apple\'s catalog no longer has it or did not answer. The next song plays.');
}, 20000);

test.skipIf(!supported)("a library song whose catalog ID is gone plays under its second ID", async () => {
  await call("importPlayback", { items: [song("999")], playing: true });
  android.commands = [];
  android.gone.add("452");
  lookups.length = 0;
  const items = [song("451"), { ...song("i.452", "Song 452"), catalogId: "452", reportingId: "9452" }, song("453")];
  expect((await call("play", items, 1)).status).toBe(200);
  expect(android.commands.filter(command => command.startsWith("list "))).toEqual(["list 1 451,9452,453"]);
  expect(android.queue[android.selected]?.id).toBe("9452");
  expect(lookups.some(path => path.endsWith("/search"))).toBe(false);
  const state = (await send("/state")).body.playback;
  // Peel knows the playing song as its own library song, so its heart and queue entry are right.
  expect(state.nowPlaying.playParams.id).toBe("i.452");
  expect(state.error).toBeUndefined();
}, 20000);

test.skipIf(!supported)("a catalog answer without any of ten songs counts as no answer, so the list still plays", async () => {
  await call("importPlayback", { items: [song("999")], playing: true });
  android.commands = [];
  const tens = Array.from({ length: 10 }, (_, at) => String(461 + at));
  for (const id of tens) android.gone.add(id);
  expect((await call("play", tens.map(id => song(id)), 3)).status).toBe(200);
  expect(android.commands.filter(command => command.startsWith("list "))).toEqual([`list 3 ${tens.join(",")}`]);
  expect(android.queue[android.selected]?.id).toBe("464");
}, 20000);

test.skipIf(!supported)("a song Apple drops after the chosen one leaves the later songs in their places", async () => {
  await call("importPlayback", { items: [song("999")], playing: true });
  android.commands = [];
  android.drops.add("423");
  expect((await call("play", ["421", "422", "423", "424", "425"].map(id => song(id)), 0)).status).toBe(200);
  const queue = (await call("queue")).body;
  expect(ids(queue.items)).toEqual(["421", "422", "424", "425"]);
  expect((await call("position")).body).toEqual({ position: 0, total: 4 });
  expect((await call("jump", 2, "424")).status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe("424");
  expect((await send("/state")).body.playback.nowPlaying.name).toBe("Song 424");
}, 20000);

test.skipIf(!supported)("a dropped connection after an addition or a skip applies it once", async () => {
  await play("101", "102", "103");
  android.dropAfter.add("add");
  const added = await call("enqueue", [song("105")], true);
  expect(added.status).toBe(200);
  expect(android.queue.filter(item => item.id === "105")).toHaveLength(1);
  const queue = (await call("queue")).body.items;
  expect(queue.every((item: any) => item.id)).toBe(true);

  android.dropAfter.add("next");
  const before = android.selected;
  expect((await call("next")).status).toBe(200);
  expect(android.selected).toBe(before + 1);
  expect(android.commands.filter(command => command === "next")).toHaveLength(1);

  // A new queue whose answer is lost is not sent again: Apple's state shows it started.
  android.commands = [];
  android.dropAfter.add("list");
  expect((await call("play", [song("201"), song("202")], 0)).status).toBe(200);
  expect(android.commands.filter(command => command.startsWith("list"))).toHaveLength(1);
  expect(android.queue[android.selected]?.id).toBe("201");
}, 20000);

// The host starts Apple Music's playback service when it finds none and sends the command again
// as soon as the session is there, instead of after a fixed wait.
test.skipIf(!supported)("a command that finds Apple Music's player stopped runs once its session is there", async () => {
  await play("101", "102");
  android.noSessionUntil = Date.now() + 300;
  let began = Date.now();
  expect((await call("pause")).status).toBe(200);
  expect(Date.now() - began).toBeLessThan(1000);
  expect(android.state).toBe(2);
  // A session that takes longer than the old fixed wait of 1.5 seconds still gets the command.
  android.noSessionUntil = Date.now() + 2500;
  began = Date.now();
  expect((await call("resume")).status).toBe(200);
  expect(Date.now() - began).toBeGreaterThanOrEqual(2400);
  expect(android.state).toBe(3);
}, 20000);

test.skipIf(!supported)("a failed paused import stays silent", async () => {
  await play("101", "102");
  android.fail.add("seek");
  const failed = await call("importPlayback", { items: [song("103")], time: 30, playing: false });
  expect(failed.status).toBe(500);
  // Paused, then the volume returned, since the pause is confirmed.
  expect(android.state).toBe(2);
  expect(android.volume).toBe(1);
  android.fail.clear();

  // Neither pause nor stop works: the volume stays off.
  android.fail.add("seek"); android.ignore.add("pause"); android.ignore.add("stop");
  const muted = await call("importPlayback", { items: [song("104")], time: 30, playing: true });
  expect(muted.status).toBe(500);
  expect(android.volume).toBe(0);
  android.fail.clear(); android.ignore.clear();
  // The next playback command that works brings the volume back.
  expect((await call("pause")).status).toBe(200);
  expect(android.volume).toBe(1);
}, 30000);

test.skipIf(!supported)("a failed repeat after a paused import leaves it paused and silent", async () => {
  android.fail.add("repeat");
  const failed = await call("importPlayback", { items: [song("101")], playing: false, repeatMode: "all" });
  expect(failed.status).toBe(500);
  expect(android.state).not.toBe(3);
}, 20000);

test.skipIf(!supported)("an imported song that is not in the catalog does not pass its time on", async () => {
  const missing = { ...song("i.missing"), name: "Missing recording" };
  const skipped = await call("importPlayback", { items: [missing, song("104")], position: 0, time: 123, playing: true });
  expect(skipped.status).toBe(200);
  expect(android.queue[android.selected]?.id).toBe("104");
  expect(android.position).toBe(0);

  const kept = await call("importPlayback", { items: [missing, song("104")], position: 1, time: 123, playing: true });
  expect(kept.status).toBe(200);
  expect(android.position).toBe(123000);
}, 20000);

test.skipIf(!supported)("characters split between packets arrive whole", async () => {
  for (const title of ["Café", "日本の歌", "Song 🎵"]) {
    await play("101");
    android.queue[android.selected]!.title = title;
    const reply = Buffer.from(JSON.stringify(snapshot()));
    const start = reply.indexOf(Buffer.from(title)), length = Buffer.byteLength(title);
    for (let at = start + 1; at < start + length; at++) {
      android.splitAt = at;
      expect((await send("/state")).body.playback.nowPlaying.name).toBe(title);
    }
    android.splitAt = undefined;
  }
}, 30000);

// Peel reads the state every second, and the host notices a stall or silence from it.
const poll = async (done: () => boolean, attempts = 150) => {
  for (let attempt = 0; attempt < attempts && !done(); attempt++) { await send("/state"); await Bun.sleep(20); }
  expect(done()).toBe(true);
};
const listen = async () => { for (let attempt = 0; attempt < 40; attempt++) { await send("/state"); await Bun.sleep(20); } };

test.skipIf(!supported)("a start that stays buffering restarts Apple Music once and continues, and a second stall pauses", async () => {
  android.stall = 1;
  await play("101", "102");
  expect(android.state).toBe(6);
  await poll(() => android.restarts === 1 && android.state === 3);
  expect(android.queue[android.selected]?.id).toBe("101");
  expect(android.queue.map(item => item.id)).toEqual(["101", "102"]);

  // It stalls again after the restart: the host pauses and says so, and restarts no more.
  android.stall = 2;
  await play("103");
  await poll(() => android.state === 2);
  expect(android.restarts).toBe(2);
  expect((await send("/state")).body.playback.error).toContain("stopped streaming");
  await Bun.sleep(500); await send("/state");
  expect(android.restarts).toBe(2);
}, 20000);

// A command sent during a stall runs before the recovery, since calls run one at a time. Its own
// first read of the state can find the stall long enough and queue the recovery behind it (#128).
// Peel reads the state only on request here, so the stall lasts exactly as the test lets it.
const stallThenNext = async () => {
  await send("/state");
  await Bun.sleep(350);
  const mark = hostLog().length;
  expect((await call("next")).status).toBe(200);
  await Bun.sleep(200); await send("/state");
  return logSince(mark);
};

test.skipIf(!supported)("a Next that ends a stall cancels its recovery", async () => {
  android.stall = 1;
  await play("991", "992");
  expect(android.state).toBe(6);
  android.stall = 0;
  const lines = await stallThenNext();
  expect(lines).toEqual(["hires-recovery: no restart after a stall, since the music changed meanwhile: song 992 at 0.0 s, stream rate unknown"]);
  expect(android.restarts).toBe(0);
  expect(android.queue[android.selected]?.id).toBe("992");
  expect(android.state).toBe(3);
}, 20000);

test.skipIf(!supported)("a Next to a song that stalls too cancels the recovery of the song before, so the new stall is a first one", async () => {
  android.stall = 1;
  await play("961", "962");
  const lines = await stallThenNext();
  expect(lines[0]).toBe("hires-recovery: no restart after a stall, since the music changed meanwhile: song 962 at 0.0 s, stream rate unknown");
  expect(android.state).toBe(6);
  // Apple Music restarts once and the song plays, instead of pausing as after a second stall.
  await poll(() => android.restarts === 1 && android.state === 3);
  expect(android.queue[android.selected]?.id).toBe("962");
  expect((await send("/state")).body.playback.error).toBeUndefined();
}, 20000);

test.skipIf(!supported)("a Next after a restart is not paused by the recovery of a second stall it ended", async () => {
  // The host log holds earlier tests' recoveries too.
  let mark = hostLog().length;
  const recovered = () => logSince(mark).some(line => line.includes("recovered after"));
  android.stall = 2;
  await play("981", "982");
  await poll(() => android.restarts === 1 && android.state === 6);
  await poll(recovered);
  android.stall = 0;
  await stallThenNext();
  expect(android.queue[android.selected]?.id).toBe("982");
  expect(android.state).toBe(3);
  expect(android.restarts).toBe(1);
  expect((await send("/state")).body.playback.error).toBeUndefined();

  // The same, but the next song buffers right after it started, before Peel reads the state
  // again. It played, so its stall is a first one: Apple Music restarts instead of pausing.
  mark = hostLog().length;
  android.stall = 2;
  await play("984", "985");
  await poll(() => android.restarts === 2 && android.state === 6);
  await poll(recovered);
  android.stall = 0;
  await send("/state");
  await Bun.sleep(350);
  expect((await call("next")).status).toBe(200);
  android.stall = 1; android.state = 6;
  await poll(() => android.restarts === 3 && android.state === 3);
  expect(android.queue[android.selected]?.id).toBe("985");
  expect((await send("/state")).body.playback.error).toBeUndefined();
}, 20000);

test.skipIf(!supported)("a Next that Apple Music ignores during a stall leaves the recovery to run", async () => {
  android.stall = 1;
  await play("971", "972");
  android.ignore.add("next");
  await send("/state");
  await Bun.sleep(350);
  expect((await call("next")).status).toBe(500);
  await poll(() => android.restarts === 1 && android.state === 3);
  expect(android.queue[android.selected]?.id).toBe("971");
}, 20000);

test.skipIf(!supported)("a song that plays silent restarts Apple Music once and continues, and silence again soon after only says so", async () => {
  const mark = hostLog().length;
  await play("501", "502");
  // The host does not check the first seconds of a song.
  silence(1); android.position = 1000; await listen();
  expect(android.restarts).toBe(0);
  // Music that sounds changes nothing, and normal playback writes nothing to the journal.
  silence(0); android.position = 60000; await listen();
  expect(android.restarts).toBe(0);
  expect(logSince(mark)).toEqual([]);

  // The host restarts Apple Music, which continues the song where it was, and says so.
  silence(1);
  await poll(() => android.restarts === 1 && android.state === 3 && android.position === 60000);
  expect(android.queue[android.selected]?.id).toBe("501");
  expect(android.queue.map(item => item.id)).toEqual(["501", "502"]);
  expect((await send("/state")).body.playback.error).toBe("Apple Music played silence, so Peel restarted it. The song continues where it was.");
  await poll(() => logSince(mark).some(line => line.includes("recovered after")));
  const lines = logSince(mark);
  expect(lines[0]).toBe("hires-recovery: heard only zeros: song 501 at 60.0 s, stream 96000 Hz");
  expect(lines).toContain("hires-recovery: restarting Apple Music after silence: song 501 at 60.0 s, stream 96000 Hz");
  expect(lines.at(-1)).toMatch(/^hires-recovery: recovered after \d+\.\d s: song 501 at 60\.0 s$/);
  await listen();
  expect(android.restarts).toBe(1);

  // Silent again soon after: the host says so and keeps playing, without another restart.
  silence(1);
  let error = "";
  for (let attempt = 0; attempt < 150 && !error.includes("also after"); attempt++) { error = (await send("/state")).body.playback?.error ?? ""; await Bun.sleep(20); }
  expect(error).toContain("silent, also after a restart");
  expect(android.restarts).toBe(1);
  expect(android.state).toBe(3);
  expect(logSince(mark).at(-1)).toMatch(/^hires-recovery: silent again within 4 s of a restart, so Apple Music is not restarted again: song 501/);
}, 20000);

test.skipIf(!supported)("a song whose stream changed rate is checked for silence from 1.5 seconds, and one at the same rate from 3 seconds as before", async () => {
  // Another restart this soon after the last one would only say so.
  await afterLastRestart();
  const mark = hostLog().length;
  await play("601", "602", "603");
  android.position = 60000; await listen();
  expect(android.restarts).toBe(0);

  // The next song at the same rate begins with digital silence. It is not checked before 3 seconds.
  expect((await call("next")).status).toBe(200);
  android.position = 2000; silence(1); await listen();
  expect(android.restarts).toBe(0);
  expect(logSince(mark)).toEqual([]);
  silence(0);

  // The next song's stream runs at another rate and plays silent: the host restarts Apple Music
  // after its first checks, before 3 seconds of the song.
  expect((await call("next")).status).toBe(200);
  streamRate(44100); android.position = 2000; silence(1);
  await poll(() => android.restarts === 1 && android.state === 3 && android.position === 2000);
  expect(android.queue[android.selected]?.id).toBe("603");
  const lines = logSince(mark);
  expect(lines[0]).toBe("hires-recovery: heard only zeros after the stream changed rate: song 603 at 2.0 s, stream 44100 Hz");
  expect(lines).toContain("hires-recovery: restarting Apple Music after silence: song 603 at 2.0 s, stream 44100 Hz");
  // The note of the recovery goes away with the next playback command.
  expect((await send("/state")).body.playback.error).toBe("Apple Music played silence, so Peel restarted it. The song continues where it was.");
  expect((await call("seek", 10)).status).toBe(200);
  expect((await send("/state")).body.playback.error).toBeUndefined();
}, 20000);

test.skipIf(!supported)("the faster checks after a rate change end after ten checks, also when they cannot hear the stream", async () => {
  await afterLastRestart();
  const mark = hostLog().length;
  await play("611", "612");
  android.position = 60000; await listen();
  // The next song's stream changed rate, but it is muted on the computer, so no check can tell.
  expect((await call("next")).status).toBe(200);
  streamRate(44100); muteStream(true); android.position = 2000;
  const runs = pactlRuns();
  await poll(() => pactlRuns() - runs >= 10, 400);
  // The state reports the rate those checks read, without a pactl run of its own.
  expect((await send("/state")).body.playback.outputRate).toBe(44100);
  // After ten checks the faster checks end. Before 3 seconds the song then gets no more checks.
  await listen();
  expect(pactlRuns() - runs).toBe(10);
  // From 3 seconds on, zeros count as in any other song.
  muteStream(false); android.position = 5000; silence(1);
  await poll(() => logSince(mark).length > 0);
  expect(logSince(mark)[0]).toBe("hires-recovery: heard only zeros: song 612 at 5.0 s, stream 44100 Hz");
  await poll(() => android.restarts === 1 && android.state === 3);
}, 20000);

test.skipIf(!supported)("a recovery waits for a slow seek, and a recovery that fails says so", async () => {
  const mark = hostLog().length;
  // Apple Music takes 3.5 seconds to seek.
  android.stall = 1;
  await play("701", "702");
  android.seekDelay = 3500;
  const stalled = Date.now();
  android.position = 30000;
  await poll(() => android.restarts === 1, 300);
  // The stall counts after 0.3 seconds.
  expect(android.restartedAt - stalled).toBeLessThan(2500);
  await poll(() => android.state === 3 && android.position === 30000, 400);
  await poll(() => logSince(mark).some(line => line.includes("recovered after")), 100);
  // The song keeps playing.
  await Bun.sleep(300);
  expect(android.state).toBe(3);
  expect((await send("/state")).body.playback.state).toBe("playing");
  const lines = logSince(mark);
  expect(lines).toContain("hires-recovery: restarting Apple Music after a stall: song 701 at 30.0 s, stream rate unknown");

  // Apple Music does not take the queue after a restart: the music pauses, and the notice says so.
  android.seekDelay = 0;
  android.stall = 1;
  await play("703");
  android.position = 30000;
  android.fail.add("list");
  let error = "";
  for (let attempt = 0; attempt < 300 && !error.includes("did not start again"); attempt++) { error = (await send("/state")).body.playback?.error ?? ""; await Bun.sleep(20); }
  expect(error).toBe("Apple Music stopped streaming, so Peel restarted Apple Music, but the song did not start again: simulated list failure. Play it to try again.");
  expect(android.state).toBe(2);
  expect(logSince(mark).at(-1)).toBe("hires-recovery: the recovery after a stall failed: continue the queue: simulated list failure");
  android.fail.clear();
}, 30000);

// Waits until the error in the host's state contains text, and answers it.
const errorWith = async (text: string, attempts = 300) => {
  let error = "";
  for (let attempt = 0; attempt < attempts && !error.includes(text); attempt++) { error = (await send("/state")).body.playback?.error ?? ""; await Bun.sleep(20); }
  expect(error).toContain(text);
  return error;
};
// The host keeps its repeat mode from earlier tests, and repeat steps through off, one and all.
async function setRepeat(mode: number) {
  const set = async () => (await send("/state")).body.playback.repeatMode === ["none", "one", "all"][mode] && android.repeat === mode;
  for (let press = 0; press < 6 && !await set(); press++) expect((await call("toggleRepeat")).status).toBe(200);
  expect(android.repeat).toBe(mode);
}
// Plays songs, turns shuffle and repeat all on, and lets Apple Music stall at 0:30 of the first.
async function stallShuffled() {
  await play("801", "802", "803", "804", "805");
  expect((await call("shuffle", true)).status).toBe(200);
  await setRepeat(2);
  expect([android.shuffle, android.repeat]).toEqual([true, 2]);
  expect(android.queue.map(item => item.id)).toEqual(["801", "805", "804", "803", "802"]);
  android.stall = 1; android.position = 30000; android.state = 6;
}
// What the host shows for shuffle, repeat and the queue, next to what Apple Music has.
async function shown() {
  const playback = (await send("/state")).body.playback, queue = (await call("queue")).body;
  return {
    host: { shuffle: playback.shuffleMode, order: queue.items.slice(queue.position).map((item: { id: string }) => item.id) },
    android: { shuffle: android.shuffle, order: android.queue.slice(android.selected).map(item => item.id) },
    repeat: { host: playback.repeatMode, android: ["none", "one", "all"][android.repeat] },
  };
}

test.skipIf(!supported)("a seek that never lands in a recovery leaves the song playing, still restores repeat and shuffle, and says what failed", async () => {
  const mark = hostLog().length;
  await stallShuffled();
  android.ignore.add("seek");
  await poll(() => android.restarts === 1, 300);
  const error = await errorWith("plays again", 800);
  expect(error).toBe("Apple Music stopped streaming, so Peel restarted Apple Music. The song plays again, but Apple Music did not move to 0:30.");
  expect(android.state).toBe(3);
  expect(android.queue[android.selected]?.id).toBe("801");
  expect((await send("/state")).body.playback.state).toBe("playing");
  // Repeat and shuffle are back, and the host shows them and the queue as Apple Music has them.
  expect([android.shuffle, android.repeat]).toEqual([true, 2]);
  const now = await shown();
  expect(now.host).toEqual(now.android);
  expect(now.repeat).toEqual({ host: "all", android: "all" });
  expect(logSince(mark)).toContain("hires-recovery: could not move to 0:30 after the restart: Apple Music did not move to 0:30.");
  android.ignore.clear();
}, 30000);

test.skipIf(!supported)("when seek, repeat and shuffle all fail in a recovery, the song plays, the host shows shuffle and the queue as Apple Music has them, and the note says the rest", async () => {
  await stallShuffled();
  for (const command of ["seek", "repeat", "shuffle 1"]) android.fail.add(command);
  await poll(() => android.restarts === 1, 300);
  const error = await errorWith("plays again");
  expect(error).toBe("Apple Music stopped streaming, so Peel restarted Apple Music. The song plays again, but Apple Music did not move to 0:30. "
    + "Apple Music did not set repeat to all songs, so it may repeat differently from what Peel shows until you change repeat. "
    + "Apple Music did not turn shuffle on again, so shuffle is off and the songs stay in their shuffled order.");
  expect(android.state).toBe(3);
  const now = await shown();
  expect(now.host).toEqual({ shuffle: false, order: ["801", "805", "804", "803", "802"] });
  expect(now.host).toEqual(now.android);
  android.fail.clear();
}, 30000);

// Plays songs and lets Apple Music stall, so the host restarts it. The restart works, but Apple
// Music does not take repeat, so the song plays again with a note that says so.
async function recoverWithNote() {
  await play("811", "812", "813");
  expect((await call("shuffle", false)).status).toBe(200);
  await setRepeat(0);
  const restarts = android.restarts;
  android.stall = 1; android.position = 30000; android.state = 6; android.fail.add("repeat");
  await poll(() => android.restarts > restarts && android.state === 3, 300);
  const note = await errorWith("plays again");
  android.fail.clear();
  return note;
}

test.skipIf(!supported)("the note of a recovery that worked goes away with any playback command", async () => {
  const commands: [string, ...unknown[]][] = [["next"], ["previous"], ["seek", 60], ["jump", 2], ["enqueue", [song("899")], false], ["importPlayback", { items: [song("898")], playing: true }]];
  for (const [method, ...args] of commands) {
    expect(await recoverWithNote()).toStartWith("Apple Music stopped streaming, so Peel restarted Apple Music. The song plays again, but ");
    expect((await call(method, ...args)).status).toBe(200);
    expect([method, (await send("/state")).body.playback.error]).toEqual([method, undefined]);
  }
}, 60000);

test.skipIf(!supported)("the note of a recovery that worked goes away when the song changes, ends or starts over, and after a while, and never hides an error of Apple Music", async () => {
  const changes: [string, () => void][] = [
    ["the next song starts", () => { android.selected++; android.position = 0; }],
    ["the song stops", () => { android.state = 1; }],
    ["the song starts over", () => { android.position = 0; }],
  ];
  for (const [change, apply] of changes) {
    await recoverWithNote();
    apply();
    expect([change, (await send("/state")).body.playback.error]).toEqual([change, undefined]);
  }

  // Apple Music's own error shows ahead of the note.
  await recoverWithNote();
  android.error = "Apple Music cannot play this song.";
  expect((await send("/state")).body.playback.error).toBe("Apple Music cannot play this song.");
  android.error = undefined;

  // Nothing happens: the note goes away after PEEL_HIRES_NOTE_MS, so a Peel opened later does not show it.
  await recoverWithNote();
  await Bun.sleep(3100);
  expect((await send("/state")).body.playback.error).toBeUndefined();
}, 60000);

test.skipIf(!supported)("a song Apple Music plays that Peel did not queue gets its cover from the catalog", async () => {
  // As after a restart of the host: Apple Music plays on from a queue this host never saw.
  android.queue = batchOf(["301"]); android.selected = 0; android.state = 3;
  let song: any;
  for (let attempt = 0; attempt < 100 && !song?.artwork?.url; attempt++) { song = (await send("/state")).body.playback.nowPlaying; await Bun.sleep(20); }
  expect(song).toMatchObject({ name: "Song 301", artwork: { url: "https://art.example/{w}x{h}.jpg" }, playParams: { id: "301" } });
  const looked = (id: string) => lookups.filter(path => path.endsWith(`/songs/${id}`)).length;
  expect(looked("301")).toBe(1);

  // A later placeholder of the same song gets the cover without asking again.
  android.queue = batchOf(["301"]); android.selected = 0;
  song = (await send("/state")).body.playback.nowPlaying;
  expect(song.artwork.url).toBe("https://art.example/{w}x{h}.jpg");
  expect(looked("301")).toBe(1);

  // Songs whose lookup fails are asked for once each, also while they alternate.
  for (let round = 0; round < 6; round++) {
    android.queue = batchOf([round % 2 ? "303" : "302"]); android.selected = 0;
    await send("/state"); await Bun.sleep(30);
  }
  expect([looked("302"), looked("303")]).toEqual([1, 1]);
}, 20000);

const calls = async () => (await readFile(join(temporary, "calls"), "utf8").catch(() => "")).split("\n").filter(Boolean);

test.skipIf(!supported)("the last Peel on this computer closing pauses the music while a Peel controlling it over SSH stays, and Android keeps running", async () => {
  const helper = Bun.spawn(["sleep", "30"]);
  const stops = async () => (await calls()).filter(call => call === "session idle").length, earlier = await stops();
  try {
    await send("/state", undefined, helper.pid, true);
    await play("401");
    expect(android.state).toBe(3);
    await send("/release", {});
    for (let attempt = 0; attempt < 100 && android.state !== 2; attempt++) await Bun.sleep(20);
    expect(android.state).toBe(2);
    expect(await Promise.race([host.exited, Bun.sleep(500).then(() => "running")])).toBe("running");
    expect(await stops()).toBe(earlier);
    // The remote Peel can start the music again.
    expect((await send("/call", { method: "resume", args: [] }, helper.pid, true)).status).toBe(200);
    expect(android.state).toBe(3);
  } finally {
    await send("/state");
    // A remote Peel that leaves while a Peel on this computer stays changes nothing.
    await send("/release", {}, helper.pid, true);
    helper.kill();
  }
  await Bun.sleep(1200);
  expect(android.state).toBe(3);
}, 20000);

// Standby belongs to the hi-res pipeline, which runs only on Linux. On macOS the simulated idle
// missed the host's signal on CI, so the test runs on Linux only.
test.skipIf(process.platform !== "linux")("a Peel that attaches while Android is put away interrupts it and plays without waiting", async () => {
  // peel-hires waits up to 8 seconds for Android's audio to close after the pause.
  writeFileSync(join(temporary, "idle-waits"), "");
  try {
    await send("/release", {});
    // The simulated idle notes "waiting" once it handles USR1. A USR1 before that would end it
    // without a word, as it ends the real one before its trap is set.
    for (let attempt = 0; attempt < 100 && !(await calls()).includes("waiting"); attempt++) await Bun.sleep(20);
    const before = (await calls()).length;
    // Attaches and plays while idle is still waiting.
    const started = Date.now();
    await play("201");
    expect(Date.now() - started).toBeLessThan(2500);
    const after = (await calls()).slice(before - 1);
    expect(after).not.toContain("stopped");
    expect(after.indexOf("interrupted")).toBeGreaterThanOrEqual(0);
    expect(after.indexOf("controller")).toBeGreaterThan(after.indexOf("interrupted"));
    expect(android.queue.map(item => item.id)).toEqual(["201"]);
    expect(await Promise.race([host.exited, Bun.sleep(1500).then(() => "running")])).toBe("running");
  } finally { unlinkSync(join(temporary, "idle-waits")); }
}, 20000);

test.skipIf(!supported)("the state reports the rate of Apple Music's stream in PipeWire as the output rate", async () => {
  expect((await call("play", ["501", "502"].map(id => song(id)), 0)).status).toBe(200);
  // The host reads the stream 1.5 seconds after a song starts. The simulated pactl reports it at 96 kHz.
  let state: any;
  for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(250)) {
    state = (await send("/state")).body;
    if (state.playback?.outputRate) break;
  }
  expect(state.playback.outputRate).toBe(96000);
  // The controller has not said which rate the song has, so the state names none.
  expect(state.playback.sampleRate).toBeUndefined();
}, 20000);

test.skipIf(!supported)("a queue Apple Music does nothing with is sent again, so one choice plays the song", async () => {
  await play("550");
  android.commands = []; android.ignoreLists = 1;
  const began = Date.now();
  await play("551", "552");
  expect(Date.now() - began).toBeLessThan(2000);
  expect(android.commands.filter(command => command.startsWith("list "))).toHaveLength(2);
  expect((await send("/state")).body.playback).toMatchObject({ state: "playing", nowPlaying: { playParams: { id: "551" } } });
});

test.skipIf(!supported)("a song chosen while an earlier choice still starts takes its place at once", async () => {
  await play("560");
  android.ignoreLists = 1;
  const first = call("play", [song("561")], 0);
  await Bun.sleep(100);
  const began = Date.now(), second = await call("play", [song("562")], 0);
  // It does not wait until the earlier choice gives up, and that one ends without an error.
  expect(Date.now() - began).toBeLessThan(500);
  expect([(await first).status, second.status]).toEqual([200, 200]);
  expect(android.queue[android.selected]?.id).toBe("562");
  expect((await send("/state")).body.playback.error).toBeUndefined();
});

test.skipIf(!supported)("a new queue that Apple pauses by itself right after the play gets one more play", async () => {
  android.state = 2;
  android.undoPlay = true;
  await play("541");
  let state: any;
  for (const end = Date.now() + 5000; Date.now() < end; await Bun.sleep(100)) {
    state = (await send("/state")).body.playback;
    if (android.state === 3) break;
  }
  expect(android.state).toBe(3);
  expect(android.commands.filter(command => command === "play")).toHaveLength(2);
});

test.skipIf(!supported)("a newly started Apple Music gets autoplay off and the listener's volume before any other command", async () => {
  expect((await call("volume", 0.3)).status).toBe(200);
  await play("531");
  try {
    // Apple Music ends (a crash, or a restart) and the next connection reaches a new player,
    // which starts at full volume with Apple's autoplay on.
    writeFileSync(join(temporary, "key"), "second");
    android.volume = 1;
    android.commands.length = 0;
    android.dropAfter.add("state");
    await send("/state");
    expect((await call("pause")).status).toBe(200);
    const first = android.commands.findIndex(command => command === "autoplay false");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(android.commands.slice(first, first + 2)).toEqual(["autoplay false", "volume 0.3"]);
    expect(android.volume).toBe(0.3);
  } finally {
    rmSync(join(temporary, "key"), { force: true });
    await call("volume", 1);
  }
});

test.skipIf(!supported)("a rate read that finds no stream waits five seconds, and the next song still gets its rate", async () => {
  // At volume 0 the silence check stays off, so only the rate reads run pactl.
  expect((await call("volume", 0)).status).toBe(200);
  noStream(true);
  try {
    await play("511", "512");
    const before = pactlRuns();
    // Peel polls often, and the host reads the state for each poll. Only the read 1.5 seconds
    // after the song started runs pactl in these 4 seconds.
    for (const end = Date.now() + 4000; Date.now() < end; await Bun.sleep(40)) await send("/state");
    expect(pactlRuns() - before).toBe(1);
    noStream(false);
    // A new song asks again 1.5 seconds after it starts, without waiting for the five seconds.
    expect((await call("next")).status).toBe(200);
    let state: any;
    for (const end = Date.now() + 4000; Date.now() < end; await Bun.sleep(100)) {
      state = (await send("/state")).body;
      if (state.playback?.outputRate) break;
    }
    expect(state.playback.outputRate).toBe(96000);
  } finally {
    noStream(false);
    await call("volume", 1);
  }
}, 20000);

test.skipIf(!supported)("in normal playback each pactl run serves the quality tag, and with the silence check on also that check", async () => {
  // At volume 0 only the rate reads run pactl: one 1.5 seconds after the song starts, then one
  // every five seconds.
  expect((await call("volume", 0)).status).toBe(200);
  try {
    await play("521", "522");
    const listed = pactlRuns(), recorded = pacatRuns();
    expect(await reportedRate()).toBe(96000);
    for (const end = Date.now() + 3000; Date.now() < end; await Bun.sleep(40)) await send("/state");
    expect(pactlRuns() - listed).toBe(1);
    expect(pacatRuns() - recorded).toBe(0);
  } finally {
    await call("volume", 1);
  }
  // With the silence check on, the check's own reading gives the rate, and the quality tag adds
  // no pactl run: each one is followed by the check's recording.
  await play("523", "524");
  android.position = 60000;
  const listed = pactlRuns(), recorded = pacatRuns();
  expect(await reportedRate()).toBe(96000);
  await listen();
  // The host reads nothing without a poll, so the last check ends within its 0.6 second recording.
  await Bun.sleep(800);
  expect(pactlRuns() - listed).toBeGreaterThan(1);
  expect(pactlRuns() - listed).toBe(pacatRuns() - recorded);
}, 20000);

test.skipIf(!supported)("a device that PipeWire holds at 48 kHz shows as the output rate, so the tag says the song is resampled", async () => {
  writeFileSync(join(temporary, "device-rate"), "48000");
  try {
    await play("541", "542");
    expect(await reportedRate()).toBe(48000);
  } finally { rmSync(join(temporary, "device-rate"), { force: true }); }
}, 20000);

test.skipIf(!supported)("with two of Apple Music's streams listed, the quality tag and the silence watcher both take the newest", async () => {
  await afterLastRestart();
  const mark = hostLog().length;
  await play("531", "532");
  android.position = 60000;
  expect(await reportedRate()).toBe(96000);
  // The next song plays at 44.1 kHz on a new stream, while the stream of the song before, at
  // 96 kHz, is still listed ahead of it. The new song begins silent.
  expect((await call("next")).status).toBe(200);
  oldStream(96000); streamRate(44100); android.position = 2000; silence(1);
  expect(await reportedRate()).toBe(44100);
  await poll(() => android.restarts === 1 && android.state === 3);
  expect(logSince(mark)[0]).toBe("hires-recovery: heard only zeros after the stream changed rate: song 532 at 2.0 s, stream 44100 Hz");
}, 20000);

test.skipIf(!supported)("the state reports the song's own rate from the controller, and its stream's rate beside it", async () => {
  await play("541", "542");
  const item = android.queue[android.selected]!.queueId;
  android.songRate = 44100; streamRate(44100);
  let playback: any;
  for (const end = Date.now() + 4000; Date.now() < end; await Bun.sleep(100)) {
    playback = (await send("/state")).body.playback;
    if (playback.outputRate === 44100) break;
  }
  expect([playback.sampleRate, playback.outputRate]).toEqual([44100, 44100]);
  // A rate the controller found for another entry, such as the song before, is not this song's.
  android.rateItem = item - 1;
  playback = (await send("/state")).body.playback;
  expect(playback.sampleRate).toBeUndefined();
  expect(playback.outputRate).toBe(44100);
  streamRate(96000);
}, 20000);

// Last: the host exits at the end.
test.skipIf(!supported)("a Peel that attaches while the last one leaves keeps the host and Apple Music", async () => {
  const other = Bun.spawn(["sleep", "30"]);
  const stops = async () => (await calls()).filter(call => call === "session idle").length, earlier = await stops();
  try {
    await Promise.all([send("/release", {}), send("/retain", undefined, other.pid)]);
    expect(await Promise.race([host.exited, Bun.sleep(1000).then(() => "running")])).toBe("running");
    expect(await stops()).toBe(earlier);
    // The last Peel leaves: the music pauses, Apple Music stops, and the host exits.
    android.state = 3;
    await send("/release", {}, other.pid);
    expect(await Promise.race([host.exited, Bun.sleep(3000).then(() => "running")])).toBe(0);
    expect(android.state).toBe(2);
    expect(await stops()).toBe(earlier + 1);
  } finally { other.kill(); }
}, 20000);
