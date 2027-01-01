// The look from interface.json, the floating windows, live search, and the line between the
// terminal interface and the core.
import { afterEach, expect, test } from "bun:test";
import { ImageRenderable, NativeImage } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { existsSync } from "node:fs";
import { cover, allowArtworkOrigin, retryArtworkAfter } from "../src/ui/artwork";
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults } from "../src/config";
import { Model } from "../src/model";
import type { Media } from "../src/types";
import { runInterface } from "../src/ui/interface-command";
import { validKey } from "../src/ui/keys";
import { createLookFile, defaultLook, loadLook, lookFile, lookReference, lookSchema, readLook, saveLook } from "../src/ui/look";
import { openInterface } from "../src/ui/shell";
import { applyStyle, colour, icon, paper } from "../src/ui/theme";
import { fixture } from "./fixture";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); applyStyle(defaultLook); });

async function folder(file?: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "peel-interface-")); cleanup.push(() => rm(dir, { recursive: true, force: true }));
  if (file !== undefined) await writeFile(lookFile(dir), typeof file === "string" ? file : JSON.stringify(file));
  return dir;
}
async function waitFor(predicate: () => unknown) {
  for (let count = 0; count < 200; count++) { if (await predicate()) return; await Bun.sleep(10); }
  throw new Error("Expected state did not arrive");
}
async function open(file?: unknown, view?: string) {
  const dir = await folder(file), api = fixture(); cleanup.push(() => api.server.stop(true));
  const app = await createTestRenderer({ width: 120, height: 36 }); cleanup.push(() => app.renderer.destroy());
  const model = new Model(api.library, api.player, structuredClone(defaults));
  const shell = await openInterface(app.renderer, model, () => {}, { dir }); cleanup.push(() => shell.dispose());
  await model.start(); await model.releases;
  if (view) await model.open(view);
  await app.flush();
  const find = (id: string) => app.renderer.root.findDescendantById(id) as any;
  // A window that just closed takes clicks until the next frame, which nobody is quick enough to hit.
  const click = async (id: string, button: 0 | 2 = 0) => { await app.flush(); const target = find(id); if (!target) throw new Error(`Missing ${id}`); await app.mockMouse.click(target.x + 2, target.y, button); await app.flush(); };
  const press = async (key: string) => { app.mockInput.pressKey(key, /^[A-Z]$/.test(key) ? { shift: true } : undefined); await app.flush(); };
  return { ...app, ...api, dir, model, shell, find, click, press };
}

test("a wrong option keeps its default and is named, and the others still count", () => {
  const { look, problems } = readLook({ theme: "neon", icons: "plain", colours: { accent: "red", heart: "#ff0000", skin: "#000000" }, layout: { sidebarWidth: 900, sidebar: "right", colour: 1 }, player: { controls: ["play", "stop"] }, keys: { quit: "ctrl+q", next: ["n", "nope!"], dance: "x" }, colors: {} });
  expect(look.theme).toBe("peel"); expect(look.icons).toBe("plain"); expect(look.colours).toEqual({ heart: "#ff0000" });
  expect(look.layout).toMatchObject({ sidebarWidth: 24, sidebar: "right" });
  expect(look.player.controls).toEqual(["play"]);
  expect(look.keys.quit).toEqual(["ctrl+q"]); expect(look.keys.next).toEqual(["n"]);
  expect(problems.map(problem => problem.split(":")[0]).sort()).toEqual(["colors", "colours.accent", "colours.skin", "keys.dance", "keys.next", "layout.colour", "layout.sidebarWidth", "player.controls", "theme"].sort());
  expect(readLook([]).look).toEqual(defaultLook);
  expect(readLook({}).problems).toEqual([]);
});

test("no two actions share a key in the same place", () => {
  const { keys } = defaultLook;
  for (const list of Object.values(keys)) for (const key of list) expect(validKey(key), key).toBe(true);
  // These work only in one place, where they come before the others.
  const places = new Set(["queue-remove", "move-up", "move-down", "edit-sidebar", "lyrics-back", "lyrics-forward", "favourite-album"]);
  const seen = new Map<string, string>();
  for (const [action, list] of Object.entries(keys)) if (!places.has(action)) for (const key of list) { expect(seen.get(key), `${key} is ${action}`).toBeUndefined(); seen.set(key, action); }
});

