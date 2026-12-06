// The settings page, the engine's stream quality, and release updates.
import { afterEach, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, readPreferences, savePreferences, saveTerminalConfig, type Preferences } from "../src/config";
import { Model } from "../src/model";
import { PeelUI } from "../src/ui";
import { fixture } from "./fixture";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function settings(lossless = false) {
  // A hi-res host, on this computer or another, reports that it plays lossless.
  const api = fixture(lossless ? { version: "hires" } : {}); cleanup.push(() => api.server.stop(true));
  // The stream qualities the engine was told to use.
  const qualities = () => api.commands.filter(call => call.method === "quality").map(call => call.args[0]);
  const app = await createTestRenderer({ width: 120, height: 36 }); cleanup.push(() => app.renderer.destroy());
  const saved: Preferences[] = [];
  const model = new Model(api.library, api.player, structuredClone(defaults), async value => { saved.push(structuredClone(value)); });
  const channels: string[] = [];
  model.onChannel = () => channels.push(model.preferences.channel);
  const ui = new PeelUI(app.renderer, model); cleanup.push(() => ui.dispose());
  await model.start(); await model.refresh();
  await model.open("settings"); ui.tracks.focus(); await app.flush();
  return { ...app, model, ui, saved, qualities, channels };
}

test("the settings page switches quality, update channel, and hearts, and saves each", async () => {
  const app = await settings();
  expect(app.model.navigation().map(item => item.id)).toContain("settings");
  let frame = app.captureCharFrame();
  for (const text of ["Audio quality", "High  256 kbps", "Updates", "Stable", "Hearts in Favourite Songs", "Hidden"]) expect(frame).toContain(text);
  app.mockInput.pressEnter();
  await Bun.sleep(20); await app.flush();
  // The saved quality goes to the player when it connects, then the change.
  expect(app.qualities()).toEqual(["high", "standard"]);
  expect(app.captureCharFrame()).toContain("Standard  64 kbps");
  app.mockInput.pressKey("j"); app.mockInput.pressEnter();
  await Bun.sleep(20); await app.flush();
  expect(app.channels).toEqual(["nightly"]);
  frame = app.captureCharFrame();
  expect(frame).toContain("Nightly");
  // The update row sits between the channel and the hearts.
  app.mockInput.pressKey("j"); app.mockInput.pressKey("j"); app.mockInput.pressEnter();
  await Bun.sleep(20); await app.flush();
  expect(app.saved.at(-1)).toMatchObject({ quality: "standard", channel: "nightly", heartsInFavourites: true });
  expect(app.captureCharFrame()).toContain("Shown");
});

