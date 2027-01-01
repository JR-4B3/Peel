// The whole interface at many window sizes: nothing overlaps, nothing leaves its box, and the
// lines of the panels meet.
import { afterEach, expect, test } from "bun:test";
import { BoxRenderable, TextRenderable, type Renderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import { defaults } from "../src/config";
import { Model } from "../src/model";
import type { Media } from "../src/types";
import { PeelUI } from "../src/ui";
import { readLook, type LookChange } from "../src/ui/look";
import { applyStyle } from "../src/ui/theme";
import { fixture } from "./fixture";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const names = ["Soma", "An Extraordinarily Long Song Title That Goes On And On Well Past Any Window", "とても長いプレイリストの名前は狭いウィンドウより長い", "Beyoncé 🎧 Live"];
const many = (type: string): Media[] => Array.from({ length: 60 }, (_, index) => ({
  id: `${type}.${index}`, type, name: names[index % names.length]!, artist: names[(index + 1) % names.length]!, album: names[(index + 2) % names.length]!, duration: index % 7 ? 200 : 4000,
  releaseDate: `${1960 + index}-01-01`, added: "2024-05-01", genre: "Hip-Hop/Rap", trackCount: 12, loved: index % 3 === 0,
}));

interface Box { id: string; x: number; y: number; right: number; bottom: number; layer: number }
// Every piece of text on the screen, cut to the boxes around it as the renderer cuts it.
function pieces(root: Renderable, width: number, height: number) {
  const found: Box[] = [];
  const walk = (node: any, clip: Box, layer: number) => {
    if (!node.visible || node.width < 1 || node.height < 1) return;
    const own: Box = { id: node.id, x: Math.max(node.x, clip.x), y: Math.max(node.y, clip.y), right: Math.min(node.x + node.width, clip.right), bottom: Math.min(node.y + node.height, clip.bottom), layer: node.zIndex || layer };
    if (own.right <= own.x || own.bottom <= own.y) return;
    if (node instanceof TextRenderable && node.plainText.trim()) found.push(own);
    const inside = node instanceof BoxRenderable && (node as any).overflow === "hidden" ? own : { ...own, x: clip.x, y: clip.y, right: clip.right, bottom: clip.bottom };
    for (const child of node.getChildren()) walk(child, inside, own.layer);
  };
  walk(root, { id: "window", x: 0, y: 0, right: width, bottom: height, layer: 0 }, 0);
  return found;
}

async function start(change: LookChange = {}, width = 120, height = 36) {
  const api = fixture(); cleanup.push(() => api.server.stop(true));
  const app = await createTestRenderer({ width, height }); cleanup.push(() => app.renderer.destroy());
  applyStyle(readLook(change).look); cleanup.push(() => applyStyle(readLook({}).look));
  api.playback.nowPlaying = { name: names[1]!, artistName: names[2]!, albumName: names[1]! };
  const model = new Model(api.library, api.player, structuredClone(defaults));
  model.devices = [{ id: "self", name: "desk", self: true, paired: true, online: true, output: true }, { id: "other", name: "Living room speaker system", self: false, paired: true, online: true, output: false }];
  model.onPlayOn = async () => {};
  const { look, problems } = readLook(change);
  expect(problems).toEqual([]);
  const ui = new PeelUI(app.renderer, model, undefined, undefined, { look, changeLook: () => {}, problems: [] }); cleanup.push(() => ui.dispose());
  await model.start(); await model.releases; await model.refresh();
  return { ...app, model, ui };
}

function check(app: Awaited<ReturnType<typeof start>>, where: string, floating = false) {
  const { terminalWidth: width, terminalHeight: height } = app.renderer;
  const find = (id: string) => app.renderer.root.findDescendantById(id) as any;
  const shown = (node: any) => { for (let at = node; at; at = at.parent) if (at.visible === false) return false; return !!node; };
  const text = pieces(app.renderer.root, width, height);
  for (let a = 0; a < text.length; a++) for (let b = a + 1; b < text.length; b++) {
    const one = text[a]!, two = text[b]!;
    if (one.layer !== two.layer) continue;
    if (one.x < two.right && two.x < one.right && one.y < two.bottom && two.y < one.bottom) throw new Error(`${where}: ${JSON.stringify(one)} overlaps ${JSON.stringify(two)}\n${app.captureCharFrame()}`);
  }
  // The buttons are whole.
  const ui = app.ui as any;
  for (const button of [...ui.player.controls, ...ui.player.buttons, ...ui.collectionButtons, ...ui.filterBar.buttons, ui.topBar.devicesButton]) {
    if (!shown(button) || !button.width) continue;
    for (let box = button.parent; box && box !== app.renderer.root; box = box.parent)
      if (button.x < box.x || button.x + button.width > box.x + box.width || button.y < box.y || button.y + button.height > box.y + box.height) throw new Error(`${where}: ${button.id} is cut off by ${box.id}\n${app.captureCharFrame()}`);
  }
  // A window over them covers a corner.
  if (floating) return;
  // Panels have four whole corners and leave the same margin.
  const frame = app.captureCharFrame().split("\n").map(line => [...line].flatMap(char => Bun.stringWidth(char) === 2 ? [char, ""] : [char]));
  const panels = ["search-panel", "sidebar-panel", "tracks-panel", "lyrics-panel"].map(find).filter(shown);
  for (const panel of panels) {
    const corners = [frame[panel.y]?.[panel.x], frame[panel.y]?.[panel.x + panel.width - 1], frame[panel.y + panel.height - 1]?.[panel.x], frame[panel.y + panel.height - 1]?.[panel.x + panel.width - 1]];
    if (panel.height < 2 || corners.join("") !== (ui.look.corners === "none" ? "    " : "╭╮╰╯")) throw new Error(`${where}: ${panel.id} has the corners ${corners}\n${app.captureCharFrame()}`);
  }
  if (panels.length) {
    expect(Math.min(...panels.map(panel => panel.x)), where).toBe(1);
    expect(Math.max(...panels.map(panel => panel.x + panel.width)), where).toBe(width - 1);
  }
}

// Two frames settle a new size: the first gives each box its size, and the second draws what the
// boxes changed because of it.
async function sized(app: Awaited<ReturnType<typeof start>>, width: number, height: number) { app.resize(width, height); await app.renderOnce(); await app.renderOnce(); }

const views = ["home", "new", "search", "songs", "albums", "albums list", "settings", "queue", "artist"];
async function open(app: Awaited<ReturnType<typeof start>>, view: string) {
  const { model } = app;
  if (view === "artist") { await model.openArtist({ id: "100", type: "artists", name: "Skrillex", artist: "", album: "", duration: 0 }); return; }
  if (view === "search") { await model.search("skrillex"); return; }
  model.asList.delete("albums"); if (view === "albums list") model.asList.add("albums");
  await model.open(view.split(" ")[0]!);
  if (view === "songs" || view.startsWith("albums")) { model.items = many(view === "songs" ? "library-songs" : "library-albums"); await model.setFilter({}); }
}

const widths = [20, 34, 48, 60, 75, 76, 90, 110, 111, 140, 200], heights = [8, 12, 17, 24, 28, 32, 48];
for (const view of views) test(`nothing overlaps or is cut off on ${view}, with and without lyrics`, async () => {
  const app = await start();
  await open(app, view);
  for (const lyrics of [false, true]) {
    if (lyrics) (app.ui as any).toggleLyrics();
    for (const width of widths) for (const height of heights) {
      await sized(app, width, height);
      check(app, `${view} at ${width}x${height}${lyrics ? " with lyrics" : ""}`);
    }
  }
}, 30_000);

// Covers that have just appeared are one cell wide until the next frame.
test.each([undefined, "tabs"] as const)("covers can appear from any page and at any size (sidebar %s)", async sidebar => {
  const app = await start(sidebar ? { layout: { sidebar } } : {});
  (app.ui as any).toggleLyrics();
  for (const from of ["settings", "queue", "songs"]) for (const to of ["artist", "home", "search", "albums"]) { await open(app, from); await app.flush(); await open(app, to); await app.flush(); check(app, `${to} from ${from}`); }
  // An empty shelf is a line of text instead of covers.
  const grid = (app.ui as any).grid, shelves = [{ id: "none", title: "Albums", empty: "Loading...", tiles: [] }, ...grid.shelves];
  for (let width = 1; width <= 40; width++) for (const height of [1, 2, 5, 9, 20]) { grid.flexGrow = 0; grid.width = width; grid.height = height; await app.renderOnce(); for (const wrap of [false, true]) grid.setShelves(shelves, wrap); await app.renderOnce(); }
}, 30_000);

test("an error while drawing is passed on, and the next change draws the page", async () => {
  const app = await start(), errors: unknown[] = [], ui = app.ui as any;
  ui.options.onError = (error: unknown) => errors.push(error);
  const real = ui.grid.setShelves.bind(ui.grid); let broken = true;
  ui.grid.setShelves = (...args: unknown[]) => { if (broken) throw new Error("no room"); real(...args); };
  await open(app, "artist");
  expect(errors.length).toBeGreaterThan(0); expect(app.model.loading).toBe(false);
  broken = false; app.model.changed(); await app.flush(); await app.flush();
  expect(app.captureCharFrame()).toContain("Albums");
  // A new window size and another focus draw too.
  const update = ui.update.bind(ui); ui.update = () => { throw new Error("no room"); };
  for (const draw of [() => ui.resize(), () => ui.focusChange()]) { errors.length = 0; draw(); expect(errors).toHaveLength(1); }
  ui.update = update;
}, 30_000);

test("an open menu stays inside a window that gets lower, and a playlist can be deleted from the sidebar", async () => {
  const app = await start({}, 120, 50), ui = app.ui as any, playlist = app.model.editablePlaylists[0]!; await open(app, "songs");
  for (const y of [1, 25, 47]) {
    app.resize(120, 50); await app.flush(); ui.openSidebarMenu(`playlist:${playlist.id}`, { x: 4, y }); await app.flush();
    expect(app.renderer.root.findDescendantById("menu:remove")).toBeTruthy();
    for (const rows of [12, 8, 5]) { app.resize(120, rows); await app.flush(); const view = ui.popup.view; expect([view.y >= 0, view.y + view.height <= rows]).toEqual([true, true]); }
    ui.popup.close();
  }
});

test("the song can take more of the player, beside or above its buttons", async () => {
  const cells: Record<string, number> = {}, name = "Goldberg Variations, BWV 988: Variation 25 a 2 Clav.";
  for (const song of ["auto", "wide", "row", 20, 50] as const) {
    const app = await start({ player: { song } }, 95, 48), { model } = app; await open(app, "songs");
    await model.activate({ ...model.items[0]!, name }); await app.flush(); 
    cells[song] = (app.renderer.root.findDescendantById("now-playing") as any).width;
  }
  expect(cells.wide).toBeGreaterThan(cells.auto! + 8); expect(cells.row).toBe(name.length);
  expect(cells[20]).toBeLessThan(cells.auto!); expect(cells[50]).toBeGreaterThanOrEqual(cells.wide!);
}, 30_000);

test("a menu opened from the player closes the search results", async () => {
  const app = await start(), ui = app.ui as any, { model } = app; await open(app, "songs");
  await model.activate(model.items[0]!); ui.search.focus(); ui.search.value = "soma"; model.suggest("soma"); ui.results.update(); await app.flush();
  ui.openMenu(model.playing, { x: 10, y: 20 }, { player: true }); await app.flush();
  expect([ui.search.focused, Boolean(ui.popup)]).toEqual([false, true]); expect(Boolean(app.renderer.root.findDescendantById("results"))).toBe(false);
});

test("clicks and the wheel do not reach what is under the pairing window", async () => {
  const app = await start(), { model } = app; await open(app, "songs");
  model.pairing = { id: "1", name: "laptop", state: "confirm", code: "123456", incoming: true, accept: () => {}, decline: () => {} } as any; model.changed(); await app.flush();
  const row = app.renderer.root.findDescendantById("albums") ?? app.renderer.root.findDescendantById("sidebar:row:albums") as any, view = model.view, volume = model.playback.volume;
  await app.mockMouse.click(row.x + 2, row.y); await app.mockMouse.click(row.x + 2, row.y, 2); await app.mockMouse.scroll(60, 33, "up"); await app.flush();
  expect([model.view, model.playback.volume, Boolean((app.ui as any).popup)]).toEqual([view, volume, false]);
  model.pairing = undefined; model.changed(); await app.flush();
  await app.mockMouse.click(row.x + 2, row.y); await app.flush(); expect(model.view).toBe("albums");
});

const looks: Record<string, LookChange> = {
  "the player at the top": { layout: { order: ["player", "search", "content"] } },
  "the search field at the bottom": { layout: { order: ["content", "search", "player"] } },
  "a hidden search field and hints": { layout: { order: ["content", "player"], hints: true } },
  "the sidebar at the right": { layout: { sidebar: "right", lyrics: "left", sidebarWidth: 40 } },
  "tabs": { layout: { sidebar: "tabs" } },
  "large buttons and all controls": { player: { buttons: "large", controls: ["shuffle", "previous", "rewind", "play", "forward", "next", "repeat"] } },
  "more room for the song": { player: { song: "wide" } },
  "most of the player for the song, and nothing at the right": { player: { song: 85, volume: false, quality: false }, layout: { lyricsWidth: 120 } },
  "little room for the song, no lines and narrow lyrics": { corners: "none", player: { song: 15 }, layout: { lyricsWidth: 24 }, lists: { widths: { title: 20, artist: 1, album: 1 } } },
  "titles that give way": { lists: { widths: { title: 1, artist: 20, genre: 20 }, songColumns: ["artist", "album", "genre", "time"] } },
  "large buttons below the song": { player: { song: "row", buttons: "large" } },
  "small buttons without a cover": { player: { buttons: "small", cover: false } },
  "a bare player": { player: { controls: ["play"], volume: false, quality: false, cover: false } },
  "large covers and two-line rows": { lists: { covers: "large", rows: "two-line" } },
  "small covers and every column": { icons: "plain", lists: { covers: "small", rows: "one-line", songColumns: ["artist", "album", "genre", "year", "added", "songs", "time"], albumColumns: ["artist", "genre", "year", "added", "songs", "time"] } },
};
for (const [name, change] of Object.entries(looks)) test(`nothing overlaps or is cut off with ${name}`, async () => {
  const app = await start(change);
  for (const view of ["songs", "albums", "artist"]) {
    await open(app, view);
    for (const width of [30, 48, 76, 90, 111, 160]) for (const height of [12, 20, 24, 30, 48]) {
      await sized(app, width, height);
      check(app, `${name}: ${view} at ${width}x${height}`);
    }
  }
}, 30_000);

test("open windows stay inside every window size", async () => {
  const app = await start();
  await open(app, "songs"); await app.flush();
  const ui = app.ui as any;
  const windows: Record<string, () => void> = {
    menu: () => app.mockInput.pressKey("m"), choices: () => app.mockInput.pressKey("o"), shortcuts: () => app.mockInput.pressKey("?"), "devices-view": () => app.mockInput.pressKey("d"),
  };
  for (const [id, show] of Object.entries(windows)) {
    show(); await app.flush();
    for (const width of widths) for (const height of heights) {
      await sized(app, width, height);
      const view = app.renderer.root.findDescendantById(id)!, where = `${id} at ${width}x${height}`;
      expect(view, where).toBeDefined();
      if (view.x < 0 || view.y < 0 || view.x + view.width > width || view.y + view.height > height) throw new Error(`${where} leaves the window: ${[view.x, view.y, view.width, view.height]}\n${app.captureCharFrame()}`);
      check(app, where, true);
    }
    app.resize(120, 36); await app.flush();
    app.mockInput.pressKey(id === "devices-view" ? "d" : "q"); await app.flush();
    expect(app.renderer.root.findDescendantById(id), id).toBeUndefined();
    if (id !== "devices-view") expect(Boolean(ui.popup)).toBe(false);
  }
}, 30_000);