test("saving a change keeps the rest of the file, and a linked file stays a link", async () => {
  const real = await folder({ theme: "nord", layout: { sidebar: "right" }, keys: { quit: "ctrl+q" } }), dir = await folder();
  await symlink(lookFile(real), lookFile(dir));
  await Promise.all([saveLook({ lists: { albums: "list" } }, dir), saveLook({ layout: { hints: true } }, dir)]);
  expect(JSON.parse(await readFile(lookFile(real), "utf8"))).toEqual({ theme: "nord", layout: { sidebar: "right", hints: true }, keys: { quit: "ctrl+q" }, lists: { albums: "list" } });
  expect((await lstat(lookFile(dir))).isSymbolicLink()).toBe(true);
  // A file with a typing mistake is never overwritten.
  const broken = await folder("{ theme: ");
  await expect(saveLook({ theme: "nord" }, broken)).rejects.toThrow("not valid JSON");
  expect(await readFile(lookFile(broken), "utf8")).toBe("{ theme: ");
});

test("peel --interface creates the file, prints its path, and lists its problems", async () => {
  const dir = await folder(), said: string[] = [];
  expect(await runInterface(dir, text => said.push(text))).toBe(0);
  expect(said[0]).toBe(lookFile(dir));
  expect((await loadLook(dir)).look).toEqual(defaultLook);
  expect(await createLookFile(dir)).toBe(false);
  await writeFile(lookFile(dir), JSON.stringify({ theme: "neon" }));
  expect(await runInterface(dir, text => said.push(text))).toBe(1);
  expect(said.at(-1)).toContain("theme");
});