// Issue #78: Peel's menu entry opens Ghostty with ghostty.conf, which follows the Text size row.
test.skipIf(process.platform === "win32")("the text size row cycles sizes, and the Ghostty config follows it", async () => {
  const app = await settings();
  expect(app.captureCharFrame()).toContain("Ghostty's");
  for (let row = 0; row < 4; row++) app.mockInput.pressKey("j");
  app.mockInput.pressEnter(); await Bun.sleep(20); await app.flush();
  expect(app.saved.at(-1)!.textSize).toBe(10);
  expect(app.captureCharFrame()).toContain("10 pt");
  const dir = await mkdtemp(join(tmpdir(), "peel-terminal-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await saveTerminalConfig(app.saved.at(-1)!, dir);
  expect(await readFile(join(dir, "ghostty.conf"), "utf8")).toContain("\nfont-size = 10\n");
  await saveTerminalConfig({ ...app.saved.at(-1)!, textSize: 0 }, dir);
  expect(await readFile(join(dir, "ghostty.conf"), "utf8")).not.toContain("font-size");
});

test.skipIf(process.platform === "win32")("a failed Ghostty config write saves no text size, and a start writes it again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "peel-terminal-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  // Something in the way of ghostty.conf: neither file changes, and the save fails as a whole.
  await mkdir(join(dir, "ghostty.conf"));
  await expect(savePreferences({ ...defaults, textSize: 14 }, defaults, dir)).rejects.toThrow();
  expect((await readPreferences(dir)).textSize).toBe(0);
  // Once it is out of the way the save works, and a start rewrites the config from layout.json.
  await rm(join(dir, "ghostty.conf"), { recursive: true });
  await savePreferences({ ...defaults, textSize: 14 }, defaults, dir);
  await writeFile(join(dir, "ghostty.conf"), "stale\n");
  await saveTerminalConfig(await readPreferences(dir), dir);
  expect(await readFile(join(dir, "ghostty.conf"), "utf8")).toContain("\nfont-size = 14\n");
});

test("with hi-res, the quality setting shows lossless and changes nothing", async () => {
  const app = await settings(true);
  const frame = app.captureCharFrame();
  expect(frame).toContain("Hi-Res Lossless");
  expect(frame).not.toContain("256 kbps");
  app.mockInput.pressEnter();
  await Bun.sleep(20); await app.flush();
  expect(app.saved).toEqual([]);
  // A lossless player is never told an AAC quality, also not the saved one when it connects.
  expect(app.qualities()).toEqual([]);
  expect(app.model.status).toContain("lossless");
});

test("the engine client follows the backend that answers", async () => {
  const { Engine } = await import("../src/engine");
  let version = "hires";
  const calls: unknown[] = [];
  const engine = new Engine(undefined, async (path, body) => { if (path === "/state") return { ready: true, signIn: false, version }; calls.push(body); return null; });
  await engine.state();
  expect(engine.lossless).toBe(true);
  await engine.setQuality("standard");
  expect(calls).toEqual([]);
  version = "web-engine-hash";
  await engine.state();
  expect(engine.lossless).toBe(false);
  await engine.setQuality("standard");
  expect(calls).toEqual([{ method: "quality", args: ["standard"] }]);
});

test("a started engine gets the saved quality", async () => {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  const model = new Model(api.library, api.player, { ...structuredClone(defaults), quality: "standard" });
  await model.refresh();
  await Bun.sleep(10);
  expect(api.commands.filter(call => call.method === "quality").map(call => call.args[0])).toEqual(["standard"]);
});

// A stand-in for GitHub's releases API, serving one release per channel from real archives.
async function releases() {
  const dir = await mkdtemp(join(tmpdir(), "peel-releases-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const builds: Record<string, { archive: Uint8Array<ArrayBuffer>; binary?: Uint8Array<ArrayBuffer>; version: string; sum?: string }> = {};
  const name = (await import("../src/update")).binaryArchive();
  // binary adds this computer's compiled archive: a peel file, the engine and a version.json that
  // records the host's hash, as scripts/package.ts writes them.
  async function build(channel: string, version: string, engine = "engine", host = "host", binary = false) {
    const source = join(dir, `src-${version}`);
    await mkdir(join(source, "src"), { recursive: true });
    await mkdir(join(source, "engine"), { recursive: true });
    for (const name of ["engine.js", "main.js"]) await writeFile(join(source, "engine", name), `// ${engine} ${name}\n`);
    await writeFile(join(source, "package.json"), JSON.stringify({ name: "peel-fixture", version: "0.0.0", private: true }));
    await writeFile(join(source, "version.json"), JSON.stringify({ version, channel, commit: "abcdef1234", date: "2026-11-06" }));
    await writeFile(join(source, "src", "index.ts"), "console.log('peel')\n");
    // The hi-res host's code, which src/build.ts hashes from src/hires.ts and its imports.
    await writeFile(join(source, "src", "hires.ts"), 'import { part } from "./host-part";\n');
    await writeFile(join(source, "src", "host-part.ts"), `export const part = ${JSON.stringify(host)};\n`);
    if (Bun.spawnSync([process.execPath, "install"], { cwd: source }).exitCode) throw new Error("bun install failed");
    const archive = join(dir, `${version}.tar.gz`);
    if (Bun.spawnSync(["tar", "-czf", archive, "-C", source, "."]).exitCode) throw new Error("tar failed");
    builds[channel] = { archive: new Uint8Array(await Bun.file(archive).arrayBuffer()), version };
    if (!binary) return;
    const compiled = join(dir, `bin-${version}`);
    await mkdir(join(compiled, "engine"), { recursive: true });
    for (const name of ["engine.js", "main.js"]) await writeFile(join(compiled, "engine", name), `// ${engine} ${name}\n`);
    await writeFile(join(compiled, "peel"), "#!/bin/sh\necho compiled\n", { mode: 0o755 });
    await writeFile(join(compiled, "version.json"), JSON.stringify({ version, channel, commit: "abcdef1234", date: "2026-11-06", hires: `hash of ${host}` }));
    const file = join(dir, `${version}-binary.tar.gz`);
    if (Bun.spawnSync(["tar", "-czf", file, "-C", compiled, "."]).exitCode) throw new Error("tar failed");
    builds[channel]!.binary = new Uint8Array(await Bun.file(file).arrayBuffer());
  }
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ port: 0, fetch(request): Response {
    const url = new URL(request.url), [, , channel, file] = url.pathname.split("/");
    const base: string = `http://127.0.0.1:${server.port}/files`;
    const assets = (channel: string) => ["peel.tar.gz", "SHASUMS256.txt", "version.json", ...builds[channel]?.binary ? [name] : []].map(asset => ({ name: asset, browser_download_url: `${base}/${channel}/${asset}` }));
    // As on GitHub, the engine's release is the "latest" one and has no Peel files.
    const engine = { tag_name: "engine-v44.5.1+wvcus", prerelease: false, assets: [{ name: "SHASUMS256.txt", browser_download_url: `${base}/engine/SHASUMS256.txt` }] };
    if (url.pathname === "/releases/latest") return Response.json(engine);
    if (url.pathname === "/releases") return Response.json([
      ...builds.nightly ? [{ tag_name: "nightly", prerelease: true, assets: assets("nightly") }] : [],
      engine,
      ...builds.stable ? [{ tag_name: `v${builds.stable.version}`, prerelease: false, assets: assets("stable") }] : [],
    ]);
    if (url.pathname === "/releases/tags/nightly") return builds.nightly ? Response.json({ tag_name: "nightly", prerelease: true, assets: assets("nightly") }) : new Response("", { status: 404 });
    const release = builds[channel ?? ""];
    if (!release) return new Response("", { status: 404 });
    if (file === "peel.tar.gz") return new Response(release.archive);
    if (file === name && release.binary) return new Response(release.binary);
    if (file === "version.json") return Response.json({ version: release.version, channel, commit: "abcdef1234", date: "2026-11-06" });
    const sum = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    return new Response(`${release.sum ?? sum(release.archive)}  peel.tar.gz\n${release.binary ? `${release.sum ?? sum(release.binary)}  ${name}\n` : ""}`);
  } });
  cleanup.push(() => server.stop(true));
  process.env.PEEL_RELEASES_API = `http://127.0.0.1:${server.port}/releases`;
  const update = await import(`../src/update.ts?api=${server.port}`) as typeof import("../src/update");
  return { dir, build, builds, update };
}

test("a release installs beside the running one and becomes current, and a damaged one is refused", async () => {
  const { dir, build, builds, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.20261106.abcdef1");
  const root = join(dir, "install");
  const stable = await update.latestRelease("stable");
  expect(stable.version).toBe("0.2.0");
  await update.installRelease(stable, root);
  expect(await readFile(join(root, "current"), "utf8")).toBe("0.2.0");
  expect(existsSync(join(root, "versions", "0.2.0", "src", "index.ts"))).toBe(true);
  expect(update.installRoot(join(root, "versions", "0.2.0"))).toBe(root);
  expect(update.installRoot(join(dir, "checkout"))).toBeUndefined();
  // Switching to nightly installs its build and keeps the stable one as current until it is ready.
  builds.nightly!.sum = "0".repeat(64);
  await expect(update.installRelease(await update.latestRelease("nightly"), root)).rejects.toThrow("checksum");
  expect(await readFile(join(root, "current"), "utf8")).toBe("0.2.0");
  expect(existsSync(join(root, "versions", "0.3.0-nightly.20261106.abcdef1"))).toBe(false);
  builds.nightly!.sum = undefined;
  await update.installRelease(await update.latestRelease("nightly"), root);
  expect(await readFile(join(root, "current"), "utf8")).toBe("0.3.0-nightly.20261106.abcdef1");
});

test.skipIf(process.platform === "win32")("a release with this computer's binary installs it without Bun, and a restart starts the binary", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.test", "engine", "new host", true);
  const root = join(dir, "install"), running = join(root, "versions", "0.2.0");
  await update.installRelease(await update.latestRelease("stable"), root);
  const nightly = await update.latestRelease("nightly");
  expect(nightly.binary).toBe(true);
  await update.installRelease(nightly, root);
  const folder = join(root, "versions", "0.3.0-nightly.test");
  expect(existsSync(join(folder, "peel"))).toBe(true);
  expect(existsSync(join(folder, "node_modules"))).toBe(false);
  // The source release's window restarts into the binary, and the host's code counts as changed.
  expect(update.restartCommand("0.3.0-nightly.test", running, ["--debug"])).toEqual({ cmd: [join(folder, "peel"), "--debug"], cwd: folder, env: {} });
  expect((await update.readyVersion(running)).newHires).toBe(true);
});

test.skipIf(process.platform === "win32")("the binary of an installed source version goes beside it, a broken folder is replaced, and a failed launcher keeps current", async () => {
  const { dir, build, update } = await releases();
  const root = join(dir, "install"), folder = join(root, "versions", "0.2.0");
  // An install from before Peel was compiled: the source archive of 0.2.0.
  await build("stable", "0.2.0");
  await update.installRelease(await update.latestRelease("stable"), root);
  expect(existsSync(join(folder, "src", "index.ts"))).toBe(true);
  // The same version's release gains a binary, which the source copy, maybe running, gets beside it.
  await build("stable", "0.2.0", "engine", "host", true);
  const binary = await update.latestRelease("stable");
  await update.installRelease(binary, root);
  expect(existsSync(join(folder, "peel"))).toBe(true);
  expect(existsSync(join(folder, "src", "index.ts"))).toBe(true);
  // A folder that lost its binary gets a new copy.
  await rm(join(folder, "peel"));
  await update.installRelease(binary, root);
  expect(existsSync(join(folder, "peel"))).toBe(true);
  expect(readdirSync(join(root, "versions"))).toEqual(["0.2.0"]);
  // A folder in the binary's place, in the source copy, gives way to the binary.
  await rm(join(folder, "peel"));
  await mkdir(join(folder, "peel"));
  await update.installRelease(binary, root);
  expect(statSync(join(folder, "peel")).isFile()).toBe(true);
  expect(existsSync(join(folder, "src", "index.ts"))).toBe(true);
  // So does a binary for another CPU, left by another computer that shares the folder.
  const elf = Buffer.alloc(64); elf.writeUInt32BE(0x7f454c46, 0); elf.writeUInt16LE(process.arch === "arm64" ? 62 : 183, 18);
  await writeFile(join(folder, "peel"), elf, { mode: 0o755 });
  await update.installRelease(binary, root);
  expect(readFileSync(join(folder, "peel"), "utf8")).toStartWith("#!/bin/sh");
  // So does one whose binary cannot run.
  await chmod(join(folder, "peel"), 0o644);
  await update.installRelease(binary, root);
  expect(statSync(join(folder, "peel")).mode & 0o111).not.toBe(0);
  // A source-only release of the same version replaces the folder, but when the launcher cannot
  // be written the folder with the working binary comes back.
  await rm(join(folder, "src"), { recursive: true });
  await build("stable", "0.2.0");
  await expect(update.installRelease(await update.latestRelease("stable"), root, undefined, async () => { throw new Error("no launcher"); })).rejects.toThrow("no launcher");
  expect(statSync(join(folder, "peel")).isFile()).toBe(true);
  expect(existsSync(join(folder, "src"))).toBe(false);
  expect(readdirSync(join(root, "versions"))).toEqual(["0.2.0"]);
  // When the launcher cannot be replaced, current keeps naming the version that runs.
  await build("nightly", "0.3.0-nightly.test", "engine", "host", true);
  await expect(update.installRelease(await update.latestRelease("nightly"), root, undefined, async () => { throw new Error("no launcher"); })).rejects.toThrow("no launcher");
  expect(readFileSync(join(root, "current"), "utf8")).toBe("0.2.0");
  // An install killed between moving the folder aside and putting the new one in leaves only the
  // old copy, which the next install puts back, also one of another version. Leftovers of other
  // killed installs go, and a version whose name ends like a leftover is not one.
  await writeFile(join(folder, "kept"), "");
  await rename(folder, `${folder}~123.old`);
  await mkdir(join(root, "versions", "0.3.0-nightly.test~456.partial"));
  await mkdir(join(root, "versions", "1.2.3-beta.999999.old"));
  await rm(join(root, "versions", "0.3.0-nightly.test"), { recursive: true });
  await update.installRelease(await update.latestRelease("nightly"), root);
  expect(existsSync(join(folder, "kept"))).toBe(true);
  expect(readdirSync(join(root, "versions")).sort()).toEqual(["0.2.0", "0.3.0-nightly.test", "1.2.3-beta.999999.old"]);
});

test("installs into one root wait for each other, and a lock whose process ended is taken over", async () => {
  const { dir, update } = await releases();
  const root = join(dir, "locked"), order: string[] = [];
  const job = (name: string) => update.withInstallLock(root, async () => { order.push(`${name} in`); await Bun.sleep(100); order.push(`${name} out`); });
  await Promise.all([job("a"), job("b")]);
  // Either may go first, but never both at once.
  expect(order.map(step => step.split(" ")[1])).toEqual(["in", "out", "in", "out"]);
  expect(order[0].split(" ")[0]).toBe(order[1].split(" ")[0]);
  // The lock is free again; its file stays.
  const { tryLockFile } = await import("../src/file-lock");
  const free = tryLockFile(join(root, "install.lock"));
  expect(free).toBeDefined();
  free!();
  // Another process holds it until it is killed, without a chance to clean up.
  const lockModule = join(import.meta.dir, "..", "src", "file-lock.ts");
  const holder = Bun.spawn([process.execPath, "-e", `const { tryLockFile } = await import(${JSON.stringify(lockModule)}); console.log(tryLockFile(${JSON.stringify(join(root, "install.lock"))}) ? "held" : "busy"); await Bun.sleep(30000);`], { stdout: "pipe" });
  try {
    const reader = holder.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toStartWith("held");
    expect(tryLockFile(join(root, "install.lock"))).toBeUndefined();
    holder.kill("SIGKILL"); await holder.exited;
    expect(await update.withInstallLock(root, async () => "taken")).toBe("taken");
  } finally { holder.kill(); }
});

test("an update waiting for another install looks the release up once it may install", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.a");
  const root = join(dir, "install"), running = join(root, "versions", "0.2.0");
  await update.installRelease(await update.latestRelease("stable"), root);
  // Another install holds the lock while the check starts, and installs a newer nightly.
  let check: Promise<unknown> | undefined;
  await update.withInstallLock(root, async () => {
    check = update.checkForUpdate("nightly", true, Date.now(), running);
    await Bun.sleep(300);
    await build("nightly", "0.3.0-nightly.b");
    await update.installRelease(await update.latestRelease("nightly"), root);
  });
  await check;
  expect(await readFile(join(root, "current"), "utf8")).toBe("0.3.0-nightly.b");
});

