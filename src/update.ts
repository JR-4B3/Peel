// Release installs and updates. A release has one archive per system, peel-<system>-<cpu>.tar.gz,
// holding the compiled peel binary with Bun built in (src/app.ts), and peel.tar.gz with the source
// for Peels from before that, which install it with bun install. An installed Peel lives in
// <root>/versions/<version>, and <root>/current names the version the launcher starts. Updates
// unpack beside it and switch current, so the running Peel is never changed. A source checkout has
// no version.json and updates through git instead.
import { accessSync, closeSync, constants, existsSync, openSync, readSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { appDir, binaryName, bunCommand, commandEnv, execIsPeel, externalBun, launcherPath, peelCommand } from "./app";
import { compareBuilds, hiresBuild } from "./build";
import { tryLockFile } from "./file-lock";
import { readPreferences, saveJson, type Channel } from "./config";

export const repository = process.env.PEEL_REPOSITORY ?? "JR-4B3/Peel";
const api = process.env.PEEL_RELEASES_API ?? `https://api.github.com/repos/${repository}/releases`;
// Checked at most this often, unless the channel changes.
const checkInterval = 6 * 60 * 60 * 1000;

// time is the commit's time in UTC. Releases from before it was recorded have only the build date.
export interface Build { version: string; channel: Channel | "try"; commit: string; date: string; time?: string }
// archive is the URL of the archive to install, named name in the sums file. binary says it holds
// the compiled peel binary rather than the source.
export interface Release extends Build { archive: string; name: string; sums: string; binary: boolean }

// This computer's archive in a release, such as peel-linux-x64.tar.gz.
export const binaryArchive = (platform = process.platform, arch = process.arch) =>
  `peel-${platform === "win32" ? "windows" : platform}-${arch}.tar.gz`;

// The build this Peel runs from, or undefined for a source checkout.
export async function currentBuild(dir = appDir): Promise<Build | undefined> {
  try { return JSON.parse(await readFile(join(dir, "version.json"), "utf8")); } catch { return undefined; }
}

// The install root when this Peel runs from <root>/versions/<version>.
export function installRoot(dir = appDir) {
  const versions = dirname(dir.replace(/[\\/]+$/, ""));
  return basename(versions) === "versions" ? dirname(versions) : undefined;
}

// Where `bun src/update.ts install` puts a new install.
export function defaultRoot() {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Peel");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Peel");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "peel");
}

