import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRenderer } from "@opentui/core/testing";
import { DeviceNetwork, allowedRequest, newer, onLocalNetwork, ownAddresses } from "../src/devices";
import { Engine } from "../src/engine";
import { Cipher, Ephemeral, clientFinish, clientHello, commitment, newGroupKey, pairingKeys, type PairOffer } from "../src/link";
import { Model } from "../src/model";
import { DevicePlayer } from "../src/remote";
import { defaults } from "../src/config";
import { PeelUI } from "../src/ui";
import { fixture } from "./fixture";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function waitFor(predicate: () => boolean, what = "state", milliseconds = 3000) {
  for (let count = 0; count < milliseconds / 10; count++) { if (predicate()) return; await Bun.sleep(10); }
  throw new Error(`Expected ${what} did not arrive`);
}

interface Song { id: string; type: string; name: string; artist: string; album: string; duration: number }
const song = (id: string): Song => ({ id, type: "songs", name: id.toUpperCase(), artist: "Artist", album: "Album", duration: 100 });

// A stand-in for one computer's engine: a queue, a position, and whether it plays.
function fakeEngine() {
  const state = { items: [] as Song[], position: 0, time: 0, playing: false, added: [] as number[], calls: [] as string[], started: 0 };
  const instance = crypto.randomUUID();
  const transport = async (path: string, body?: any) => {
    if (path === "/state") {
      const current = state.items[state.position];
      return { ready: true, instance, playback: { state: !current ? "stopped" : state.playing ? "playing" : "paused", nowPlaying: current ? { name: current.name, artistName: current.artist, playParams: { id: current.id } } : null,
        time: { currentTime: state.time, duration: 100 }, volume: 0.5, repeatMode: "none", shuffleMode: false } };
    }
    if (path === "/release") return null;
    const { method, args = [] } = body;
    state.calls.push(method);
    if (method === "pause") state.playing = false;
    if (method === "stop") Object.assign(state, { items: [], position: 0, time: 0, playing: false, added: [] });
    if (method === "resume") state.playing = true;
    if (method === "play") { state.items = structuredClone(args[0]); state.position = args[1] ?? 0; state.playing = true; state.time = 0; }
    if (method === "exportPlayback") return { items: state.items, position: state.position, added: state.added, time: state.time, playing: state.playing, repeatMode: "none", shuffleMode: false };
    if (method === "importPlayback") { const value = args[0]; Object.assign(state, { items: value.items, position: value.position, added: value.added, time: value.time, playing: value.playing }); }
    if (method === "tokens") return { userToken: "local token" };
    return null;
  };
  return { state, engine: new Engine("/nonexistent", transport) };
}

// One computer: its engine, its player, and its place on the network. Devices find each other
// directly in tests rather than by broadcast.
async function computer(name: string, announceEvery = 60000, claimSettle?: number) {
  const dir = await mkdtemp(join(tmpdir(), "peel-devices-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const fake = fakeEngine();
  let failImport = false;
  const inner = (fake.engine as any).transport;
  (fake.engine as any).transport = async (path: string, body?: any) => {
    if (failImport && body?.method === "importPlayback") { fake.state.playing = true; throw new Error("import failed"); }
    return inner(path, body);
  };
  const player = new DevicePlayer(undefined, () => {}, fake.engine, async () => { fake.state.started++; });
  const network = new DeviceNetwork({ local: player.localPlayer(), dir, name, port: 0, discovery: false, announceEvery, allowOwnAddresses: true, claimSettle });
  player.attach(network);
  await network.start();
  cleanup.push(() => network.close());
  return { name, dir, fake, player, network, failImports: (value: boolean) => { failImport = value; } };
}

type Computer = Awaited<ReturnType<typeof computer>>;
// Pairing without the code exchange: both share one group key, then one connects to the other.
async function link(a: Computer, b: Computer) {
  b.network.merge(a.network.groupKeys, []);
  b.network.connectTo(a.network.id, "127.0.0.1", a.network.port);
  await waitFor(() => a.network.online(b.network.id) && b.network.online(a.network.id), "a session");
}

test("paired devices control each other's engines, and nothing else", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  desktop.fake.state.items = [song("a")]; desktop.fake.state.playing = true;
  const state = await mac.network.request(desktop.network.id, "/state");
  expect(state.playback.nowPlaying.name).toBe("A");
  await mac.network.request(desktop.network.id, "/call", { method: "pause", args: [] });
  expect(desktop.fake.state.playing).toBe(false);
  await expect(mac.network.request(desktop.network.id, "/call", { method: "tokens", args: [] })).rejects.toThrow("not allowed");
  await expect(mac.network.request(desktop.network.id, "/quit", {})).rejects.toThrow("not allowed");
  expect(desktop.fake.state.calls).toEqual(["pause"]);
  // Each device lists the other as paired and online, with what it plays.
  await waitFor(() => mac.network.views().some(device => device.name === "desktop" && device.online && device.summary?.state === "paused"), "desktop's status", 6000);
}, 15000);

test("a device without a shared key cannot open a session", async () => {
  const mac = await computer("Mac"), stranger = await computer("stranger");
  stranger.network.connectTo(mac.network.id, "127.0.0.1", mac.network.port);
  await Bun.sleep(200);
  expect(mac.network.online(stranger.network.id)).toBe(false);
  expect(stranger.network.online(mac.network.id)).toBe(false);
});

test("only the engine requests a remote Peel needs are forwarded", () => {
  expect(allowedRequest("/state", undefined)).toBe(true);
  expect(allowedRequest("/call", { method: "importPlayback", args: [{}] })).toBe(true);
  for (const [path, body] of [["/call", { method: "tokens" }], ["/call", { method: "quality", args: ["high"] }], ["/quit", {}], ["/retain", {}], ["/release", {}], ["/call", { method: "constructor" }]] as const) expect(allowedRequest(path, body)).toBe(false);
});

test("pairing shows the same code on both devices, and joins their groups once both accept", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop"), laptop = await computer("laptop");
  // desktop and laptop were paired before. Pairing the Mac with desktop joins it to both.
  await link(desktop, laptop);
  desktop.network.openForPairing();
  const outgoing = mac.network.pairWith({ id: desktop.network.id, name: "desktop", address: "127.0.0.1", port: desktop.network.port, keys: [], seen: Date.now() });
  await waitFor(() => outgoing.state === "confirm" && desktop.network.pairing?.state === "confirm", "codes");
  const incoming = desktop.network.pairing!;
  expect(incoming.incoming).toBe(true);
  expect(incoming.name).toBe("Mac");
  expect(outgoing.code).toMatch(/^\d{6}$/);
  expect(incoming.code).toBe(outgoing.code);
  outgoing.accept();
  await Bun.sleep(50);
  expect(mac.network.groupKeys).toHaveLength(1);
  incoming.accept();
  await waitFor(() => outgoing.state === "done" && incoming.state === "done", "pairing");
  await waitFor(() => mac.network.online(desktop.network.id), "a session after pairing");
  // The laptop's key reached the Mac through desktop, so the Mac can reach the laptop too.
  await waitFor(() => mac.network.groupKeys.length === laptop.network.groupKeys.length && laptop.network.groupKeys.length >= 2, "the group keys");
  laptop.network.connectTo(mac.network.id, "127.0.0.1", mac.network.port);
  await waitFor(() => mac.network.online(laptop.network.id), "a session with the laptop");
});