test("a binary counts as this computer's only when it is built for its system and CPU", async () => {
  const { fitsHere } = await import("../src/update");
  expect(fitsHere(process.execPath)).toBe(true);
  const other = process.arch === "arm64" ? "x64" : "arm64";
  expect(fitsHere(process.execPath, process.platform, other)).toBe(false);
  const dir = await mkdtemp(join(tmpdir(), "peel-fits-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "script"), "#!/bin/sh\n");
  expect(fitsHere(join(dir, "script"))).toBe(true);
  await writeFile(join(dir, "empty"), "");
  expect(fitsHere(join(dir, "empty"))).toBe(false);
  expect(fitsHere(join(dir, "missing"))).toBe(false);
});

test("a channel without a release says so", async () => {
  const { update } = await releases();
  await expect(update.latestRelease("nightly")).rejects.toThrow("no nightly release");
  // The engine's release and the nightly prerelease are not stable releases.
  await expect(update.latestRelease("stable")).rejects.toThrow("no stable release");
});


test("switching channels back before reopening restores the running release", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.test");
  const root = join(dir, "install"), running = join(root, "versions", "0.2.0");
  await update.installRelease(await update.latestRelease("stable"), root);
  await update.checkForUpdate("nightly", true, Date.now(), running);
  expect(await readFile(join(root, "current"), "utf8")).toBe("0.3.0-nightly.test");
  await update.checkForUpdate("stable", true, Date.now(), running);
  expect(await readFile(join(root, "current"), "utf8")).toBe("0.2.0");
});

test("an update already running never says it starts on the next launch", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.test");
  const root = join(dir, "install");
  await update.installRelease(await update.latestRelease("stable"), root);
  await update.checkForUpdate("nightly", true, Date.now(), join(root, "versions", "0.2.0"));
  const result = await update.checkForUpdate("nightly", false, Date.now(), join(root, "versions", "0.3.0-nightly.test"));
  expect(result.message).not.toContain("next time");
  expect(result.message).toContain("newest nightly");
});

