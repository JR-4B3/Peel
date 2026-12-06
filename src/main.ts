// The entry of the compiled peel binary (scripts/package.ts). The hi-res host runs from the same
// binary and must not load the interface, so it is picked before index.ts is imported. A source
// folder starts src/index.ts directly, and its host runs src/hires.ts.
if (process.argv.includes("--hires-host")) await (await import("./hires")).runHiresHost();
else await import("./index");
export {};
