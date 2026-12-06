// Builds a release's archives from the committed files at HEAD plus version.json:
// - peel-<system>-<cpu>.tar.gz for each target: the compiled peel binary (src/main.ts, with Bun and
//   the native packages built in) and the files it reads beside it: engine/, scripts/install-local.*,
//   assets/ and version.json. Listeners need no Bun.
// - peel.tar.gz with the source, for Peels from before the binaries, which install it with Bun and
//   then update to the binary (src/update.ts).
//   bun scripts/package.ts --channel stable|nightly [--out dist] [--targets linux-x64,darwin-arm64,...]
// A stable build's version is package.json's, and a v<version> tag being built must match it.
// A nightly build's version adds the date and commit: 0.2.0-nightly.20261107.1a2b3c4.
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { cp, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hiresBuild } from "../src/build";

const option = (name: string) => { const index = process.argv.indexOf(name); return index > 0 ? process.argv[index + 1] : undefined; };
const channel = option("--channel");
if (channel !== "stable" && channel !== "nightly") throw new Error("Pass --channel stable or --channel nightly.");
const out = resolve(option("--out") ?? "dist");
// Bun compiles for each of these from any system. Its targets name Windows "windows".
const targets = (option("--targets") ?? "linux-x64,linux-arm64,darwin-x64,darwin-arm64,windows-x64").split(",");

function git(...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { stderr: "pipe" });
  if (result.exitCode) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
  return result.stdout;
}

const base = (await Bun.file("package.json").json()).version as string;
const commit = git("rev-parse", "HEAD").toString().trim();
const date = new Date().toISOString().slice(0, 10);
// The commit's time orders two builds from the same day, for example when a Peel decides whether
// the hi-res host runs older code than itself (src/build.ts).
const time = new Date(git("show", "-s", "--format=%cI", "HEAD").toString().trim()).toISOString();
const version = channel === "nightly" ? `${base}-nightly.${date.replaceAll("-", "")}.${commit.slice(0, 7)}` : base;
const tag = process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined;
if (channel === "stable" && tag && tag !== `v${version}`) throw new Error(`The tag ${tag} does not match package.json's version ${version}. Tag v${version}, or change the version first.`);

const staging = await mkdtemp(join(tmpdir(), "peel-package-"));
try {
  // git archive leaves out what .gitattributes marks export-ignore, such as the tests.
  const tar = join(staging, "source.tar"), tree = join(staging, "peel");
  await writeFile(tar, git("archive", "--format=tar", "HEAD"));
  await mkdir(tree);
  if (Bun.spawnSync(["tar", "-xf", tar, "-C", tree]).exitCode) throw new Error("Could not unpack git's archive.");
  // A compiled Peel has no source to hash, so its build records the hi-res host's hash (src/build.ts).
  const build = { version, channel, commit, date, time, hires: hiresBuild(tree).hash };
  await writeFile(join(tree, "version.json"), JSON.stringify(build, null, 2) + "\n");
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const archive = join(out, "peel.tar.gz");
  if (Bun.spawnSync(["tar", "-czf", archive, "-C", tree, "."]).exitCode) throw new Error("Could not pack the release archive.");
  // Every system's native packages, so each target compiles from this one.
  if (Bun.spawnSync([process.execPath, "install", "--frozen-lockfile", "--production", "--os=*", "--cpu=*"], { cwd: tree, stdout: "ignore", stderr: "inherit" }).exitCode) throw new Error("bun install failed.");
  const names = ["peel.tar.gz"];
  for (const target of targets) {
    const stage = join(staging, target), name = `peel-${target}.tar.gz`, binary = target.startsWith("windows-") ? "peel.exe" : "peel";
    await mkdir(stage);
    // x64 builds use Bun's baseline variant, which runs on CPUs without AVX2 too. The binary loads
    // no .env or bunfig.toml from the folder it starts in, which would change its settings.
    const bun = target.endsWith("-x64") ? `bun-${target}-baseline` : `bun-${target}`;
    const compile = Bun.spawnSync([process.execPath, "build", "--compile", `--target=${bun}`, "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
      join(tree, "src", "main.ts"), "--outfile", join(stage, binary)], { cwd: tree, stdout: "ignore", stderr: "inherit" });
    if (compile.exitCode) throw new Error(`Compiling for ${target} failed.`);
    for (const path of ["engine", "assets", "version.json", "scripts/install-local.sh", "scripts/install-local.ps1"]) await cp(join(tree, path), join(stage, path), { recursive: true });
    if (Bun.spawnSync(["tar", "-czf", join(out, name), "-C", stage, ...(await readdir(stage)).sort()]).exitCode) throw new Error(`Could not pack ${name}.`);
    names.push(name);
  }
  const sum = async (name: string) => new Bun.CryptoHasher("sha256").update(await Bun.file(join(out, name)).arrayBuffer()).digest("hex");
  await writeFile(join(out, "SHASUMS256.txt"), (await Promise.all(names.map(async name => `${await sum(name)}  ${name}\n`))).join(""));
  await writeFile(join(out, "version.json"), JSON.stringify(build, null, 2) + "\n");
  console.log(`Packaged Peel ${version} into ${out}`);
  // GitHub Actions reads step outputs from this file.
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `version=${version}\n`);
} finally { await rm(staging, { recursive: true, force: true }); }