test("rapid channel changes finish with the last chosen release", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.test");
  const root = join(dir, "install"), running = join(root, "versions", "0.2.0");
  await update.installRelease(await update.latestRelease("stable"), root);
  await Promise.all([update.checkForUpdate("nightly", true, Date.now(), running), update.checkForUpdate("stable", true, Date.now(), running)]);
  expect(await readFile(join(root, "current"), "utf8")).toBe("0.2.0");
});

test("the update row checks now, and offers a restart once a newer Peel is ready", async () => {
  const app = await settings();
  let checks = 0, restarts = 0;
  app.model.onCheckUpdate = () => { checks++; };
  app.model.onRestart = () => { restarts++; };
  app.model.update = { installed: true, version: "0.2.0", message: "Peel 0.2.0, the newest stable build." };
  app.model.changed(); await app.flush();
  expect(app.captureCharFrame()).toContain("Check for updates");
  app.mockInput.pressKey("j"); app.mockInput.pressKey("j"); app.mockInput.pressEnter();
  await Bun.sleep(20);
  expect(checks).toBe(1);

  app.model.update = { ...app.model.update, ready: "0.3.0", newEngine: false };
  app.model.changed(); await app.flush();
  let frame = app.captureCharFrame();
  for (const text of ["Restart to update", "0.3.0", "The music keeps playing"]) expect(frame).toContain(text);
  // A new engine stops the music only when this computer plays it.
  app.model.update = { ...app.model.update, newEngine: true };
  app.model.changed(); await app.flush();
  expect(app.captureCharFrame()).toContain("The music keeps playing");
  app.model.playsLocally = () => true;
  app.model.changed(); await app.flush();
  frame = app.captureCharFrame();
  expect(frame).toContain("The music stops and the queue clears");
  app.mockInput.pressEnter();
  await Bun.sleep(20);
  expect({ checks, restarts }).toEqual({ checks: 1, restarts: 1 });
});