test("the documented options are the ones Peel has", async () => {
  // bun scripts/interface-docs.ts writes both again.
  const docs = join(import.meta.dir, "..", "docs");
  expect(JSON.parse(await readFile(join(docs, "interface.schema.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(lookSchema())));
  // Git on Windows checks the document out with its own line endings.
  expect((await readFile(join(docs, "interface.md"), "utf8")).replaceAll("\r\n", "\n")).toContain(lookReference());
});

test("a saved file changes the open interface at once and keeps the place, and a mistake keeps the old look", async () => {
  const app = await open({}, "songs");
  await app.press("j"); await app.press("j"); await app.press("y");
  const before = app.shell.ui;
  await writeFile(lookFile(app.dir), JSON.stringify({ theme: "gruvbox", icons: "plain", layout: { sidebar: "right" }, player: { controls: ["previous", "play", "next"] } }));
  await waitFor(() => app.shell.ui !== before); await app.flush();
  expect(colour.accent).toBe("#fabd2f"); expect(icon.heart).toBe("♥");
  expect(app.find("sidebar-panel").x).toBeGreaterThan(app.find("tracks-panel").x);
  expect(app.find("shuffle")).toBeUndefined();
  expect(app.shell.ui.tracks.index).toBe(2); expect(app.shell.ui.tracks.focused).toBe(true); expect(app.find("lyrics-panel").visible).toBe(true);
  const second = app.shell.ui;
  await writeFile(lookFile(app.dir), "{ oops");
  await waitFor(() => app.model.status.includes("not valid JSON"));
  expect(app.shell.ui).toBe(second);
  await writeFile(lookFile(app.dir), JSON.stringify({ theme: "peel" }));
  await waitFor(() => app.shell.ui !== second);
  // Only one interface is ever on the screen.
  await app.flush(); expect(app.renderer.root.getChildren().filter(child => child.id === "peel")).toHaveLength(1);
});

test("choosing a theme in Settings saves it and shows it", async () => {
  const app = await open({ keys: { quit: "ctrl+q" } }, "settings");
  app.shell.ui.tracks.selectKey("theme"); app.mockInput.pressEnter(); await app.flush();
  expect(app.captureCharFrame()).toContain("Nord");
  for (let step = 0; step < 3; step++) app.mockInput.pressArrow("down");
  app.mockInput.pressEnter();
  await waitFor(() => colour.accent === "#88c0d0"); await app.flush();
  expect(JSON.parse(await readFile(lookFile(app.dir), "utf8"))).toMatchObject({ theme: "nord", keys: { quit: "ctrl+q" } });
  // The chosen row stays chosen.
  expect(app.shell.ui.tracks.selected()?.key).toBe("theme");
});

test("v switches albums between covers and a list, keeps the album, and remembers it", async () => {
  const app = await open({}, "albums");
  const ui = app.shell.ui;
  ui.grid.select("l.other");
  await app.press("v");
  expect(ui.tracks.focused).toBe(true); expect(ui.tracks.selected()?.media?.id).toBe("l.other");
  expect(app.captureCharFrame()).toContain("Artist");
  await waitFor(() => existsSync(lookFile(app.dir)));
  await waitFor(async () => (await loadLook(app.dir)).look.lists.albums === "list");
  await Bun.sleep(200); expect(app.shell.ui).toBe(ui);
  await app.press("v");
  expect(ui.grid.focused).toBe(true); expect(ui.grid.selected()?.media.id).toBe("l.other");
});

test("a light theme brings its background to a dark terminal, and only there", () => {
  const light = readLook({ theme: "latte" }).look;
  applyStyle(light, "dark"); expect(paper.fill).toBe(colour.background);
  applyStyle(light, "light"); expect(paper.fill).toBeUndefined();
  applyStyle(defaultLook, null); expect(paper.fill).toBeUndefined();
  applyStyle(defaultLook, "light"); expect(paper.fill).toBe(colour.background);
  applyStyle({ ...defaultLook, background: "terminal" }, "light"); expect(paper.fill).toBeUndefined();
});

test("m, a right-click and the dots open a song's menu, which queues, opens and adds to playlists", async () => {
  const app = await open({}, "songs");
  await app.press("m");
  let frame = app.captureCharFrame();
  for (const text of ["Play next", "Add to the queue", "Favourite", "Suggest less like this", "Add to a playlist", "Go to the album", "Go to the artist", "Credits", "Copy the link"]) expect(frame).toContain(text);
  // Song keys do nothing under the menu, and playback keys still work.
  await app.press("e"); expect(app.commands.some(call => call.method === "enqueue")).toBe(false);
  app.mockInput.pressKey(" "); await waitFor(() => app.commands.some(call => call.method === "toggle"));
  await app.press("m"); expect(app.find("menu")).toBeUndefined();

  await app.click("tracks:row:1", 2);
  expect(app.captureCharFrame()).toContain("─ Selected song ─");
  await app.click("menu:queue");
  await waitFor(() => app.model.status.startsWith("Added to the queue"));
  expect(app.find("menu")).toBeUndefined();

  // The second level lists the playlists that can be changed.
  await app.click("tracks:row:0", 2); await app.click("menu:playlist"); await app.flush();
  frame = app.captureCharFrame();
  expect(frame).toContain("New playlist..."); expect(frame).toContain("Background Chill");
  app.mockInput.pressArrow("left"); await app.flush(); expect(app.captureCharFrame()).toContain("Copy the link");
  await app.click("menu:playlist"); await app.click("menu:playlist:p.chill");
  await waitFor(() => app.model.status === "Added to Background Chill: Soma");
  expect(app.calls.find(call => call.method === "POST")).toMatchObject({ path: "/v1/me/library/playlists/p.chill/tracks", body: { data: [{ id: "i.soma", type: "library-songs" }] } });

  await app.click("tracks:row:0", 2); await app.click("menu:playlist"); await app.click("menu:new-playlist");
  await app.mockInput.typeText("Late q? nights"); app.mockInput.pressEnter();
  await waitFor(() => app.model.status === "Created Late q? nights with Soma");

  await app.click("tracks:row:0", 2); await app.click("menu:album");
  await waitFor(() => app.model.detail?.id === "l.soma");
});

test("typing in the search field lists live matches, and Enter opens the chosen one", async () => {
  const app = await open();
  const requests = () => app.calls.filter(call => call.path.endsWith("/search/suggestions")).length;
  await app.press("/"); await app.mockInput.typeText("skril"); await app.flush();
  expect(app.captureCharFrame()).toContain("skril  search");
  // A space changes nothing, and the lookup it follows still runs. One lookup covers the whole word.
  await app.mockInput.typeText(" ");
  await waitFor(() => app.model.suggestions.items.length === 2); await app.flush();
  expect(requests()).toBe(1);
  let frame = app.captureCharFrame();
  expect(frame).toContain("Skrillex  Artist"); expect(frame).toContain("Search result  Song · Artist");
  // The field keeps the keys: letters go into it, and the arrows choose.
  for (let step = 0; step < 3; step++) app.mockInput.pressArrow("down");
  app.mockInput.pressEnter();
  await waitFor(() => app.model.view === "artist:100"); await app.flush();
  expect(app.find("results")).toBeUndefined(); expect(app.shell.ui.search.focused).toBe(false);
  // Escape leaves the field in one press, with the list.
  await app.press("/"); expect(app.find("results")).toBeDefined();
  app.mockInput.pressEscape(); await waitFor(() => !app.shell.ui.search.focused); await app.flush();
  expect(app.find("results")).toBeUndefined(); expect(app.model.view).toBe("artist:100");
});

test.each([[{ layout: { order: ["content", "player"] } }, 36], [{}, 12]] as const)("a hidden search field appears for its key, with its whole list (%j, %i rows)", async (file, height) => {
  const app = await open(file, "songs");
  app.resize(90, height); await app.flush();
  expect(app.find("search-panel").visible).toBe(false);
  await app.press("/"); await app.mockInput.typeText("skr");
  await waitFor(() => app.model.suggestions.items.length === 2); await app.flush(); await app.flush();
  expect(app.find("search-panel").visible).toBe(true);
  expect(app.captureCharFrame()).toContain("Skrillex  Artist");
  expect(app.find("results").width).toBeGreaterThan(40);
  app.mockInput.pressEscape(); await waitFor(() => !app.find("search-panel").visible);
  expect(app.shell.ui.tracks.focused).toBe(true);
});

test("the filter of a short list opens for its key, and its values never cover or move the list", async () => {
  const app = await open({}, "songs");
  expect(app.find("filter-bar").visible).toBe(false);
  await app.press("F"); await app.flush(); await app.flush();
  expect(app.captureCharFrame()).toContain("Filter by words, or year 2017");
  const input = app.find("filter"), values = app.find("filter-values"), tracks = app.shell.ui.tracks, top = tracks.y;
  const shown = () => app.captureCharFrame().split("\n")[values.y]!;
  expect(values.y).toBe(input.y + 1); expect(top).toBeGreaterThan(values.y);
  // Plain words narrow the list and suggest nothing.
  await app.mockInput.typeText("sk"); await app.flush();
  expect(values.getChildren()).toHaveLength(0); expect(tracks.y).toBe(top);
  // A field's values stand in the blank row above the list.
  app.model.items = ["Skrillex", "Skream", "Burial"].map((artist, index): Media => ({ id: `i.${index}`, type: "library-songs", name: `Song ${index}`, artist, album: "", duration: 100 }));
  await app.model.setFilter({ text: "" }); app.shell.ui.filterInput.value = "";
  await app.mockInput.typeText("artist sk"); await app.flush();
  expect(shown()).toContain("Skream 1   Skrillex 1"); expect(shown().indexOf("Skream")).toBe(input.x); expect(tracks.y).toBe(top);
  // Down goes to the values, the arrows choose among them, and Enter takes one.
  app.mockInput.pressArrow("down"); app.mockInput.pressArrow("right"); app.mockInput.pressEnter(); await app.flush();
  expect(app.shell.ui.filterInput.value).toBe("artist Skrillex "); expect(app.model.shown.map(song => song.artist)).toEqual(["Skrillex"]);
  expect(values.getChildren()).toHaveLength(0);
  // Then down goes to the list.
  app.mockInput.pressArrow("down"); expect(tracks.focused).toBe(true);
  // A click takes a value too.
  await app.model.setFilter({ text: "" }); await app.press("F"); await app.mockInput.typeText("artist bu"); await app.flush();
  await app.click("filter-value:Burial"); expect(app.model.shown.map(song => song.artist)).toEqual(["Burial"]);
});

test("the filter suggests fields and values, and works on covers as on lists", async () => {
  const app = await open({}, "albums");
  app.model.items = [2016, 2017, 2019, 2021].map((year): Media => ({ id: `l.${year}`, type: "library-albums", name: `From ${year}`, artist: "Artist", album: "", duration: 0, releaseDate: `${year}-01-01` }));
  await app.model.setFilter({}); await app.flush();
  await app.press("F"); expect(app.shell.ui.filterInput.focused).toBe(true);
  await app.mockInput.typeText("year "); await app.flush();
  expect(app.captureCharFrame()).toContain("2021 1   2019 1   2017 1   2016 1");
  await app.mockInput.typeText("2017"); await app.flush();
  expect(app.shell.ui.grid.shelves.flatMap(shelf => shelf.tiles.map(tile => tile.media.id))).toEqual(["l.2017"]);
  await app.mockInput.typeText("-2020"); await app.flush();
  expect(app.shell.ui.grid.shelves.flatMap(shelf => shelf.tiles.map(tile => tile.media.id))).toEqual(["l.2017", "l.2019"]);
  expect(app.captureCharFrame()).toContain("2 of 4");
  app.mockInput.pressEscape(); await waitFor(() => !app.model.filter.text);
});

test("messages float above the player and leave, and there are no hints until they are asked for", async () => {
  const app = await open();
  expect(app.captureCharFrame()).not.toContain("Ready to play");
  expect(app.find("hints").visible).toBe(false);
  app.model.status = "Added to the queue: Soma"; app.model.changed(); await app.flush();
  const toast = app.find("toast"), player = app.find("player-panel");
  expect(app.captureCharFrame()).toContain("│ Added to the queue: Soma │");
  expect(toast.y + toast.height).toBeLessThanOrEqual(player.y);
  // It stands inside the panel and leaves the panel's lines whole, also after the window changed.
  for (const [width, height] of [[120, 36], [80, 24], [50, 30], [160, 50]] as const) {
    app.resize(width, height); await app.flush(); await new Promise(resolve => setTimeout(resolve, 5)); await app.flush();
    const panel = app.find("tracks-panel");
    expect(toast.visible).toBe(true);
    expect([toast.x > panel.x, toast.y > panel.y, toast.x + toast.width < panel.x + panel.width, toast.y + toast.height < panel.y + panel.height]).toEqual([true, true, true, true]);
    expect(app.captureCharFrame()).toContain("│ Added to the queue: Soma │");
  }
  await app.click("toast"); expect(app.captureCharFrame()).not.toContain("Added to the queue");
  await writeFile(lookFile(app.dir), JSON.stringify({ layout: { hints: true } }));
  await waitFor(() => app.find("hints").visible); await app.flush();
  expect(app.captureCharFrame().trimEnd().split("\n").at(-1)).toContain("? all keys   q quit");
});

test("changed keys work, and the shortcut window shows them", async () => {
  const app = await open({ keys: { next: ["x"], "play-pause": [] } }, "songs");
  await app.press("x"); await waitFor(() => app.commands.some(call => call.method === "next"));
  await app.press("n"); expect(app.commands.filter(call => call.method === "next")).toHaveLength(1);
  await app.press("?");
  expect(app.captureCharFrame()).toMatch(/Next song +x /); expect(app.captureCharFrame()).not.toContain("Play or pause");
});

// Another interface, such as a window of its own, can be built on the core as it is.
test("nothing outside src/ui and the entry point uses the terminal interface", async () => {
  const src = join(import.meta.dir, "..", "src");
  for (const name of await readdir(src)) {
    if (!name.endsWith(".ts") || name === "index.ts") continue;
    const text = await readFile(join(src, name), "utf8");
    expect(/from "@opentui|from "\.\/ui|import\("\.\/ui/.test(text), name).toBe(false);
  }
});

test("a chosen song says that it loads until it plays, and the buttons come in three sizes", async () => {
  const app = await open();
  const model = app.model as any;
  model.choose({ id: "9", type: "songs", name: "Late Start", artist: "Skrillex", album: "", duration: 100 }); await app.flush();
  expect(app.captureCharFrame()).toMatch(/Loading/); expect(app.captureCharFrame()).toContain("Late Start");
  model.unchoose(); await waitFor(() => !app.model.choosing); await model.refresh(); await app.flush();
  expect(app.captureCharFrame()).not.toMatch(/Loading/);
  app.resize(140, 40); await app.flush();
  const sizes = async (buttons: string) => { await writeFile(lookFile(app.dir), JSON.stringify({ player: { buttons } })); await waitFor(() => app.shell.ui.look.player.buttons === buttons); await app.flush(); const play = app.find("play-pause"); return [play.width, play.height]; };
  expect(await sizes("large")).toEqual([7, 3]);
  expect(await sizes("medium")).toEqual([5, 3]);
  expect(await sizes("small")).toEqual([3, 1]);
});

test("a page names the one before it, and a click there goes back", async () => {
  const app = await open(undefined, "albums");
  const title = () => app.captureCharFrame().split("\n")[app.find("tracks-panel").y]!;
  expect(title()).toContain("─ Albums ─");
  await app.click("grid:tile:albums:0"); await waitFor(() => !!app.model.detail); await app.flush();
  expect(title()).toContain(`${icon.back} Albums › Album `);
  // Only the way back answers, not the rest of the line.
  const panel = app.find("tracks-panel"), row = Array.from(title());
  await app.mockMouse.click(row.lastIndexOf("›") + 4, panel.y); await app.flush(); expect(app.model.detail).toBeDefined();
  await app.mockMouse.click(row.indexOf(icon.back), panel.y); await app.flush();
  expect(app.model.detail).toBeUndefined(); expect(app.model.view).toBe("albums");
  expect(title()).toContain("─ Albums ─");
});

test("a list shows what it is filtered or sorted by, and only as long", async () => {
  const app = await open(undefined, "songs"); app.resize(160, 40); await app.flush();
  app.model.items = app.model.items.map(item => ({ ...item, releaseDate: "2016-05-01" })); await app.model.setFilter({}); await app.flush();
  const header = () => { const line = app.captureCharFrame().split("\n")[app.find("tracks").y]!; return ["Title", "Artist", "Album", "Genre", "Year", "Added", "Time"].filter(name => line.includes(name)); };
  expect(header()).toEqual(["Title", "Artist", "Album", "Time"]);
  await app.model.setFilter({ text: "genre" }); await app.flush();
  expect(header()).toEqual(["Title", "Artist", "Album", "Genre", "Time"]);
  await app.model.setFilter({ text: "year 2010-2030" }); await app.flush();
  expect(app.model.shown.length).toBeGreaterThan(0); expect(header()).toEqual(["Title", "Artist", "Album", "Year", "Time"]);
  await app.model.setFilter({ text: "", sort: "year" }); await app.flush();
  expect(header()).toEqual(["Title", "Artist", "Album", "Year", "Time"]);
  await app.model.setFilter({ sort: "playlist" }); await app.flush();
  expect(header()).toEqual(["Title", "Artist", "Album", "Time"]);
});

test("a year filter shows the years at every window width, as a column or in the second line", async () => {
  const app = await open(undefined, "songs");
  app.model.items = app.model.items.map((item, index) => ({ ...item, loved: index === 1, releaseDate: "2016-05-01" }));
  await app.model.setFilter({ text: "year 2010-2019" });
  for (let width = 44; width <= 200; width += 6) {
    app.resize(width, 40); await app.flush();
    const list = app.captureCharFrame().split("\n").slice(app.find("tracks").y).join("\n");
    expect([width, list.split("2016").length - 1]).toEqual([width, app.model.shown.length]);
  }
});

test("titles start at the same place in every row, also the one that plays", async () => {
  const app = await open(undefined, "songs");
  const song = app.model.items[0]!, names = ["Soma", "Selected song", "Last song"];
  app.model.items = Array.from({ length: 12 }, (_, index) => ({ ...song, id: `s${index}`, name: names[index % 3]!, artist: index ? "Someone" : song.artist, loved: index % 4 === 0 }));
  await app.model.setFilter({});
  for (const width of [56, 160]) {
    app.resize(width, 40); await app.flush();
    const lines = app.captureCharFrame().split("\n").slice(app.find("tracks").y, app.find("tracks").y + app.find("tracks").height).map(line => Array.from(line));
    const starts = lines.flatMap(line => { const name = names.find(name => line.join("").includes(name + " ")); return name ? [line.findIndex((_, at) => line.slice(at, at + name.length).join("") === name)] : []; });
    expect(lines.some(line => line.includes(icon.play))).toBe(true);
    expect(starts.length).toBeGreaterThan(8); expect(new Set(starts).size).toBe(1);
  }
});

test("album covers name the year only while it is asked for", async () => {
  const app = await open(undefined, "albums"), year = app.model.items[0]!.releaseDate!.slice(0, 4);
  const covers = () => app.captureCharFrame().split("\n").slice(app.find("tracks-panel").y + 3).join("\n");
  expect(covers()).not.toContain(year);
  await app.model.setFilter({ text: `year ${year}` }); await app.flush();
  expect(covers()).toContain(year);
  await app.model.setFilter({ text: "" }); await app.flush();
  expect(covers()).not.toContain(year);
});

test("a click that comes after a list changed and before the next frame still counts", async () => {
  const app = await open(undefined, "songs");
  for (const change of [() => app.shell.ui.tracks.drawRows(), () => { app.shell.ui.tracks.drawRows(); app.shell.ui.tracks.drawRows(); }, () => { app.model.items = [...app.model.items]; app.model.changed(); }]) {
    const { x, y } = app.find("tracks:row:1"); change();
    await app.mockMouse.click(x + 2, y, 2); await app.flush();
    expect(app.captureCharFrame()).toContain("─ Selected song ─");
    // The menu's own lines are drawn again as well.
    await app.press("m"); expect(app.find("menu")).toBeUndefined();
  }
  // A song that left the list meanwhile is not played, and no other one is in its place.
  const { x, y } = app.find("tracks:row:1"), before = app.commands.length;
  app.model.items = app.model.items.filter((_, index) => index !== 1); await app.model.setFilter({});
  await app.mockMouse.click(x + 2, y); await app.flush();
  expect(app.commands.slice(before).some(call => call.method === "play")).toBe(false);

  await app.model.open("albums"); await app.flush();
  const { x: left, y: top } = app.find("grid:tile:albums:0"), id = app.model.items[0]!.id;
  app.shell.ui.grid.draw(); await app.mockMouse.click(left + 3, top + 2);
  await waitFor(() => app.model.detail?.id === id);
});

test("the drawn playback buttons stay while the window changes its size", async () => {
  const app = await open(), names = ["previous", "play-pause", "next"];
  const drawn = () => names.map(name => app.find(name).getChildren().some((child: any) => child instanceof ImageRenderable));
  let known = true;
  Object.defineProperty(app.renderer, "capabilities", { get: () => ({ kitty_graphics: true }) });
  Object.defineProperty(app.renderer, "resolution", { get: () => known ? { width: app.renderer.terminalWidth * 10, height: app.renderer.terminalHeight * 20 } : null });
  app.renderer.emit("capabilities", {}); expect(drawn()).toEqual([true, true, true]);
  // OpenTUI does not know the window's pixels from a resize until the terminal answers.
  known = false;
  app.resize(185, 46); await app.flush(); expect(drawn()).toEqual([true, true, true]);
});

test("the thumb buttons go back and forward through pages and the sidebar, and click nothing", async () => {
  const app = await open(undefined, "songs"), { model } = app;
  const thumb = async (code: number) => { for (const end of ["M", "m"]) app.renderer.stdin.emit("data", Buffer.from(`\x1b[<${code};40;12${end}`)); await app.flush(); };
  await model.open("albums"); await model.openCollection(model.items[0]!); await app.flush();
  const album = model.detail!.id, before = app.commands.length;
  const seen = async (code: number) => { await thumb(code); return model.view; };
  expect([await seen(128), await seen(128), await seen(128), await seen(128)]).toEqual(["albums", "songs", "home", "home"]);
  expect([await seen(129), await seen(129), await seen(129)]).toEqual(["songs", "albums", `collection:library-albums:${album}`]);
  expect(model.items.length).toBeGreaterThan(0); expect(model.history).toHaveLength(1);
  // Escape goes back to the list the album was opened from, and forward opens it again.
  await app.press("ESCAPE"); await waitFor(() => model.view === "albums"); expect(await seen(129)).toContain(album);
  // A new page ends the way forward.
  await thumb(128); await model.open("artists"); expect(await seen(129)).toBe("artists");
  // Moving with a thumb button held, or its release alone, does nothing. A window over the page closes first.
  expect(await seen(160)).toBe("artists");
  await app.press("?"); expect(app.find("shortcuts")).toBeDefined();
  expect(await seen(128)).toBe("artists"); expect(app.find("shortcuts")).toBeUndefined();
  expect(await seen(128)).toBe("albums");
  expect(app.commands.slice(before).some(call => call.method.startsWith("play"))).toBe(false);
});

test("search shows albums and artists together, and leaves no empty rows under them", async () => {
  const app = await open();
  const make = (type: string, count: number): Media[] => Array.from({ length: count }, (_, index) => ({ id: `${type}${index}`, type, name: `${type} ${index}`, artist: "Someone", album: "Album", duration: 200, loved: false }));
  app.model.library.search = async () => [...make("songs", 25), ...make("albums", 23), ...make("artists", 9)];
  await app.model.search("drake");
  for (const [width, height] of [[180, 48], [120, 45], [160, 60], [200, 70], [100, 42]] as const) {
    app.resize(width, height); await app.flush(); await app.renderOnce(); await app.renderOnce();
    const frame = app.captureCharFrame(), where = `${width}x${height}\n${frame}`, panel = app.find("tracks-panel");
    expect(frame, where).toContain("Albums"); expect(app.find("grid:tile:artists:0"), where).toBeDefined();
    const last = app.find("grid:tile:artists:0");
    expect(panel.y + panel.height - 1 - (last.y + last.height), where).toBeLessThanOrEqual(3);
  }
});

test("tabs show every part of the library while there is room, and arrows lead to the rest", async () => {
  const app = await open({ layout: { sidebar: "left" } }, "settings");
  const tab = (id: string) => app.find(`sidebar:row:${id}`);
  // Changed in Settings, as a listener does.
  await saveLook({ layout: { sidebar: "tabs" } }, app.dir); await app.shell.reload(); await app.flush();
  for (const { id } of app.model.navigation()) expect(tab(id), id).toBeDefined();
  expect(app.find("sidebar:before")).toBeUndefined(); expect(app.find("sidebar:after")).toBeUndefined();

  const resize = async (width: number) => { app.resize(width, 36); await app.flush(); await app.renderOnce(); };
  await resize(44);
  expect(tab("settings")).toBeDefined(); expect(tab("home")).toBeUndefined();
  // The arrows go through all of them without opening one.
  const seen = new Set<string>(), note = () => { for (const { id } of app.model.navigation()) if (tab(id)) seen.add(id); };
  while (app.find("sidebar:before")) { note(); const { x, y } = app.find("sidebar:before"); await app.mockMouse.click(x, y); await app.flush(); }
  expect(tab("home")).toBeDefined();
  while (app.find("sidebar:after")) { note(); const { x, y } = app.find("sidebar:after"); await app.mockMouse.click(x, y); await app.flush(); }
  note(); expect(seen.size).toBe(app.model.navigation().length); expect(app.model.view).toBe("settings");
  // A wider window shows them all again.
  await resize(140); expect(tab("home")).toBeDefined(); expect(app.find("sidebar:before")).toBeUndefined();
});

test("one click of the wheel is one row, however often the terminal reports it, and a fast wheel goes further", async () => {
  const app = await open(undefined, "songs"), list = app.shell.ui.tracks;
  app.model.items = Array.from({ length: 300 }, (_, index): Media => ({ id: `s${index}`, type: "library-songs", name: `Song ${index}`, artist: "Someone", album: "", duration: 100, loved: false }));
  await app.model.setFilter({}); await app.flush();
  const { x, y } = app.find("tracks");
  // One click of the wheel, as terminals send it: every report in one piece.
  const turn = (reports: number, down = true) => app.renderer.stdin.emit("data", Buffer.from(`\x1b[<${down ? 65 : 64};${x + 5};${y + 5}M`.repeat(reports)));
  turn(3); expect(list.index).toBe(1);
  await Bun.sleep(150); turn(1); expect(list.index).toBe(2);
  // A change of direction counts at once.
  turn(3, false); expect(list.index).toBe(1);
  await Bun.sleep(150);
  for (let click = 0; click < 20; click++) { turn(3); await Bun.sleep(8); }
  // Twenty single steps would end at 21.
  expect(list.index).toBeGreaterThan(30);
  // Covers go one row a click.
  await app.model.open("albums"); app.model.items = Array.from({ length: 90 }, (_, index): Media => ({ id: `a${index}`, type: "library-albums", name: `Album ${index}`, artist: "Someone", album: "", duration: 0 }));
  await app.model.setFilter({}); await app.flush(); await Bun.sleep(150);
  const grid = app.shell.ui.grid; grid.select("a0"); turn(3); expect(grid.tile).toBe(grid.columns);
});

test("the menu of a filtered queue changes the song it was opened on, also when the queue moved on meanwhile", async () => {
  const app = await open(undefined, "queue"), { model } = app;
  const names = () => model.items.map(item => item.name);
  for (const name of ["Alpha", "Bravo", "Delta", "Echo"]) await model.enqueue({ id: name, type: "songs", name, artist: "Someone", album: "Album", duration: 100 }, false);
  await model.open("queue"); expect(names()).toEqual(["Alpha", "Bravo", "Delta", "Echo"]);
  const menu = async (name: string) => { await model.setFilter({ text: name }); await app.flush(); await app.click("tracks:row:0", 2); await waitFor(() => app.find("menu:unqueue")); };
  await menu("delta"); await app.click("menu:play-next"); await waitFor(() => names()[0] === "Delta");
  expect(names()).toEqual(["Delta", "Alpha", "Bravo", "Echo"]);
  // Another song leaves the queue while the menu is open.
  await menu("bravo"); await model.removeQueued(0); expect(names()).toEqual(["Alpha", "Bravo", "Echo"]);
  await app.click("menu:unqueue"); await waitFor(() => names().length === 2); expect(names()).toEqual(["Alpha", "Echo"]);
  // The song itself is gone already, so nothing else goes in its place.
  await menu("echo"); await model.removeQueued(1); await app.click("menu:unqueue");
  expect(names()).toEqual(["Alpha"]); expect(model.status).toContain("not in the queue any more");
});

test("each drawn button and the note give their old picture back", async () => {
  const made: NativeImage[] = [], create = NativeImage.fromRgba;
  NativeImage.fromRgba = (...args) => { const image = create.apply(NativeImage, args); made.push(image); return image; };
  cleanup.push(() => { NativeImage.fromRgba = create; });
  const app = await open();
  Object.defineProperty(app.renderer, "capabilities", { get: () => ({ kitty_graphics: true }) });
  Object.defineProperty(app.renderer, "resolution", { get: () => ({ width: app.renderer.terminalWidth * 10, height: app.renderer.terminalHeight * 20 }) });
  app.renderer.emit("capabilities", {}); await app.flush();
  for (let turn = 0; turn < 4; turn++) { app.find("play-pause").set(turn % 2 ? "play" : "pause"); await app.flush(); }
  expect(made.length).toBeGreaterThan(5);
  // The picture on screen keeps the image's own reference, and Peel's are all given back.
  expect(app.find("play-pause").getChildren()[0].image.width).toBeGreaterThan(0);
  for (const image of made) expect(() => image.width).toThrow();
});

test("a cover that failed to load is asked for again after a while", async () => {
  let asked = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { asked++; return new Response("", { status: 503 }); } });
  allowArtworkOrigin(server.url.origin); retryArtworkAfter(100); cleanup.push(() => { server.stop(true); allowArtworkOrigin(); retryArtworkAfter(); });
  const dir = await folder(), load = () => cover(`${server.url}{w}x{h}bb.jpg`, dir);
  expect(await load()).toBeUndefined(); await load(); expect(asked).toBe(1);
  await Bun.sleep(200); await load(); expect(asked).toBe(2);
});

test("only the devices window and the play key take keys while it is open", async () => {
  const app = await open(undefined, "songs");
  app.model.devices = [{ id: "self", name: "desk", self: true, paired: true, online: true, output: true }, { id: "other", name: "laptop", self: false, paired: true, online: true, output: false }];
  app.model.onPlayOn = async () => {};
  await app.press("d"); expect(app.find("devices-view")).toBeDefined();
  const before = app.commands.length;
  for (const key of ["n", "a", "f", "2", "/"]) await app.press(key);
  expect(app.commands).toHaveLength(before); expect([app.model.view, app.find("search").focused]).toEqual(["songs", false]);
  await app.press(" "); await waitFor(() => app.commands.some(call => call.method === "toggle"));
  await app.press("ESCAPE"); await waitFor(() => !app.find("devices-view"));
});