test("declining a pairing gives neither device the other's keys", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  desktop.network.openForPairing();
  const outgoing = mac.network.pairWith({ id: desktop.network.id, name: "desktop", address: "127.0.0.1", port: desktop.network.port, keys: [], seen: Date.now() });
  await waitFor(() => desktop.network.pairing?.state === "confirm", "the request");
  desktop.network.pairing!.decline();
  await waitFor(() => outgoing.state === "failed", "the refusal");
  expect(outgoing.message).toContain("declined");
  expect(mac.network.groupKeys.map(key => key.id)).not.toContain(desktop.network.groupKeys[0]!.id);
  expect(desktop.network.pairing).toBeUndefined();
});

test("a device in the middle cannot make the two pairing codes match", () => {
  // The device that asks commits to its key first. A device in between answers each side with
  // its own key, and the codes then differ.
  const initiator = new Ephemeral(), responder = new Ephemeral(), attacker = new Ephemeral(), attackerToResponder = new Ephemeral();
  const offer: PairOffer = { t: "pair", v: 1, id: "initiator-id", name: "Mac", commit: commitment(initiator) };
  const forged: PairOffer = { ...offer, commit: commitment(attackerToResponder) };
  const fromResponder: PairOffer = { t: "pair", v: 1, id: "responder-id", name: "desktop", e: responder.public, n: responder.nonce };
  const fromAttacker: PairOffer = { ...fromResponder, e: attacker.public, n: attacker.nonce };
  const seenByInitiator = pairingKeys(initiator, offer, fromAttacker, { e: initiator.public, n: initiator.nonce });
  const seenByResponder = pairingKeys(responder, forged, fromResponder, { e: attackerToResponder.public, n: attackerToResponder.nonce });
  expect(seenByInitiator.code).not.toBe(seenByResponder.code);
  // A key that does not match its commitment is refused.
  expect(() => pairingKeys(responder, offer, fromResponder, { e: attacker.public, n: attacker.nonce })).toThrow("changed");
});

test("sealed messages fail after tampering, replay, or reordering", () => {
  const key = Buffer.alloc(32, 7), sender = new Cipher(key, key), receiver = new Cipher(key, key);
  const first = sender.seal({ n: 1 }), second = sender.seal({ n: 2 });
  expect(receiver.open(first)).toEqual({ n: 1 });
  expect(() => receiver.open(first)).toThrow();
  const fresh = new Cipher(key, key);
  expect(() => fresh.open(second)).toThrow();
  const tampered = Buffer.from(first, "base64url"); tampered[0]! ^= 1;
  expect(() => new Cipher(key, key).open(tampered.toString("base64url"))).toThrow();
  expect(newGroupKey().id).toHaveLength(16);
});

test("play here moves the queue, song, and position, and the old device pauses", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  Object.assign(mac.fake.state, { items: [song("c1"), song("c2"), song("a1")], position: 1, time: 42, playing: true, added: [2] });
  await mac.player.playOn(desktop.network.id);
  expect(desktop.fake.state).toMatchObject({ position: 1, time: 42, playing: true, added: [2] });
  expect(desktop.fake.state.items.map(item => item.id)).toEqual(["c1", "c2", "a1"]);
  // The Mac stops, so it no longer holds the account's stream.
  expect(mac.fake.state.calls.slice(-1)).toEqual(["stop"]);
  expect(mac.fake.state.items).toEqual([]);
  expect(mac.player.peer).toBe(desktop.network.id);
  // Both devices agree that desktop plays now.
  await waitFor(() => desktop.network.claim.device === desktop.network.id, "desktop's claim");
  // Commands from the Mac now reach desktop.
  await mac.player.command("/playback/pause");
  expect(desktop.fake.state.playing).toBe(false);
  // And back.
  await mac.player.command("/playback/play");
  await mac.player.playOn(mac.network.id);
  expect(mac.fake.state).toMatchObject({ position: 1, time: 42, playing: true });
  expect(desktop.fake.state.playing).toBe(false);
  expect(mac.player.peer).toBeUndefined();
});

test("a failed move leaves the music playing where it was", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  Object.assign(mac.fake.state, { items: [song("c1")], position: 0, time: 10, playing: true });
  const original = (desktop.fake.engine as any).transport;
  (desktop.fake.engine as any).transport = async (path: string, body?: any) => { if (body?.method === "importPlayback") throw new Error("not a function"); return original(path, body); };
  await expect(mac.player.playOn(desktop.network.id)).rejects.toThrow("keeps playing on this computer");
  expect(mac.fake.state.playing).toBe(true);
  expect(mac.player.peer).toBeUndefined();
  expect(mac.network.claim.device).toBe(mac.network.id);
});