test("an installed update is ready for a restart, which says whether the engine changes", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.test");
  const root = join(dir, "install"), running = join(root, "versions", "0.2.0");
  await update.installRelease(await update.latestRelease("stable"), root);
  expect(await update.readyVersion(running)).toEqual({});
  const result = await update.checkForUpdate("nightly", true, Date.now(), running);
  expect({ ready: result.ready, older: result.older, newEngine: result.newEngine, newHires: result.newHires }).toEqual({ ready: "0.3.0-nightly.test", older: false, newEngine: false, newHires: false });
  expect(update.restartCommand("0.3.0-nightly.test", running).cwd).toBe(join(root, "versions", "0.3.0-nightly.test"));
  // A cached check still reports it.
  expect((await update.checkForUpdate("nightly", false, Date.now(), running)).ready).toBe("0.3.0-nightly.test");

  await build("nightly", "0.4.0-nightly.test", "changed engine");
  expect(await update.checkForUpdate("nightly", true, Date.now(), running)).toMatchObject({ ready: "0.4.0-nightly.test", newEngine: true });
  // Switching back to the running release leaves nothing to restart into.
  expect((await update.checkForUpdate("stable", true, Date.now(), running)).ready).toBeUndefined();
});

test("an update whose hi-res host changed says that the restart interrupts hi-res", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.test", "engine", "changed host");
  const root = join(dir, "install"), running = join(root, "versions", "0.2.0");
  await update.installRelease(await update.latestRelease("stable"), root);
  const result = await update.checkForUpdate("nightly", true, Date.now(), running);
  expect({ ready: result.ready, newEngine: result.newEngine, newHires: result.newHires }).toEqual({ ready: "0.3.0-nightly.test", newEngine: false, newHires: true });
  // An older version leaves a newer host running, so switching back does not interrupt it.
  const newest = join(root, "versions", "0.3.0-nightly.test");
  expect(await update.checkForUpdate("stable", true, Date.now(), newest)).toMatchObject({ ready: "0.2.0", older: true, newHires: false });
});

