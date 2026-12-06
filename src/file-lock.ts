// A lock the operating system holds for this process and drops when the process ends, also when
// it crashes, so a lock never goes stale. flock on Linux and macOS; on Windows, a file opened
// without sharing, which no other process can open until this one closes it.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

type Release = () => void;
let flock: ((fd: number, operation: number) => number) | undefined;
let windows: { CreateFileW: (name: unknown, access: number, share: number, security: null, disposition: number, flags: number, template: null) => bigint; CloseHandle: (handle: bigint) => number } | undefined;

// Takes the lock on path without waiting, or returns undefined while another process, or another
// call in this one, holds it.
export function tryLockFile(path: string): Release | undefined {
  if (process.platform === "win32") {
    windows ??= dlopen("kernel32.dll", {
      CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i64 },
      CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
    }).symbols as unknown as typeof windows;
    const name = Buffer.from(`${path}\0`, "utf16le");
    // GENERIC_READ | GENERIC_WRITE, no sharing, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL.
    const handle = windows!.CreateFileW(ptr(name), 0xC0000000, 0, null, 4, 0x80, null);
    if (handle === -1n) {
      // Another process holds the file open: Node's own open then fails with a sharing violation
      // (EBUSY). Any other error, such as a folder in its place or no access, does not pass.
      try { closeSync(openSync(path, "a")); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EBUSY") return undefined; throw error; }
      return undefined;
    }
    return () => { windows!.CloseHandle(handle); };
  }
  flock ??= dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock as (fd: number, operation: number) => number;
  const fd = openSync(path, "a", 0o600);
  // LOCK_EX | LOCK_NB, the same on Linux and macOS.
  if (flock(fd, 6) !== 0) { closeSync(fd); return undefined; }
  return () => closeSync(fd);
}