test("every Peel follows the device that plays, and falls back when it goes offline", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop"), laptop = await computer("laptop");
  await link(desktop, mac); await link(desktop, laptop);
  laptop.network.merge(mac.network.groupKeys, []); mac.network.merge(laptop.network.groupKeys, []);
  laptop.network.connectTo(mac.network.id, "127.0.0.1", mac.network.port);
  await waitFor(() => laptop.network.online(mac.network.id), "the laptop's session");
  let retargets = 0;
  laptop.player.onRetarget = () => { retargets++; laptop.player.applyTarget(); };
  Object.assign(mac.fake.state, { items: [song("c1")], position: 0, playing: true });
  // The Mac moves its music to desktop. The laptop hears about it and controls desktop from then on.
  await mac.player.playOn(desktop.network.id);
  await waitFor(() => laptop.player.peer === desktop.network.id, "the laptop following desktop");
  expect(retargets).toBeGreaterThan(0);
  expect(laptop.player.target).toBe("desktop");
  // desktop closes Peel. The laptop controls itself again.
  desktop.network.close();
  await waitFor(() => laptop.player.peer === undefined, "the fallback");
  // Playing on the laptop now makes it the device that plays, for the Mac too.
  await laptop.player.playItem(song("x") as any);
  await waitFor(() => mac.network.claim.device === laptop.network.id, "the Mac following the laptop");
});

test("losing the music to another device pauses this one", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  Object.assign(desktop.fake.state, { items: [song("c1")], position: 0, playing: true });
  mac.network.claimOutput(mac.network.id);
  await waitFor(() => !desktop.fake.state.playing, "desktop pausing");
  expect(newer({ device: "b", generation: 2 }, { device: "a", generation: 2 })).toBe(true);
  expect(newer({ device: "a", generation: 2 }, { device: "b", generation: 3 })).toBe(false);
});

test("the Apple sign-in comes from this computer while another device plays", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  await mac.player.playOn(desktop.network.id);
  expect((await mac.player.appleTokens()).userToken).toBe("local token");
  expect(desktop.fake.state.calls).not.toContain("tokens");
});

test("the devices popup lists devices, moves the music, and closes with Escape", async () => {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  const app = await createTestRenderer({ width: 120, height: 36 }); cleanup.push(() => app.renderer.destroy());
  const model = new Model(api.library, api.player, structuredClone(defaults));
  const moved: string[] = [], paired: string[] = [];
  model.onPlayOn = async id => { moved.push(id); };
  model.onPair = id => { paired.push(id); };
  model.devices = [
    { id: "self-id", name: "desk", self: true, paired: true, online: true, output: true, summary: { state: "playing", song: "Soma", artist: "Skrillex" } },
    { id: "desktop-id", name: "desktop", self: false, paired: true, online: true, output: false, summary: { state: "paused", song: "Burnt", artist: "Artist" } },
    { id: "mac-id", name: "Studio Mac", self: false, paired: true, online: false, output: false },
    { id: "new-id", name: "living-room", self: false, paired: false, online: true, output: false },
  ];
  const ui = new PeelUI(app.renderer, model); cleanup.push(() => ui.dispose());
  await model.start(); await app.flush();
  app.mockInput.pressKey("d"); await app.flush();
  const frame = app.captureCharFrame();
  expect(frame).toContain("Play on");
  expect(frame).toContain("desk  (this computer)");
  expect(frame).toContain("Soma  /  Skrillex");
  expect(frame).toContain("Offline");
  expect(frame).toContain("Pair");
  app.mockInput.pressArrow("down"); app.mockInput.pressEnter(); await app.flush(); await Bun.sleep(10);
  expect(moved).toEqual(["desktop-id"]);
  expect(app.captureCharFrame()).not.toContain("Play on");
  // Clicking the devices button opens it too. A nearby device pairs.
  const button = app.renderer.root.findDescendantById("devices")!;
  await app.mockMouse.click(button.x, button.y); await app.flush();
  expect(app.captureCharFrame()).toContain("Play on");
  for (let step = 0; step < 3; step++) app.mockInput.pressArrow("down");
  app.mockInput.pressEnter(); await app.flush();
  expect(paired).toEqual(["new-id"]);
  app.mockInput.pressKey("d"); await app.flush();
  // Escape arrives after the terminal's short wait for a longer key sequence.
  app.mockInput.pressEscape();
  await waitFor(() => !app.renderer.root.findDescendantById("devices-view"), "the popup closing");
  await app.flush();
  expect(app.captureCharFrame()).not.toContain("Play on");
});

test("the pairing prompt shows the code and accepts with Enter", async () => {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  const app = await createTestRenderer({ width: 120, height: 36 }); cleanup.push(() => app.renderer.destroy());
  const model = new Model(api.library, api.player, structuredClone(defaults));
  let accepted = 0;
  model.onPlayOn = async () => {};
  model.pairing = { id: "mac-id", name: "Studio Mac", incoming: true, code: "482913", state: "confirm", accept: () => { accepted++; }, decline: () => {} };
  const ui = new PeelUI(app.renderer, model); cleanup.push(() => ui.dispose());
  await model.start(); await app.flush();
  const frame = app.captureCharFrame();
  expect(frame).toContain("Pair with Studio Mac");
  expect(frame).toContain("482 913");
  app.mockInput.pressEnter(); await app.flush();
  expect(accepted).toBe(1);
  model.pairing = undefined; model.changed(); await app.flush();
  expect(app.captureCharFrame()).not.toContain("482 913");
});

test("a favourite set on the playing device replaces an earlier answer, in the player and the list", async () => {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  let reported: boolean | undefined;
  const snapshot = api.player.snapshot.bind(api.player);
  api.player.snapshot = async () => { const playback = await snapshot(); return { ...playback, nowPlaying: playback.nowPlaying ? { ...playback.nowPlaying, inFavorites: reported } : null }; };
  const model = new Model(api.library, api.player, structuredClone(defaults));
  await model.refresh(); await Bun.sleep(20);
  const known = model.favourite;
  expect(known).toBeDefined();
  reported = !known;
  const id = model.playback.nowPlaying?.playParams?.id;
  model.items = [{ id: id!, type: "songs", name: "Soma", artist: "", album: "", duration: 1, loved: known }];
  const revision = model.lovedRevision;
  await model.refresh();
  expect(model.favourite).toBe(!known);
  expect(model.items[0]!.loved).toBe(!known);
  expect(model.lovedRevision).toBeGreaterThan(revision);
});