// The newest release on a channel. Stable is the newest release tagged v<version> that is not a
// prerelease. GitHub's "latest" release can be the playback engine's, which has no Peel files.
// Nightly is the release tagged nightly, which the nightly workflow replaces each night that main changed.
interface GitHubRelease { tag_name?: string; draft?: boolean; prerelease?: boolean; assets: { name: string; browser_download_url: string }[] }
export async function latestRelease(channel: Channel): Promise<Release> {
  const response = await fetch(channel === "nightly" ? `${api}/tags/nightly` : `${api}?per_page=30`, {
    // GitHub allows 60 anonymous API calls an hour per address. CI runners share addresses and pass a
    // token, which goes only to GitHub's API, never to a PEEL_RELEASES_API stand-in.
    headers: { accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN && api.startsWith("https://api.github.com/") ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) throw new Error(`There is no ${channel} release yet.`);
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status}.`);
  const answer = await response.json() as GitHubRelease | GitHubRelease[];
  const release = Array.isArray(answer) ? answer.find(item => !item.draft && !item.prerelease && /^v\d/.test(item.tag_name ?? "")) : answer;
  if (!release) throw new Error(`There is no ${channel} release yet.`);
  const asset = (name: string) => release.assets.find(item => item.name === name)?.browser_download_url;
  // Releases from before Peel was compiled have only the source archive.
  const binary = asset(binaryArchive()), name = binary ? binaryArchive() : "peel.tar.gz";
  const info = asset("version.json"), archive = binary ?? asset("peel.tar.gz"), sums = asset("SHASUMS256.txt");
  if (!info || !archive || !sums) throw new Error(`The ${channel} release is missing files. It may still be uploading.`);
  const build = await (await fetch(info, { signal: AbortSignal.timeout(15000) })).json() as Build;
  if (!validVersion(build.version)) throw new Error(`The ${channel} release has no valid version.`);
  return { ...build, archive, name, sums, binary: !!binary };
}

async function run(args: string[], cwd?: string, env: Record<string, string> = {}) {
  const child = Bun.spawn(args, { cwd, env: commandEnv(env), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code) throw new Error(`${basename(args[0]!)} ${args[1] ?? ""} failed: ${(error || output).trim().split("\n").at(-1)}`);
}

// A version names a folder under <root>/versions, so it must be a semantic version such as 0.2.0 or
// 0.2.0-nightly.20261107.1a2b3c4. That also rules out names Windows changes or reserves, like a
// trailing dot or NUL.
const validVersion = (version: unknown): version is string =>
  typeof version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version);

// Whether the launcher can start the version in dir: a binary that can run, or the source with Bun.
// Whether the program at path runs on this computer: an ELF, Mach-O or PE file for this CPU, or a
// script. Another computer with another CPU may share the install folder and leave its own binary.
export function fitsHere(path: string, platform = process.platform, arch = process.arch) {
  const head = Buffer.alloc(512);
  let length = 0;
  try { const fd = openSync(path, "r"); try { length = readSync(fd, head, 0, head.length, 0); } finally { closeSync(fd); } } catch { return false; }
  if (length >= 2 && head[0] === 0x23 && head[1] === 0x21) return true;
  const machine = ({ linux: { x64: 62, arm64: 183 }, darwin: { x64: 0x01000007, arm64: 0x0100000c }, win32: { x64: 0x8664, arm64: 0xaa64 } } as Record<string, Record<string, number>>)[platform]?.[arch];
  if (machine === undefined) return true;
  if (platform === "linux") return length >= 20 && head.readUInt32BE(0) === 0x7f454c46 && head.readUInt16LE(18) === machine;
  if (platform === "darwin") return length >= 8 && head.readUInt32LE(0) === 0xfeedfacf && head.readUInt32LE(4) === machine;
  if (length < 0x40 || head.toString("latin1", 0, 2) !== "MZ") return false;
  const pe = head.readUInt32LE(0x3c);
  return pe + 6 <= length && head.toString("latin1", pe, pe + 4) === "PE\0\0" && head.readUInt16LE(pe + 4) === machine;
}

// Like the launchers, anything in the binary's place counts as the binary.
function startable(dir: string) {
  const binary = join(dir, binaryName);
  if (existsSync(binary)) {
    try {
      const file = statSync(binary);
      if (process.platform !== "win32") accessSync(binary, constants.X_OK);
      return file.isFile() && file.size > 0 && fitsHere(binary);
    } catch { return false; }
  }
  return existsSync(join(dir, "src", "index.ts")) && (!execIsPeel || !!externalBun());
}

// One install or update at a time per root: two would replace and restore the same folders and
// launcher. The operating system holds the lock (src/file-lock.ts), so it ends with its process.
// Within a process, a second call waits too.
export async function withInstallLock<T>(root: string, install: () => Promise<T>, status: (text: string) => void = () => {}): Promise<T> {
  await mkdir(root, { recursive: true });
  const file = join(root, "install.lock"), until = Date.now() + 15 * 60_000;
  let release = tryLockFile(file);
  if (!release) status("Waiting for another Peel install to finish...");
  for (; !release; release = tryLockFile(file)) {
    if (Date.now() > until) throw new Error("Another Peel install is still running. Try again once it finished.");
    await Bun.sleep(250);
  }
  try { return await install(); } finally { release(); }
}

// Downloads, checks, and unpacks a release into <root>/versions/<version>, installs its packages,
// and then points <root>/current at it. A folder that already holds what the release starts
// (the binary, or src/index.ts) is reused. ready runs before the switch, and an error from it
// leaves current as it was. Callers hold the install lock (withInstallLock).
export async function installRelease(release: Release, root: string, status: (text: string) => void = () => {}, ready?: (dir: string) => Promise<void>) {
  if (!validVersion(release.version)) throw new Error(`${JSON.stringify(release.version)} is not a valid Peel version.`);
  const versions = join(root, "versions"), target = join(versions, release.version);
  const entry = (dir: string) => release.binary ? join(dir, binaryName) : join(dir, "src", "index.ts");
  // A folder starts this release when it names its version and holds its entry point, a binary
  // that can run.
  const usable = async (dir: string) => {
    // A regular file with content: a folder or an emptied file in its place cannot start.
    try { const file = statSync(entry(dir)); if (!file.isFile() || file.size === 0) return false; } catch { return false; }
    if ((await currentBuild(dir))?.version !== release.version) return false;
    if (!release.binary) return true;
    if (!fitsHere(entry(dir))) return false;
    if (process.platform === "win32") return true;
    try { accessSync(entry(dir), constants.X_OK); return true; } catch { return false; }
  };
  // The launcher starts a source version with the Bun on PATH, which a computer that got Peel as a
  // binary may not have.
  if (!release.binary && execIsPeel && !externalBun())
    throw new Error(`Peel ${release.version} runs on Bun, which is not installed. Install it from https://bun.sh to switch to it.`);
  // An install that was killed leaves <version>~<pid>.partial, .old or .failed beside the
  // versions; no version has a ~. One killed between its two renames leaves only the .old copy,
  // while current may still name it, so that copy comes back before anything else. The caller
  // holds the install lock, so these belong to installs that ended.
  for (const name of await readdir(versions).catch(() => [] as string[])) {
    const leftover = /^(.+)~\d+\.(partial|old|failed)$/.exec(name);
    if (!leftover) continue;
    const path = join(versions, name), version = join(versions, leftover[1]);
    if (leftover[2] === "old" && validVersion(leftover[1]) && !existsSync(version)) await rename(path, version);
    else await rm(path, { recursive: true, force: true });
  }
  // The folder a new copy replaced. It stays until the launcher and current name the new copy,
  // and comes back if that fails, since an older launcher may still start it.
  let replaced: string | undefined;
  if (!await usable(target)) {
    status(`Downloading Peel ${release.version}...`);
    const [archive, sums] = await Promise.all([fetch(release.archive), fetch(release.sums)]);
    if (!archive.ok || !sums.ok) throw new Error(`Could not download Peel ${release.version}: HTTP ${archive.ok ? sums.status : archive.status}.`);
    const bytes = await archive.arrayBuffer();
    const expected = (await sums.text()).split("\n").map(line => line.trim().split(/\s+/)).find(([, name]) => name === release.name)?.[0];
    if (!expected || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expected) throw new Error(`Peel ${release.version} did not match its published checksum.`);
    // The archive goes into a folder only this account can open. A fixed name in the shared temp
    // folder could be replaced by another account between the download and tar.
    const partial = `${target}~${process.pid}.partial`, download = await mkdtemp(join(tmpdir(), "peel-download-")), file = join(download, "peel.tar.gz");
    await rm(partial, { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    try {
      await writeFile(file, new Uint8Array(bytes));
      // tar ships with Linux, macOS, and Windows 10 and later.
      // On Windows the system's tar is named in full: Git's tar, often first on PATH, reads C: as a host.
      const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
      await run([tar, "-xzf", file, "-C", partial]);
      const unpacked = await currentBuild(partial);
      if (unpacked?.version !== release.version) throw new Error(`The archive for Peel ${release.version} holds another version.`);
      if (!await usable(partial)) throw new Error(`The archive for Peel ${release.version} lacks ${release.binary ? binaryName : "src/index.ts"}.`);
      if (!release.binary) {
        status(`Installing Peel ${release.version}...`);
        const install = bunCommand("install", "--frozen-lockfile", "--production");
        await run(install.cmd, partial, install.env);
      }
      if (release.binary && existsSync(join(target, "src", "index.ts")) && (await currentBuild(target))?.version === release.version) {
        // The source archive of this version is installed and may be running: the binary goes
        // beside it, and the launcher starts the binary from then on.
        // Whatever is in the binary's place, such as a folder, moves aside until the binary is in.
        const bad = `${entry(target)}~${process.pid}.bad`;
        if (existsSync(entry(target))) await rename(entry(target), bad);
        try { await rename(join(partial, binaryName), entry(target)); } catch (error) {
          if (existsSync(bad)) await rename(bad, entry(target)).catch(() => {});
          throw error;
        }
        // With what an install killed here left in the binary's place.
        for (const name of await readdir(target)) if (name.startsWith(`${binaryName}~`) && name.endsWith(".bad")) await rm(join(target, name), { recursive: true, force: true });
      } else {
        // A folder without its entry point is broken, so a new copy replaces it.
        const old = `${target}~${process.pid}.old`;
        if (existsSync(target)) { await rename(target, old); replaced = old; }
        // Another Peel may have finished the same version first. Its copy is as good.
        await rename(partial, target).catch(async error => {
          if (await usable(target)) return;
          // The old copy comes back, so a failed repair leaves what was there.
          if (existsSync(old) && !existsSync(target)) await rename(old, target).catch(() => {});
          replaced = undefined;
          throw error;
        });
      }
    } finally {
      await rm(partial, { recursive: true, force: true });
      await rm(download, { recursive: true, force: true });
    }
  }
  try {
    await ready?.(target);
    const pointer = join(root, `current.${process.pid}.tmp`);
    await writeFile(pointer, release.version);
    await rename(pointer, join(root, "current"));
  } catch (error) {
    if (replaced) {
      const old = replaced, failed = `${target}~${process.pid}.failed`;
      // Neither folder is deleted when the swap back fails halfway, so nothing working is lost.
      replaced = undefined;
      try { await rename(target, failed); await rename(old, target); await rm(failed, { recursive: true, force: true }); } catch {}
    }
    throw error;
  } finally {
    if (replaced) await rm(replaced, { recursive: true, force: true });
  }
}

// Keep installed versions for rollback and for other Peel windows still using them.
// ready names an installed version other than the running one, which a restart starts. older
// says it is older, after a switch to the stable channel. newEngine says its playback engine
// differs, so restarting into it stops this computer's music. newHires says the same for the
// hi-res host: the new Peel restarts a host older than itself (src/build.ts).
export interface Ready { ready?: string; older?: boolean; newEngine?: boolean; newHires?: boolean }
export interface UpdateResult extends Ready { build?: Build; message: string }

// The version <root>/current names when it is not this one. Another Peel window may have installed it.
export async function readyVersion(dir = appDir): Promise<Ready> {
  const build = await currentBuild(dir), root = installRoot(dir);
  if (!build || !root) return {};
  const ready = (await readFile(join(root, "current"), "utf8").catch(() => "")).trim();
  if (!ready || ready === build.version || !existsSync(join(root, "versions", ready, "version.json"))) return {};
  const engine = async (folder: string) => {
    const hasher = new Bun.CryptoHasher("sha256");
    for (const name of ["engine.js", "main.js"]) hasher.update(await readFile(join(folder, "engine", name)).catch(() => new Uint8Array()));
    return hasher.digest("hex");
  };
  // The release number decides first, then the commit time or build date.
  const folder = join(root, "versions", ready), next = await currentBuild(folder);
  const order = compareBuilds({ version: ready, time: next?.time ?? next?.date }, { version: build.version, time: build.time ?? build.date });
  // The host this Peel uses runs this Peel's code or a newer one. A newer Peel restarts it when
  // its code differs. One that is not newer leaves it running.
  const newHires = order > 0 && hiresBuild(dir).hash !== hiresBuild(folder).hash;
  return { ready, older: order < 0, newEngine: await engine(dir) !== await engine(folder), newHires };
}

// The command that starts the ready version in this terminal. --remote and --local are already
// saved, and passing them again would undo a switch made in Settings since.
export function restartCommand(version: string, dir = appDir, args = process.argv.slice(2)) {
  const root = installRoot(dir);
  if (!root) throw new Error("A source folder has no other version to start.");
  const kept = args.filter((arg, index) => arg !== "--local" && arg !== "--remote" && args[index - 1] !== "--remote");
  return peelCommand(join(root, "versions", version), kept);
}

// A version short enough for the settings page: nightly builds keep their commit, not their date.
export function shortVersion(version: string) { return version.replace(/-nightly\.\d{8}\./, " nightly "); }

// Checks the channel and installs a newer build in the background. A source checkout only reports
// its version. force skips the six-hour wait, for a channel the listener just chose.
let checking: Promise<unknown> = Promise.resolve();
export function checkForUpdate(channel: Channel, force = false, now = Date.now(), dir = appDir): Promise<UpdateResult> {
  const result = checking.catch(() => {}).then(() => update(channel, force, now, dir));
  checking = result;
  return result;
}

async function update(channel: Channel, force: boolean, now: number, dir: string): Promise<UpdateResult> {
  const build = await currentBuild(dir), root = installRoot(dir);
  if (build?.channel === "try") return { build, message: `Test build ${build.version}. It never updates. Close it and run peel to return to the installed Peel.` };
  if (!build || !root) return { message: "Running from a source folder, which updates through git. bun src/update.ts install sets up a release that updates itself." };
  const label = `Peel ${build.version}`;
  const record = join(root, "update.json");
  const last = await readFile(record, "utf8").then(text => JSON.parse(text) as { checked: number; channel: Channel; running: string; installed?: string; message: string }).catch(() => undefined);
  if (!force && last && last.channel === channel && last.running === build.version && now - last.checked < checkInterval) return { build, message: last.message, ...await readyVersion(dir) };
  let message: string;
  try {
    // The release is looked up under the lock: one looked up before another install finished could
    // be older than what that install chose.
    const release = await withInstallLock(root, async () => {
      const release = await latestRelease(channel);
      // A launcher from before Peel was compiled starts only source folders, so it is replaced
      // before current names a binary release.
      await keepLauncherOnError(() => installRelease(release, root, undefined, async dir => {
        if (release.binary && !await launcherStartsBinaries() && await installLauncher(dir, root, true)) throw new Error("Could not update the peel command for the new version.");
      }));
      return release;
    });
    if (release.version === build.version) message = `${label}, the newest ${channel} build.`;
    else {
      message = `Peel ${release.version} is installed. Restart Peel from Settings, or it starts the next time you open Peel.`;
    }
  } catch (error) {
    message = `${label}. Could not update: ${error instanceof Error ? error.message : String(error)} Peel tries again later.`;
  }
  await saveJson("update.json", { checked: now, channel, running: build.version, message }, root).catch(() => {});
  return { build, message, ...await readyVersion(dir) };
}

// Writes the peel command and the menu, Applications or Start menu entry for the Peel in dir: a
// release install's launcher starts whichever version <root>/current names, a source folder's
// starts that folder. peel --install-launcher runs it again, for an entry an older Peel wrote.
// quiet keeps its output off the screen, for an update that runs while the interface shows.
export async function installLauncher(dir = appDir, root = installRoot(dir), quiet = false) {
  const script = process.platform === "win32"
    // Named in full: Bun does not always find powershell on PATH.
    ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-ExecutionPolicy", "Bypass", "-File", join(dir, "scripts", "install-local.ps1")]
    : ["bash", join(dir, "scripts", "install-local.sh")];
  const output = quiet ? "ignore" : "inherit";
  const child = Bun.spawn(script, { stdio: [quiet ? "ignore" : "inherit", output, output], env: commandEnv(root ? { PEEL_RELEASE_ROOT: root } : {}) });
  return await child.exited;
}

// Runs an install that may write a new launcher before it switches current. When the install
// fails after that, the old launcher comes back, since the new one can name a root or version
// that current does not have.
async function keepLauncherOnError<T>(install: () => Promise<T>): Promise<T> {
  const before = await readFile(launcherPath()).catch(() => undefined);
  try { return await install(); } catch (error) {
    const now = await readFile(launcherPath()).catch(() => undefined);
    if (before && (!now || !now.equals(before))) await writeFile(launcherPath(), before, { mode: 0o755 }).catch(() => {});
    throw error;
  }
}

// Whether the peel command starts a version's compiled binary: launchers write "Peel launcher 2".
export async function launcherStartsBinaries() {
  return (await readFile(launcherPath(), "utf8").catch(() => "")).includes("Peel launcher 2");
}

// peel --install-release [--channel nightly] [--root <folder>], or bun src/update.ts install from a
// source archive: installs the newest release and a launcher that starts whichever version
// <root>/current names. --archive <file> --sums <SHASUMS256.txt> installs that archive instead of
// looking the release up again. install.sh and install.ps1 pass the archive they downloaded and
// unpacked this Peel from, so the version they checked is the one that gets installed.
export async function installCommand(args: string[]) {
  const option = (name: string) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const channel: Channel = option("--channel") === "nightly" ? "nightly" : "stable";
  // The launcher names the root, so it must not depend on the folder the installer ran in.
  const root = resolve(option("--root") ?? defaultRoot());
  const archive = option("--archive"), sums = option("--sums"), build = await currentBuild();
  if ((archive || sums) && !(archive && sums && build)) throw new Error(`--archive and --sums go together, run from the archive's unpacked copy${build ? "" : `, which has version.json (looked in ${appDir})`}.`);
  const name = archive ? basename(archive) : "";
  // The launcher goes in before current names the new version, so an old launcher never starts a
  // version it cannot run. The release is looked up under the lock, as in update.
  await withInstallLock(root, async () => {
    const release: Release = archive && sums && build
      ? { ...build, archive: pathToFileURL(resolve(archive)).href, name, sums: pathToFileURL(resolve(sums)).href, binary: name !== "peel.tar.gz" }
      : await latestRelease(channel);
    // An installer that downloaded its archive before another one finished keeps the newer Peel of
    // the same channel that one installed, and only renews the launcher for it.
    const installed = (await readFile(join(root, "current"), "utf8").catch(() => "")).trim(), folder = join(root, "versions", installed);
    const newer = validVersion(installed) && startable(folder) ? await currentBuild(folder) : undefined;
    if (newer && newer.channel === release.channel && compareBuilds({ version: newer.version, time: newer.time ?? newer.date }, { version: release.version, time: release.time ?? release.date }) > 0) {
      console.log(`Peel ${newer.version}, newer than ${release.version}, is installed already.`);
      if (await installLauncher(folder, root)) throw new Error("The peel command could not be installed.");
      return;
    }
    await keepLauncherOnError(() => installRelease(release, root, console.log, async dir => {
      if (await installLauncher(dir, root)) throw new Error("The peel command could not be installed.");
    }));
  }, console.log);
  // The channel is a setting, so the installed Peel keeps updating from the same one.
  const preferences = await readPreferences();
  await saveJson("layout.json", { ...preferences, channel });
  return 0;
}

if (import.meta.main && process.argv[2] === "install") process.exitCode = await installCommand(process.argv.slice(3));
