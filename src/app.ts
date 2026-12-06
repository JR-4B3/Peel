// Where Peel's files are and how to start Peel. A release is one compiled peel binary (bun build
// --compile) with its code inside, in a folder that holds the rest: engine/, scripts/, assets/ and
// version.json. A source folder runs src/index.ts on Bun.
//
// This file must not import Peel's other modules, since the hi-res host imports it.
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Bun serves a compiled binary's own code from /$bunfs/, and from B:\~BUN\ on Windows.
export const compiled = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(fileURLToPath(import.meta.url));
export const appDir = compiled ? dirname(process.execPath) : fileURLToPath(new URL("..", import.meta.url));
export const binaryName = process.platform === "win32" ? "peel.exe" : "peel";
// Whether process.execPath is a compiled Peel, which acts as Bun only with BUN_BE_BUN. A source
// folder that a compiled Peel started (peelCommand) runs with BUN_BE_BUN set and must pass it on.
export const execIsPeel = compiled || process.env.BUN_BE_BUN === "1";
export const bunEnv = (): Record<string, string> => execIsPeel ? { BUN_BE_BUN: "1" } : {};

// The peel command, written by scripts/install-local.sh or .ps1.
export const launcherPath = () => process.platform === "win32"
  ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Peel", "bin", "peel.cmd")
  : join(homedir(), ".local", "bin", "peel");

// A Bun installed on this computer, found as the launcher finds it: where it was when the launcher
// was written, then on PATH, then in its default folder.
export function externalBun(): string | undefined {
  const usable = (path?: string) => {
    if (!path || !existsSync(path) || !statSync(path).isFile()) return false;
    if (process.platform === "win32") return true;
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  };
  let recorded: string | undefined;
  try {
    const launcher = readFileSync(launcherPath(), "utf8");
    if (process.platform === "win32") recorded = launcher.match(/^set "PEEL_BUN=(.*)"\r?$/m)?.[1]?.replaceAll("%%", "%");
    else {
      // bash's printf %q: plain, 'quoted', or with backslash escapes.
      const word = launcher.match(/^for bun in (.+?) "\$\(command -v bun\)"/m)?.[1];
      recorded = word?.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word?.replace(/\\(.)/g, "$1");
    }
  } catch {}
  const onPath = Bun.which("bun", { PATH: process.env.PATH ?? "" }) ?? undefined;
  const home = join(homedir(), ".bun", "bin", process.platform === "win32" ? "bun.exe" : "bun");
  return [recorded, onPath, home].find(usable);
}

// The command that starts the Peel in dir with args, run from dir: its binary, or Bun with its
// src/index.ts. For a source folder, such as a test build or a release from before Peel was
// compiled, that is the Bun the launcher would use, so the source Peel runs as it does from the
// launcher. Without one, a compiled Peel runs it as Bun itself with BUN_BE_BUN.
export function peelCommand(dir: string, args: string[]): { cmd: string[]; cwd: string; env: Record<string, string> } {
  const binary = join(dir, binaryName);
  if (existsSync(binary)) return { cmd: [binary, ...args], cwd: dir, env: {} };
  const bun = execIsPeel ? externalBun() : undefined;
  if (bun) return { cmd: [bun, "src/index.ts", ...args], cwd: dir, env: {} };
  return { cmd: [process.execPath, "src/index.ts", ...args], cwd: dir, env: bunEnv() };
}

// The command that runs Bun's own command line, such as bun install, from this Peel.
export const bunCommand = (...args: string[]): { cmd: string[]; env: Record<string, string> } => ({ cmd: [process.execPath, ...args], env: bunEnv() });

// The environment for a command from peelCommand or bunCommand. BUN_BE_BUN, which a Peel started as
// Bun inherits, would make a compiled Peel act as Bun, so only a command that asks for it gets it.
export function commandEnv(extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  if (!extra.BUN_BE_BUN) delete env.BUN_BE_BUN;
  return env;
}