test("music started here without a claim, as from a Peel over SSH, makes the other Peels follow", async () => {
  const mac = await computer("Mac", 60000, 100), desktop = await computer("desktop", 60000, 100);
  mac.player.onRetarget = () => { mac.player.applyTarget(); };
  await link(mac, desktop);
  // The Mac played last, so every Peel shows the Mac.
  mac.network.claimOutput(mac.network.id);
  await waitFor(() => desktop.network.claim.device === mac.network.id, "desktop following the Mac");
  // A Peel on the Mac starts music on desktop over SSH, straight at desktop's engine.
  Object.assign(desktop.fake.state, { items: [song("worth it")], position: 0, playing: true });
  await waitFor(() => desktop.network.claim.device === desktop.network.id, "desktop claiming the music", 8000);
  await waitFor(() => mac.player.peer === desktop.network.id, "the Mac following desktop");
  expect(desktop.fake.state.playing).toBe(true);
}, 15000);

// The Mac's Peel controls desktop over SSH, as after peel --remote desktop: its requests reach desktop's
// engine without the device network.
// A closed connection refuses further requests, as RemoteConnection does. stateDelay slows /state.
function controlOverSsh(computer: Computer, host: Computer, stateDelay = 0) {
  let closed = false;
  (computer.player as any).remote = {
    request: async (path: string, body?: any) => {
      if (path === "/state" && stateDelay) await Bun.sleep(stateDelay);
      if (closed) throw new Error("SSH control closed.");
      return (host.fake.engine as any).transport(path, body);
    },
    close: () => { closed = true; },
  };
  computer.player.sshHost = host.name;
}

test("a Peel that controls desktop over SSH follows music another Peel moves to its own computer", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  mac.player.onRetarget = () => { mac.player.applyTarget(); };
  controlOverSsh(mac, desktop);
  await link(mac, desktop);
  // desktop's own Peel moves what it plays to the Mac.
  Object.assign(desktop.fake.state, { items: [song("24hrs")], position: 0, playing: true });
  await desktop.player.playOn(mac.network.id);
  await waitFor(() => mac.player.sshHost === undefined, "the Mac leaving SSH");
  expect(mac.player.peer).toBeUndefined();
  expect((await mac.player.state()).playback?.nowPlaying?.name).toBe("24HRS");
  expect(mac.fake.state.playing).toBe(true);
}, 15000);

test("a Peel that controls desktop over SSH stays when the music moves to desktop itself", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop"), laptop = await computer("laptop");
  let switches = 0;
  mac.player.onRetarget = () => void mac.player.applyTarget().then(text => { if (text) switches++; });
  controlOverSsh(mac, desktop);
  await link(mac, desktop); await link(desktop, laptop); await link(mac, laptop);
  Object.assign(laptop.fake.state, { items: [song("a")], position: 0, playing: true });
  await laptop.player.playOn(desktop.network.id);
  await waitFor(() => mac.network.claim.device === desktop.network.id, "the Mac hearing desktop's claim");
  await Bun.sleep(300);
  expect(mac.player.sshHost).toBe("desktop");
  expect(switches).toBe(0);
  expect(desktop.fake.state.playing).toBe(true);
}, 15000);

test("a Peel that starts in SSH control keeps it for an old claim, unless that device plays", async () => {
  for (const playing of [false, true]) {
    const mac = await computer("Mac"), desktop = await computer("desktop");
    mac.player.onRetarget = () => { mac.player.applyTarget(); };
    controlOverSsh(mac, desktop);
    // While the Mac's Peel was closed, desktop's Peel had given the music to the Mac. It is still there.
    Object.assign(mac.fake.state, { items: [song("old")], position: 0, playing });
    desktop.network.claimOutput(mac.network.id);
    await link(mac, desktop);
    await waitFor(() => mac.network.claim.device === mac.network.id && mac.network.claim.generation === 1, "the Mac catching up");
    await Bun.sleep(300);
    expect(mac.player.sshHost).toBe(playing ? undefined : "desktop");
  }
}, 20000);

test("a move the listener chose runs before or after an SSH check, never during it", async () => {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  const mac = await computer("Mac"), desktop = await computer("desktop"), laptop = await computer("laptop");
  // Wired as in index.ts: both go through the model's command queue.
  const model = new Model(api.library, api.player, structuredClone(defaults));
  mac.player.onRetarget = () => void model.retarget(() => mac.player.applyTarget());
  model.onPlayOn = id => mac.player.playOn(id);
  controlOverSsh(mac, desktop, 300);
  await link(mac, desktop); await link(desktop, laptop); await link(mac, laptop);
  Object.assign(desktop.fake.state, { items: [song("m")], position: 0, playing: false });
  Object.assign(laptop.fake.state, { items: [song("l")], position: 0, playing: false });
  // The laptop takes the music, and while the Mac checks it, its listener moves the music here.
  laptop.network.claimOutput(laptop.network.id);
  await waitFor(() => mac.network.claim.device === laptop.network.id, "the Mac hearing the laptop's claim");
  const errors: unknown[] = [];
  model.fail = error => { errors.push(error); };
  await model.playOn(mac.network.id);
  expect(errors).toEqual([]);
  expect(mac.player.sshHost).toBeUndefined();
  expect(mac.network.claim.device).toBe(mac.network.id);
  expect(mac.fake.state.items.length).toBe(1);
}, 15000);

test("a Peel in SSH control stays when the claimed device leaves during the check", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop"), laptop = await computer("laptop");
  mac.player.onRetarget = () => void mac.player.applyTarget();
  controlOverSsh(mac, desktop, 300);
  await link(mac, desktop); await link(desktop, laptop); await link(mac, laptop);
  Object.assign(laptop.fake.state, { items: [song("l")], position: 0, playing: false });
  laptop.network.claimOutput(laptop.network.id);
  await waitFor(() => mac.network.claim.device === laptop.network.id, "the Mac hearing the laptop's claim");
  laptop.network.close();
  await waitFor(() => !mac.network.online(laptop.network.id), "the laptop going offline");
  await Bun.sleep(400);
  expect(mac.player.sshHost).toBe("desktop");
  expect(mac.player.peer).toBeUndefined();
}, 15000);

