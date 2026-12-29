// A short failure of Apple's servers must not reach the listener, and nothing may be added twice.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppleMusic } from "../src/apple";
import { homeStore } from "../src/config";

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

test("requests rejected together share one new sign-in, and all of them work", async () => {
  let renewals = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    // Some answers arrive after the sign-in was renewed for another request.
    const late = Number(new URL(request.url).pathname.at(-1)) * 15, token = request.headers.get("Music-User-Token");
    await Bun.sleep(late); return token === "new" ? Response.json({ data: [] }) : new Response("", { status: 403 });
  } });
  const music = new AppleMusic("old", { base: server.url.toString(), storefront: "de", developerToken: async () => "developer", renewUser: async () => { renewals++; await Bun.sleep(20); return "new"; } });
  try { await Promise.all([1, 2, 3, 4, 5].map(id => music.request(`v1/me/${id}`))); } finally { server.stop(true); }
  expect(renewals).toBe(1);
});

test("a sign-in that stays rejected is renewed once and then reported", async () => {
  let asked = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { asked++; return new Response("", { status: 403 }); } });
  const music = new AppleMusic("old", { base: server.url.toString(), storefront: "de", developerToken: async () => "developer", renewUser: async () => "new" });
  try { await expect(music.request("v1/me/1")).rejects.toThrow("rejected Peel's sign-in"); } finally { server.stop(true); }
  expect(asked).toBe(2);
});

test("a list that Apple takes only in part says how much it took", async () => {
  let asked = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => ++asked > 2 ? new Response("", { status: 500 }) : new Response(null, { status: 204 }) });
  const music = new AppleMusic("user", { base: server.url.toString(), storefront: "de", developerToken: async () => "developer" });
  const songs = Array.from({ length: 350 }, (_, index) => ({ id: `i.${index}`, type: "library-songs", name: "", artist: "", album: "", duration: 1 }));
  try { await expect(music.addToPlaylist("p.1", songs)).rejects.toThrow("Only the first 200 of 350 songs were added."); } finally { server.stop(true); }
});

test("Home as it was belongs to the account it came from", async () => {
  const dir = mkdtempSync(join(tmpdir(), "peel-home-")); let account = "first";
  try {
    const store = homeStore(() => account, dir);
    await store.write({ recent: [{ id: "1", type: "albums", name: "Mine", artist: "", album: "", duration: 0 }], releases: [] });
    expect((await store.read())?.recent).toHaveLength(1);
    account = "second"; expect(await store.read()).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("removing something that is gone at the second try has worked, and one Apple never had fails", async () => {
  const remove = async (...answers: number[]) => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("", { status: answers.shift() ?? 500 }) });
    const url = server.url.toString(), music = new AppleMusic("user", { base: url, lyricsBase: url, storefront: "de", developerToken: async () => "developer" });
    try { return await music.removeFromLibrary({ id: "i.1", type: "library-songs", name: "", artist: "", album: "", duration: 0 }).then(() => "removed", () => "failed"); } finally { server.stop(true); }
  };
  expect([await remove(502, 404), await remove(502, 502), await remove(404)]).toEqual(["removed", "failed", "failed"]);
});