test("the restart row says when hi-res playback restarts", async () => {
  const app = await settings(true);
  app.model.update = { installed: true, version: "0.2.0", message: "", ready: "0.3.0", newEngine: false, newHires: true };
  app.model.playsLocally = () => true;
  app.model.changed(); await app.flush();
  expect(app.captureCharFrame()).toContain("because hi-res playback restarts too");
  app.model.update = { ...app.model.update, newHires: false };
  app.model.changed(); await app.flush();
  expect(app.captureCharFrame()).toContain("The music keeps playing");
});

test("switching to an older release offers a switch, not an update", async () => {
  const { dir, build, update } = await releases();
  await build("stable", "0.2.0"); await build("nightly", "0.3.0-nightly.20261106.2d4205c");
  const root = join(dir, "install"), running = join(root, "versions", "0.3.0-nightly.20261106.2d4205c");
  await update.installRelease(await update.latestRelease("nightly"), root);
  const result = await update.checkForUpdate("stable", true, Date.now(), running);
  expect({ ready: result.ready, older: result.older }).toEqual({ ready: "0.2.0", older: true });
});

test("a later nightly from the same day is newer, whatever its commit hash", async () => {
  const { dir, build, update } = await releases();
  await build("nightly", "0.1.0-nightly.20261106.2d4205c");
  const root = join(dir, "install"), running = join(root, "versions", "0.1.0-nightly.20261106.2d4205c");
  await update.installRelease(await update.latestRelease("nightly"), root);
  // A numeric hash sorts before a lettered one in semver, which must not make it older.
  await build("nightly", "0.1.0-nightly.20261106.4417365");
  const result = await update.checkForUpdate("nightly", true, Date.now(), running);
  expect({ ready: result.ready, older: result.older }).toEqual({ ready: "0.1.0-nightly.20261106.4417365", older: false });
});

test("a restart keeps its arguments but not the saved output choice, and versions show short", async () => {
  const { dir, update } = await releases();
  const running = join(dir, "install", "versions", "0.2.0");
  expect(update.restartCommand("0.3.0", running, ["--remote", "main", "--debug"]).cmd.slice(1)).toEqual(["src/index.ts", "--debug"]);
  expect(update.restartCommand("0.3.0", running, ["--local"]).cmd.slice(1)).toEqual(["src/index.ts"]);
  expect(() => update.restartCommand("0.3.0", join(dir, "checkout"))).toThrow("source folder");
  expect(update.shortVersion("0.1.0-nightly.20261106.4417365")).toBe("0.1.0 nightly 4417365");
  expect(update.shortVersion("0.2.0")).toBe("0.2.0");
});