test("music here does not take the claim from a device whose answer is late", async () => {
  const mac = await computer("Mac", 60000, 100), desktop = await computer("desktop", 60000, 100);
  await link(mac, desktop);
  Object.assign(mac.fake.state, { items: [song("a")], position: 0, playing: true });
  mac.network.claimOutput(mac.network.id);
  await waitFor(() => desktop.network.claim.device === mac.network.id, "desktop following the Mac");
  // The Mac's status answers stop arriving in time, though it still plays.
  const handle = (mac.network as any).handle.bind(mac.network);
  (mac.network as any).handle = async (session: unknown, op: string, body: unknown) => {
    if (op === "status") await Bun.sleep(4500);
    return handle(session, op, body);
  };
  Object.assign(desktop.fake.state, { items: [song("b")], position: 0, playing: true });
  await Bun.sleep(6000);
  expect(desktop.network.claim.device).toBe(mac.network.id);
  expect(mac.fake.state.playing).toBe(true);
}, 20000);

test("a device that plays keeps the claim while another one plays too", async () => {
  const mac = await computer("Mac", 60000, 100), desktop = await computer("desktop", 60000, 100);
  await link(mac, desktop);
  Object.assign(mac.fake.state, { items: [song("a")], position: 0, playing: true });
  mac.network.claimOutput(mac.network.id);
  await waitFor(() => desktop.network.claim.device === mac.network.id, "desktop following the Mac");
  Object.assign(desktop.fake.state, { items: [song("b")], position: 0, playing: true });
  await Bun.sleep(5000);
  expect(desktop.network.claim.device).toBe(mac.network.id);
  expect(mac.fake.state.playing).toBe(true);
}, 15000);

test("music started after pairing makes the other Peels follow", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  mac.player.onRetarget = () => { mac.player.applyTarget(); };
  await link(mac, desktop);
  desktop.fake.state.items = [song("a")];
  await desktop.player.command("/playback/play");
  await waitFor(() => mac.player.peer === desktop.network.id, "the Mac following desktop");
  expect(mac.network.claim).toEqual({ device: desktop.network.id, generation: 1 });
});

test("a failed move back keeps everyone on the device that still plays, and the new device silent", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  mac.player.onRetarget = () => { mac.player.applyTarget(); };
  desktop.player.onRetarget = () => { desktop.player.applyTarget(); };
  await link(mac, desktop);
  Object.assign(mac.fake.state, { items: [song("c1")], position: 0, time: 10, playing: true });
  await mac.player.playOn(desktop.network.id);
  await waitFor(() => desktop.network.claim.device === desktop.network.id && mac.player.peer === desktop.network.id, "desktop playing");
  // From desktop's popup, back to the Mac, which fails to start.
  mac.failImports(true);
  await expect(desktop.player.playOn(mac.network.id)).rejects.toThrow("keeps playing");
  await Bun.sleep(100);
  expect(desktop.fake.state.playing).toBe(true);
  expect(mac.fake.state.playing).toBe(false);
  expect(desktop.network.claim.device).toBe(desktop.network.id);
  expect(mac.network.claim.device).toBe(desktop.network.id);
  expect(mac.player.peer).toBe(desktop.network.id);
});

test("forgetting devices also refuses a handshake that started before", async () => {
  const mac = await computer("Mac");
  const old = mac.network.groupKeys.map(key => ({ ...key }));
  const ephemeral = new Ephemeral(), hello = clientHello(ephemeral, "former-device", "former", old);
  let auth: unknown, closed = false;
  const socket = connect({ host: "127.0.0.1", port: mac.network.port }, () => socket.write(JSON.stringify(hello) + "\n"));
  socket.setEncoding("utf8");
  socket.on("data", (data: string) => { auth ??= clientFinish(ephemeral, old, hello, JSON.parse(data.split("\n")[0]!)).auth; });
  socket.on("close", () => { closed = true; });
  socket.on("error", () => {});
  await waitFor(() => !!auth, "the server's answer");
  await mac.network.forget();
  if (!closed) socket.write(JSON.stringify(auth) + "\n");
  await waitFor(() => closed, "the connection closing");
  expect(mac.network.online("former-device")).toBe(false);
});

test("only one pairing request reaches the screen, and a decline refuses the next", async () => {
  const desktop = await computer("desktop"), first = await computer("first"), second = await computer("second");
  const target = { id: desktop.network.id, name: "desktop", address: "127.0.0.1", port: desktop.network.port, keys: [], seen: Date.now() };
  desktop.network.openForPairing();
  const one = first.network.pairWith(target);
  await waitFor(() => desktop.network.pairing?.state === "confirm", "the first request");
  const two = second.network.pairWith(target);
  await waitFor(() => two.state === "failed", "the second refusal");
  expect(two.message).toContain("pairing with another device");
  expect(desktop.network.pairing?.name).toBe("first");
  desktop.network.pairing!.decline();
  await waitFor(() => one.state === "failed", "the decline");
  const three = second.network.pairWith(target);
  await waitFor(() => three.state === "failed", "the cooldown");
  expect(three.message).toContain("declined a moment ago");
});

test("forgetting devices cancels a pairing that this device already accepted", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  desktop.network.openForPairing();
  const outgoing = mac.network.pairWith({ id: desktop.network.id, name: "desktop", address: "127.0.0.1", port: desktop.network.port, keys: [], seen: Date.now() });
  await waitFor(() => outgoing.state === "confirm" && desktop.network.pairing?.state === "confirm", "codes");
  outgoing.accept();
  await mac.network.forget();
  expect(outgoing.state).toBe("failed");
  desktop.network.pairing?.accept();
  await Bun.sleep(200);
  expect(desktop.network.groupKeys.some(key => mac.network.groupKeys.some(own => own.id === key.id))).toBe(false);
  expect(mac.network.online(desktop.network.id)).toBe(false);
});

