// A short failure of Apple's servers must not reach the listener, and nothing may be added twice.
import { expect, test } from "bun:test";
import { AppleMusic } from "../src/apple";

async function apple(failures: number, ask: (music: AppleMusic) => Promise<unknown>, status = 502) {
  let asked = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => ++asked <= failures ? new Response("", { status }) : Response.json({ data: [{ id: "1" }] }) });
  const music = new AppleMusic("user", { base: server.url.toString(), storefront: "de", developerToken: async () => "developer" });
  try { return { answer: await ask(music).then(() => "worked", () => "failed"), asked }; } finally { server.stop(true); }
}

test("a request that reads or sets a value is sent once more after a short failure", async () => {
  expect(await apple(1, music => music.request("v1/me/library/songs"))).toEqual({ answer: "worked", asked: 2 });
  expect(await apple(1, music => music.request("v1/me/ratings/songs/1", { method: "PUT", body: "{}" }))).toEqual({ answer: "worked", asked: 2 });
  expect(await apple(9, music => music.request("v1/me/library/songs"))).toEqual({ answer: "failed", asked: 2 });
});

test("adding something is never sent twice, and a refusal is not asked again", async () => {
  expect(await apple(1, music => music.request("v1/me/library?ids[songs]=1", { method: "POST" }))).toEqual({ answer: "failed", asked: 1 });
  expect(await apple(1, music => music.request("v1/me/library/songs"), 429)).toEqual({ answer: "failed", asked: 1 });
});