test("a handshake still on its way when Peel closes does not open a session", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  desktop.network.merge(mac.network.groupKeys, []);
  desktop.network.connectTo(mac.network.id, "127.0.0.1", mac.network.port);
  desktop.network.close();
  await Bun.sleep(300);
  expect(desktop.network.online(mac.network.id)).toBe(false);
  expect(mac.network.online(desktop.network.id)).toBe(false);
});

test("paired devices learn each other's addresses, and a device is tried at each of them", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  await waitFor(() => JSON.stringify(mac.network.knownList().find(device => device.id === desktop.network.id)?.addresses ?? []) === JSON.stringify(ownAddresses()), "desktop's addresses");
  // A laptop away from home knows desktop by an address that no longer answers and by one that
  // does, as its Tailscale address would.
  const working = ownAddresses()[0];
  if (!working) return;
  const laptop = await computer("laptop", 200);
  laptop.network.merge(desktop.network.groupKeys, [{ id: desktop.network.id, name: "desktop", address: "192.0.2.1", port: desktop.network.port, addresses: [working] }]);
  for (let count = 0; count < 150 && !laptop.network.online(desktop.network.id); count++) await Bun.sleep(100);
  expect(laptop.network.online(desktop.network.id)).toBe(true);
}, 20000);

test("a device found on this network replaces a connection made another way", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  const sessions = () => [...((mac.network as any).sessions.get(desktop.network.id) ?? [])].filter((session: any) => !session.closed);
  expect(sessions().map((session: any) => session.peer.address)).toEqual(["127.0.0.1"]);
  // desktop announces itself on this network at another address, as it would after Tailscale.
  const other = ownAddresses()[0];
  if (!other) return;
  (mac.network as any).connecting.clear();
  (mac.network as any).connect(desktop.network.id, other, desktop.network.port, true);
  await waitFor(() => sessions().length === 1 && sessions()[0].peer.address === other, "the switch");
  expect(mac.network.online(desktop.network.id)).toBe(true);
  await mac.network.request(desktop.network.id, "/call", { method: "pause", args: [] });
});

test("a device that stops answering, as one that went to sleep, counts as offline", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  mac.player.onRetarget = () => { mac.player.applyTarget(); };
  await link(mac, desktop);
  Object.assign(mac.fake.state, { items: [song("c1")], position: 0, playing: true });
  await mac.player.playOn(desktop.network.id);
  // desktop keeps its connection open but answers nothing.
  (desktop.network as any).handle = () => new Promise(() => {});
  for (let count = 0; count < 200 && mac.network.online(desktop.network.id); count++) await Bun.sleep(100);
  expect(mac.network.online(desktop.network.id)).toBe(false);
  await waitFor(() => mac.player.peer === undefined, "the Mac controlling itself");
}, 30000);

test("a device asks for pairing only while the other one has its devices popup open", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  const refused = mac.network.pairWith({ id: desktop.network.id, name: "desktop", address: "127.0.0.1", port: desktop.network.port, keys: [], seen: Date.now() });
  await waitFor(() => refused.state === "failed", "the refusal");
  expect(refused.message).toContain("not open for pairing");
  expect(desktop.network.pairing).toBeUndefined();
});

test("moving the music to the same engine reached another way leaves it playing", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  // The Mac controls desktop's engine already, as it would over SSH, and desktop's engine is also its device.
  const inner = (desktop.fake.engine as any).transport;
  (desktop.fake.engine as any).transport = async (path: string, body?: any) => path === "/state" ? { ...await inner(path, body), instance: "desktop-engine" } : inner(path, body);
  Object.assign(desktop.fake.state, { items: [song("c1")], position: 0, playing: true });
  const { moveMusic } = await import("../src/remote");
  const viaSsh = (path: string, body?: any) => mac.network.request(desktop.network.id, path, body);
  await moveMusic(viaSsh, viaSsh, "desktop over SSH", "desktop");
  expect(desktop.fake.state.playing).toBe(true);
  expect(desktop.fake.state.calls).not.toContain("stop");
  expect(desktop.fake.state.calls).not.toContain("importPlayback");
});

test("a connection that has not proven it is paired cannot send large messages", async () => {
  const mac = await computer("Mac");
  let closed = false;
  const socket = connect({ host: "127.0.0.1", port: mac.network.port }, () => socket.write("x".repeat(64 * 1024)));
  socket.on("close", () => { closed = true; });
  socket.on("error", () => {});
  await waitFor(() => closed, "the connection closing");
});

test("gossip cannot point devices at this computer's own services, or change how another device is reached", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  const fake = { id: "fake-device-1", name: "fake", port: 22, addresses: ["127.0.0.1", "169.254.1.1", "224.0.0.1", "0.0.0.0", "999.1.1.1", "10.0.0.5"], address: "127.0.0.2" };
  mac.network.merge([], [fake], desktop.network.id);
  expect(mac.network.knownList().find(device => device.id === "fake-device-1")).toEqual({ id: "fake-device-1", name: "fake", port: 22, addresses: ["10.0.0.5"] });
  // desktop's own record changes only when desktop sends it.
  const before = JSON.stringify(mac.network.knownList().find(device => device.id === desktop.network.id));
  mac.network.merge([], [{ id: desktop.network.id, name: "desktop", port: 1, addresses: ["10.9.9.9"] }], "fake-device-1");
  expect(JSON.stringify(mac.network.knownList().find(device => device.id === desktop.network.id))).toBe(before);
  expect(onLocalNetwork("127.0.0.1")).toBe(false);
});

test("a second Peel on the same computer leaves the devices to the first, and takes over when it closes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "peel-devices-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const probe = (await import("node:net")).createServer();
  const port: number = await new Promise(resolve => probe.listen(0, "0.0.0.0", () => resolve((probe.address() as any).port)));
  await new Promise(resolve => probe.close(resolve));
  const open = async () => {
    const fake = fakeEngine(), player = new DevicePlayer(undefined, () => {}, fake.engine, async () => {});
    const network = new DeviceNetwork({ local: player.localPlayer(), dir, name: "Mac", port, discovery: false, announceEvery: 100 });
    player.attach(network); await network.start(); cleanup.push(() => network.close());
    return network;
  };
  const first = await open(), second = await open();
  expect(first.active).toBe(true);
  expect(second.active).toBe(false);
  expect(second.id).toBe(first.id);
  expect(second.views()[0]!.note).toContain("Another Peel window");
  await expect(second.forget()).rejects.toThrow("Another Peel window");
  first.close();
  await waitFor(() => second.active, "the second Peel taking over");
});

test("closing waits for the last save, so devices.json holds the current claim and devices", async () => {
  const mac = await computer("Mac");
  // Several changes queue several saves. close() comes right after the last one.
  for (let count = 0; count < 5; count++) mac.network.claimOutput(count % 2 ? mac.network.id : "fake-device-1");
  mac.network.merge([], [{ id: "fake-device-2", name: "phone", port: 1, addresses: ["192.168.1.20"] }]);
  mac.network.claimOutput("fake-device-2");
  await mac.network.close();
  const stored = JSON.parse(await readFile(join(mac.dir, "devices.json"), "utf8"));
  expect(stored.output).toEqual(mac.network.claim);
  expect(stored.output).toEqual({ device: "fake-device-2", generation: 6 });
  expect(stored.known.map((device: { id: string }) => device.id)).toContain("fake-device-2");
  expect((await readdir(mac.dir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
});

test("a status check answers while the engine is slow", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  const inner = (desktop.fake.engine as any).transport;
  (desktop.fake.engine as any).transport = async (path: string, body?: any) => { if (path === "/state") await Bun.sleep(9000); return inner(path, body); };
  await Bun.sleep(11000);
  expect(mac.network.online(desktop.network.id)).toBe(true);
}, 20000);

test("a connection replaced by a better one finishes its requests first", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  const other = ownAddresses()[0];
  if (!other) return;
  const inner = (desktop.fake.engine as any).transport;
  (desktop.fake.engine as any).transport = async (path: string, body?: any) => { if (body?.method === "exportPlayback") await Bun.sleep(500); return inner(path, body); };
  const slow = mac.network.request(desktop.network.id, "/call", { method: "exportPlayback", args: [] });
  (mac.network as any).connecting.clear();
  (mac.network as any).connect(desktop.network.id, other, desktop.network.port, true);
  await expect(slow).resolves.toBeDefined();
});

test("a source that cannot be read keeps the music and the claim where they are", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop"), laptop = await computer("laptop");
  await link(mac, desktop); await link(mac, laptop);
  Object.assign(desktop.fake.state, { items: [song("c1")], position: 0, playing: true });
  mac.player.onRetarget = () => { mac.player.applyTarget(); };
  await mac.player.playOn(desktop.network.id);
  await waitFor(() => mac.player.peer === desktop.network.id, "the Mac controlling desktop");
  const inner = (desktop.fake.engine as any).transport;
  (desktop.fake.engine as any).transport = async (path: string, body?: any) => { if (path === "/state") throw new Error("busy"); return inner(path, body); };
  const claim = mac.network.claim;
  await expect(mac.player.playOn(laptop.network.id)).rejects.toThrow("nothing moved");
  expect(mac.network.claim).toEqual(claim);
  expect(laptop.fake.state.calls).not.toContain("importPlayback");
});

test("a move that loses the new device leaves the old one paused, so they never both play", async () => {
  const { moveMusic } = await import("../src/remote");
  const { unanswered } = await import("../src/devices");
  const source = fakeEngine(), destination = fakeEngine();
  Object.assign(source.state, { items: [song("c1")], position: 0, playing: true });
  const lost = async (path: string, body?: any) => { if (body?.method === "importPlayback") throw unanswered("Lost the connection to desktop."); return (destination.engine as any).transport(path, body); };
  await expect(moveMusic((source.engine as any).transport, lost, "this computer", "desktop", true)).rejects.toThrow("paused on this computer");
  expect(source.state.playing).toBe(false);
  expect(source.state.calls).not.toContain("resume");
});

test("a library song's favourite does not spill onto its catalog song or other library copies", async () => {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  const snapshot = api.player.snapshot.bind(api.player);
  api.player.snapshot = async () => ({ ...await snapshot(), nowPlaying: { name: "Soma", playParams: { id: "i.mine", catalogId: "c.soma" }, inFavorites: true } });
  const model = new Model(api.library, api.player, structuredClone(defaults));
  model.items = [
    { id: "i.mine", type: "library-songs", name: "Soma", artist: "", album: "", duration: 1, catalogId: "c.soma", loved: false },
    { id: "c.soma", type: "songs", name: "Soma", artist: "", album: "", duration: 1, loved: false },
    { id: "i.copy", type: "library-songs", name: "Soma", artist: "", album: "", duration: 1, catalogId: "c.soma", loved: false },
  ];
  await model.refresh();
  expect(model.items.map(item => item.loved)).toEqual([true, false, false]);
});

test("a device whose first message after the handshake is large still connects", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  // Sixty devices of gossip make the first key exchange far larger than the handshake limit.
  mac.network.merge([], Array.from({ length: 60 }, (_, index) => ({ id: `device-${String(index).padStart(4, "0")}-x`, name: `Device number ${index} with a long name`, port: 10770, addresses: ["10.1.2.3", "10.1.2.4", "10.1.2.5"] })), "someone");
  await link(mac, desktop);
  await waitFor(() => desktop.network.knownList().length >= 60, "the gossip");
});

test("a device that loses its listener stops handling devices", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  (mac.network as any).server.emit("error", Object.assign(new Error("too many files"), { code: "EMFILE" }));
  expect(mac.network.active).toBe(false);
  await waitFor(() => !desktop.network.online(mac.network.id), "the old connection closing");
});

test("a replaced connection also finishes what the other device asked", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  const inner = (mac.fake.engine as any).transport;
  (mac.fake.engine as any).transport = async (path: string, body?: any) => { if (body?.method === "exportPlayback") await Bun.sleep(600); return inner(path, body); };
  const slow = desktop.network.request(mac.network.id, "/call", { method: "exportPlayback", args: [] });
  await Bun.sleep(50);
  const session = [...(mac.network as any).sessions.get(desktop.network.id)][0];
  session.retire();
  await expect(slow).resolves.toBeDefined();
});

test("forgetting devices starts claims again, and no device list grows past its limit", async () => {
  const mac = await computer("Mac");
  // A paired device sent the highest generation it may: a day ahead of the clock.
  const highest = Math.floor(Date.now() / 1000) + 24 * 60 * 60 - 5;
  mac.network.adopt({ device: "someone-else", generation: highest });
  expect(mac.network.claim).toEqual({ device: "someone-else", generation: highest });
  await mac.network.forget();
  expect(mac.network.claim).toEqual({ device: mac.network.id, generation: 1 });
  for (let index = 0; index < 70; index++) mac.network.remember({ id: `device-${String(index).padStart(4, "0")}-x`, name: "x" });
  expect(mac.network.knownList().length).toBe(64);
});

test("a move whose new device cannot confirm it paused leaves the old one paused", async () => {
  const { moveMusic } = await import("../src/remote");
  const source = fakeEngine(), destination = fakeEngine();
  Object.assign(source.state, { items: [song("c1")], position: 0, playing: true });
  const broken = async (path: string, body?: any) => {
    if (body?.method === "importPlayback") { destination.state.playing = true; throw new Error("The playback engine returned HTTP 500."); }
    if (body?.method === "pause") throw new Error("Peel's playback engine is not running.");
    return (destination.engine as any).transport(path, body);
  };
  await expect(moveMusic((source.engine as any).transport, broken, "this computer", "desktop", true)).rejects.toThrow("Could not confirm");
  expect(source.state.playing).toBe(false);
});

test("a device list never makes Peel connect to this computer itself", async () => {
  const own = ownAddresses()[0];
  if (!own) return;
  const dir = await mkdtemp(join(tmpdir(), "peel-devices-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let reached = false;
  const service = (await import("node:net")).createServer(socket => { reached = true; socket.destroy(); });
  const port: number = await new Promise(resolve => service.listen(0, "0.0.0.0", () => resolve((service.address() as any).port)));
  cleanup.push(() => new Promise(resolve => service.close(resolve)));
  const fake = fakeEngine(), player = new DevicePlayer(undefined, () => {}, fake.engine, async () => {});
  const network = new DeviceNetwork({ local: player.localPlayer(), dir, name: "Mac", port: 0, discovery: false, announceEvery: 100 });
  await network.start(); cleanup.push(() => network.close());
  network.merge([], [{ id: "planted-device", name: "planted", port, addresses: [own] }], "someone");
  await Bun.sleep(600);
  expect(reached).toBe(false);
});

test("large messages are compressed, keys never are, and a small message cannot unpack into a huge one", async () => {
  const { deflateRawSync } = await import("node:zlib");
  const key = Buffer.alloc(32, 3);
  const queue = { items: Array.from({ length: 300 }, (_, index) => ({ id: `i.${index}`, name: `Song ${index}`, artwork: "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/{w}x{h}bb.jpg" })) };
  const compressed = new Cipher(key, key).seal(queue, true), plain = new Cipher(key, key).seal(queue, false);
  expect(compressed.length * 5).toBeLessThan(plain.length);
  expect(new Cipher(key, key).open(compressed)).toEqual(queue);
  // A session never compresses a message that carries group keys.
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  const sent: string[] = [];
  const session = [...(mac.network as any).sessions.get(desktop.network.id)][0];
  const seal = session.cipher.seal.bind(session.cipher);
  session.cipher.seal = (value: unknown, compress?: boolean) => { if (compress) sent.push(JSON.stringify(value)); return seal(value, compress); };
  await (mac.network as any).sync(session);
  expect(sent.some(text => text.includes('"key":'))).toBe(false);
  // A compressed bomb is refused.
  const bomb = Buffer.concat([Buffer.from("z"), deflateRawSync(Buffer.alloc(64 * 1024 * 1024, 32))]);
  const { createCipheriv } = await import("node:crypto");
  const cipher = createCipheriv("aes-256-gcm", key, Buffer.alloc(12));
  const sealed = Buffer.concat([cipher.update(bomb), cipher.final(), cipher.getAuthTag()]).toString("base64url");
  expect(() => new Cipher(key, key).open(sealed)).toThrow();
});

test("the player says when the device that plays cannot be reached", async () => {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  api.player.snapshot = async () => ({ state: "stopped", nowPlaying: null, time: { currentTime: 0, duration: 0 }, volume: 0.5, repeatMode: "none", shuffleMode: false });
  const app = await createTestRenderer({ width: 120, height: 36 }); cleanup.push(() => app.renderer.destroy());
  const model = new Model(api.library, api.player, structuredClone(defaults));
  model.devices = [
    { id: "self-id", name: "Mac", self: true, paired: true, online: true, output: false },
    { id: "desktop-id", name: "desktop", self: false, paired: true, online: false, output: true },
  ];
  const ui = new PeelUI(app.renderer, model); cleanup.push(() => ui.dispose());
  await model.start(); await app.flush();
  expect(app.captureCharFrame()).toContain("desktop plays the music, but this Peel cannot reach it");
});

test("an older connection that stops answering is closed too", async () => {
  const mac = await computer("Mac"), desktop = await computer("desktop");
  await link(mac, desktop);
  const sessions = (mac.network as any).sessions;
  const old = [...sessions.get(desktop.network.id)][0];
  // A second, newer connection, as after the Mac changed networks. Peel opens no second connection
  // while one works, so the old one is set aside while the new one opens.
  sessions.delete(desktop.network.id);
  mac.network.connectTo(desktop.network.id, "127.0.0.1", desktop.network.port);
  await waitFor(() => sessions.get(desktop.network.id)?.size === 1, "a second connection");
  sessions.get(desktop.network.id).add(old);
  // The old one stops answering.
  old.request = () => Promise.reject(new Error("no answer"));
  for (let count = 0; count < 120 && !old.closed; count++) await Bun.sleep(100);
  expect(old.closed).toBe(true);
  expect(mac.network.online(desktop.network.id)).toBe(true);
}, 20000);
