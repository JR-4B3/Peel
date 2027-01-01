// Switching back to a list shows its songs at once, then replaces them with Apple's newer answer.
import { expect, test } from "bun:test";
import { Model } from "../src/model";
import { stopped, type Library, type Media, type Page, type Player } from "../src/types";

const song = (id: string): Media => ({ id, catalogId: id, type: "songs", name: id, artist: "Artist", album: "Album", duration: 100 });
const empty = async (): Promise<Page> => ({ items: [], more: false });

function setup() {
  const library = {
    recent: async () => [], releases: async () => [], playlists: async () => [], search: async () => [],
    songs: empty, playlist: empty, album: empty, albums: empty, artists: empty,
    artistId: async () => "artist", artist: async () => ({ artist: { ...song("artist"), type: "artists" }, top: [], shelves: [] }),
    ratings: async () => new Set<string>(), albumFavourite: async () => false, favouriteAlbum: async () => {},
  } as unknown as Library & { songs: (id?: string, offset?: number) => Promise<Page> };
  const player = {} as Player;
  return { model: new Model(library, player), library, player };
}

const ids = (model: Model) => model.items.map(item => item.id);

test("a list opened before shows its songs while Apple is asked again", async () => {
  const { model, library } = setup();
  library.songs = async () => ({ items: [song("1"), song("2")], more: false });
  await model.open("songs");
  await model.open("albums");

  let answer!: (page: Page) => void;
  library.songs = () => new Promise(resolve => { answer = resolve; });
  const opening = model.open("songs");
  // The old songs show at once. Nothing on screen says the list is loading from scratch.
  expect(ids(model)).toEqual(["1", "2"]);

  answer({ items: [song("1"), song("2"), song("3")], more: false });
  await opening;
  expect({ items: ids(model), loading: model.loading }).toEqual({ items: ["1", "2", "3"], loading: false });
});

test("a refreshed list shows earlier hearts until Apple answers again", async () => {
  const { model, library } = setup();
  library.songs = async () => ({ items: [song("1"), song("2")], more: false });
  library.ratings = async () => new Set(["1"]);
  await model.open("songs"); await Bun.sleep(0);
  await model.open("albums");

  const asked: string[][] = [];
  let answer!: (loved: Set<string>) => void;
  library.songs = async () => ({ items: [song("1"), song("2"), song("3")], more: false });
  library.ratings = songs => { asked.push(songs.map(item => item.id)); return new Promise(resolve => { answer = resolve; }); };
  await model.open("songs");
  const marks = () => model.items.map(item => [item.id, item.loved]);
  expect(marks()).toEqual([["1", true], ["2", false], ["3", undefined]]);
  // Every song is asked again, since a favourite can change on another device.
  expect(asked).toEqual([["1", "2", "3"]]);
  answer(new Set(["2"])); await Bun.sleep(0);
  expect(marks()).toEqual([["1", false], ["2", true], ["3", false]]);
});

test("a song listed twice stays two entries after a refresh", async () => {
  const { model, library } = setup();
  library.songs = async () => ({ items: [song("1"), song("2"), song("1")], more: false });
  await model.open("songs");
  await model.open("albums");
  await model.open("songs");
  expect(model.items[0]).not.toBe(model.items[2]);
  expect(model.items.indexOf(model.items[2]!)).toBe(2);
});

test("an emptied list does not show its old songs on the next visit", async () => {
  const { model, library } = setup();
  library.songs = async () => ({ items: [song("1")], more: false });
  await model.open("songs");
  await model.open("albums");
  library.songs = async () => ({ items: [], more: false });
  await model.open("songs");
  await model.open("albums");
  library.songs = () => new Promise(() => {});
  void model.open("songs");
  expect(model.items).toEqual([]);
});

test("going back to a list whose refresh was interrupted asks Apple again", async () => {
  const { model, library } = setup();
  library.songs = async () => ({ items: [song("1")], more: false });
  await model.open("songs");
  await model.open("albums");

  let asked = 0;
  library.songs = async () => { asked++; return asked === 1 ? new Promise(() => {}) : { items: [song("1"), song("2")], more: false }; };
  void model.open("songs");
  await model.openCollection({ ...song("a"), type: "library-albums" });
  await model.back(); await Bun.sleep(0);
  expect({ asked, items: ids(model), loading: model.loading }).toEqual({ asked: 2, items: ["1", "2"], loading: false });
});

test("a long list keeps only its first songs for the next visit", async () => {
  const { model, library } = setup();
  const page = (offset: number): Page => ({ items: Array.from({ length: 100 }, (_, index) => song(String(offset + index))), more: offset < 900 });
  library.songs = async (_id, offset = 0) => page(offset);
  await model.open("songs");
  await model.load(true, Infinity);
  expect(model.items.length).toBe(1000);
  await model.open("albums");

  const offsets: number[] = [];
  library.songs = async (_id, offset = 0) => { offsets.push(offset); return page(offset); };
  await model.open("songs");
  expect({ count: model.items.length, more: model.more, offsets }).toEqual({ count: 500, more: true, offsets: [0, 100, 200, 300, 400] });
});

test("a list left halfway through loading continues from the songs it had", async () => {
  const { model, library } = setup();
  const page = (offset: number): Page => ({ items: Array.from({ length: 100 }, (_, index) => song(String(offset + index))), more: offset < 900 });
  let stall = false;
  library.songs = async (_id, offset = 0) => { if (stall && offset) await new Promise(() => {}); return page(offset); };
  stall = true;
  void model.open("songs"); await Bun.sleep(0);
  expect(model.items.length).toBe(100);
  await model.open("albums");

  stall = false;
  const opening = model.open("songs");
  expect(model.items.length).toBe(100);
  await opening;
  // The refresh loads up to the usual background limit.
  expect({ count: model.items.length, more: model.more }).toEqual({ count: 500, more: true });
});

test("a failed refresh keeps the shown list", async () => {
  const { model, library } = setup();
  library.songs = async () => ({ items: [song("1")], more: false });
  await model.open("songs");
  await model.open("albums");
  library.songs = async () => { throw new Error("Apple Music did not answer."); };
  await model.open("songs");
  expect({ items: ids(model), loading: model.loading, status: model.status }).toEqual({ items: ["1"], loading: false, status: "Apple Music did not answer." });
});

test("the queue is always read again", async () => {
  const { model } = setup();
  const reads: number[] = [];
  Object.assign(model, { connected: true });
  Object.assign(model.player as object, { queue: async (offset: number) => { reads.push(offset); return { items: reads.length > 1 ? [song("b")] : [song("a")], more: false }; } });
  await model.open("queue");
  await model.open("albums");
  const opening = model.open("queue");
  expect(model.items).toEqual([]);
  await opening;
  expect(ids(model)).toEqual(["b"]);
});

test("the sidebar's lists are read ahead, so even a first visit shows songs at once", async () => {
  const { model, library } = setup();
  const asked: string[] = [];
  const favourite = { ...song("p.fav"), type: "library-playlists", favourite: true };
  // Many playlists come before the library's own lists in the sidebar.
  library.playlists = async () => [favourite, ...Array.from({ length: 20 }, (_, index) => ({ ...song(`p.${index}`), type: "library-playlists" }))];
  library.songs = async (id, offset = 0) => { asked.push(`${id ?? "all"}@${offset}`); return { items: [song(id ?? "all")], more: false }; };
  library.albums = async () => ({ items: [{ ...song("album"), type: "library-albums" }], more: false });
  await (model as unknown as { loadNavigation(): Promise<void> }).loadNavigation();
  await Bun.sleep(10);
  // Only first pages, of at most twelve lists, the library's own first. Nothing for the queue or settings.
  expect(asked).toContain("all@0");
  expect(asked).toContain("p.fav@0");
  expect(asked.every(call => call.endsWith("@0"))).toBe(true);
  expect(asked.length).toBe(12 - 2);

  library.songs = () => new Promise(() => {});
  void model.open("favourites");
  expect(ids(model)).toEqual(["p.fav"]);
  void model.open("albums");
  expect(ids(model)).toEqual(["album"]);
});

test("a read ahead list grows page by page once the new answer covers it", async () => {
  const { model, library } = setup();
  const page = (offset: number): Page => ({ items: Array.from({ length: 100 }, (_, index) => song(String(offset + index))), more: offset < 900 });
  library.songs = async () => page(0);
  await (model as unknown as { loadNavigation(): Promise<void> }).loadNavigation();
  await Bun.sleep(10);
  const first = model["lists"].get("songs")!.items;

  const answers = new Map<number, (page: Page) => void>();
  library.songs = (_id, offset = 0) => new Promise(resolve => answers.set(offset, resolve));
  const opening = model.open("songs");
  expect(model.items).toBe(first);
  answers.get(0)!(page(0)); await Bun.sleep(0);
  // The new first page covers the read ahead one, so it shows and the next pages follow.
  expect({ count: model.items.length, loading: model.loading }).toEqual({ count: 100, loading: true });
  expect(model.items).not.toBe(first);
  for (const offset of [100, 200, 300, 400]) answers.get(offset)!(page(offset));
  await opening;
  expect({ count: model.items.length, loading: model.loading }).toEqual({ count: 500, loading: false });
});

test("going back to a long list that was loading keeps the songs it had", async () => {
  const { model, library } = setup();
  const page = (offset: number): Page => ({ items: Array.from({ length: 100 }, (_, index) => song(String(offset + index))), more: offset < 1900 });
  library.songs = async (_id, offset = 0) => page(offset);
  await model.open("songs");
  await model.load(true, 800);
  library.songs = async (_id, offset = 0) => offset >= 800 ? new Promise(() => {}) : page(offset);
  void model.load(true);
  await model.openCollection({ ...song("a"), type: "library-albums" });
  model.back(); await Bun.sleep(0);
  expect({ count: model.items.length, more: model.more }).toEqual({ count: 800, more: true });
});

test("going back to a filtered list loads the rest of it again", async () => {
  const { model, library } = setup();
  const page = (offset: number): Page => ({ items: Array.from({ length: 100 }, (_, index) => song(String(offset + index))), more: offset < 900 });
  let stall = false;
  library.songs = async (_id, offset = 0) => { if (stall && offset >= 600) await new Promise(() => {}); return page(offset); };
  await model.open("songs");
  stall = true;
  void model.setFilter({ text: "999" }); await Bun.sleep(0);
  await model.openCollection({ ...song("a"), type: "library-albums" });
  stall = false;
  model.back();
  await Bun.sleep(20);
  expect({ count: model.items.length, more: model.more, shown: model.shown.map(item => item.id) }).toEqual({ count: 1000, more: false, shown: ["999"] });
});

test("a favourite changed while a list's marks are asked again keeps its heart", async () => {
  const { model, library } = setup();
  library.songs = async () => ({ items: [song("1"), song("2")], more: false });
  library.ratings = async () => new Set<string>();
  await model.open("songs"); await Bun.sleep(0);
  await model.open("albums");

  // Apple read its ratings before the favourite was saved.
  let answer!: (loved: Set<string>) => void;
  library.ratings = () => new Promise(resolve => { answer = resolve; });
  await model.open("songs");
  const playing = { name: "1", artistName: "Artist", inFavorites: false, playParams: { id: "1", catalogId: "1" } };
  Object.assign(model, { connected: true });
  model.playback = { ...model.playback, nowPlaying: playing };
  Object.assign(model.player as object, { snapshot: async () => model.playback, command: async () => {}, rating: async () => 1 });
  await model.toggleFavourite();
  expect(model.items[0]!.loved).toBe(true);
  answer(new Set());
  await Bun.sleep(0);
  expect(model.items.map(item => item.loved)).toEqual([true, false]);
});

test("a song favourited or removed here changes Favourite Songs at once, before Apple's list follows", async () => {
  const { model, library } = setup(), page = (names: string[]) => async (_id?: string, offset = 0): Promise<Page> => ({ items: names.slice(offset, offset + 100).map(song), more: names.length > offset + 100 });
  library.playlists = async () => [{ ...song("p"), type: "library-playlists", favourite: true }];
  library.rate = async () => {};
  await model.start();
  const old = Array.from({ length: 250 }, (_, index) => `s${index}`);
  library.songs = page(old);
  await model.open("favourites"); await model.open("albums");

  await model.rate(song("new"), 1); await model.rate(song("s1"), 0);
  const wanted = ["new", ...old.filter(id => id !== "s1")];
  const opening = model.open("favourites");
  // Right away, and the same after Apple's old answer: no song is missing or listed twice.
  expect(ids(model)).toEqual(wanted); await opening; expect(ids(model)).toEqual(wanted);
  expect(model.items[0]!.loved).toBe(true);
  // Apple follows. Its own entry takes the place, and nothing moves.
  await model.open("albums"); library.songs = page(wanted);
  const again = model.open("favourites"); expect(ids(model)).toEqual(wanted); await again; expect(ids(model)).toEqual(wanted);
  // From then on Apple's list counts, such as when the song is removed on a phone.
  await model.open("albums"); library.songs = page(wanted.slice(1));
  await model.open("favourites"); expect(ids(model)).toEqual(wanted.slice(1));

  // A removed song stays in the open list, so a wrong click can be undone. Undone, it stays for good.
  await model.rate(song("s5"), 0); expect(ids(model)).toContain("s5");
  await model.rate(song("s5"), 1); await model.open("albums"); await model.open("favourites");
  expect(ids(model).filter(id => id === "s5")).toHaveLength(1); expect(ids(model).indexOf("s5")).toBe(4);
  // A change that Apple refuses leaves the list as it was.
  library.rate = async () => { throw new Error("refused"); };
  await model.rate(song("no"), 1); await model.rate(song("s6"), 0); await model.open("albums"); await model.open("favourites");
  expect(ids(model)).toEqual(wanted.slice(1));
});

test("a new favourite that Apple lists further down shows once, and no song is skipped below it", async () => {
  const { model, library } = setup(), old = Array.from({ length: 900 }, (_, index) => `s${index}`);
  let names = old;
  library.songs = async (_id, offset = 0) => ({ items: names.slice(offset, offset + 100).map(song), more: names.length > offset + 100 });
  library.playlists = async () => [{ ...song("p"), type: "library-playlists", favourite: true }];
  library.rate = async () => {};
  await model.start();
  await model.rate({ ...song("i.new"), catalogId: "new" }, 1);
  await model.open("favourites"); expect(ids(model)[0]).toBe("i.new");
  // Loading the rest continues at the right song, however long ago the change was.
  const now = Date.now; Date.now = () => now() + 10 * 60 * 1000;
  try { await model.load(true, Infinity); } finally { Date.now = now; }
  expect(ids(model)).toEqual(["i.new", ...old]);
  names = [...old.slice(0, 250), "new", ...old.slice(250)];
  await model.open("albums"); await model.open("favourites"); await model.load(true, Infinity);
  expect(ids(model)).toEqual(names);
});

test("typing in the filter while a search or an artist page loads does not stop Peel", async () => {
  const { model, library } = setup();
  library.songs = async (_id, offset = 0) => ({ items: [song(`s${offset}`)], more: false });
  await model.start(); await model.open("songs");
  let answer!: () => void; const slow = new Promise<void>(resolve => { answer = resolve; });
  library.search = async () => { await slow; return [song("found")]; };
  library.artistId = async () => { await slow; return undefined; };
  for (const opening of [() => model.search("found"), () => model.openArtist({ ...song("a"), type: "artists" })]) {
    const page = opening(); expect(model.loading).toBe(true);
    // The endless wait never let a timer run, so a timer that runs shows that Peel goes on.
    const ticked = Bun.sleep(5).then(() => "goes on");
    await model.setFilter({ text: "f" }); expect(await ticked).toBe("goes on");
    answer(); await page; expect(model.loading).toBe(false);
  }
});

test("a later choice wins over a list or a station whose songs are still loading", async () => {
  const { model, library, player } = setup(), started: string[] = [];
  let answer: (() => void)[] = []; const slow = () => new Promise<void>(resolve => { answer.push(resolve); });
  library.songs = async () => { await slow(); return { items: [song("a"), song("b")], more: false }; };
  library.stationOf = async () => { await slow(); return { ...song("ra.1"), type: "stations", name: "Station" }; };
  library.stationSongs = async () => { await slow(); return [song("s")]; };
  player.snapshot = async () => structuredClone(stopped);
  player.playCollectionTrack = async (collection, items, index) => { started.push(`${collection.id}:${items[index]!.id}`); };
  player.playItem = async item => { started.push(item.id); };
  const list: Media = { ...song("p.1"), type: "library-playlists", name: "Slow list" };
  const arrive = async () => { for (let round = 0; round < 3; round++) { for (const done of answer.splice(0)) done(); await Bun.sleep(5); } };
  for (const choice of [() => model.playCollection(list), () => model.playCollection(list, true), () => model.playStationOf(song("x"))]) {
    started.length = 0; const early = choice(); await Bun.sleep(1);
    await model.activate(song("later")); await arrive(); await early;
    expect(started).toEqual(["later"]);
  }
  // The player names the list while it loads, and a second press does not start it twice.
  started.length = 0; const first = model.playCollection(list), second = model.playCollection(list);
  expect(model.playback.nowPlaying?.name).toBe("Slow list");
  await arrive(); await Promise.all([first, second]); expect(started).toEqual(["p.1:a"]);
});

test("a deleted playlist's page closes, and nothing leads back to it", async () => {
  const { model, library } = setup(), playlist: Media = { ...song("p.old"), type: "library-playlists" };
  library.playlists = async () => [playlist]; library.songs = async () => ({ items: [song("a")], more: false }); library.removeFromLibrary = async () => {};
  await model.start();
  for (const way of [() => model.open("playlist:p.old"), () => model.openCollection(playlist)]) {
    model.playlists = [playlist]; await model.open("albums"); await way(); expect(ids(model)).toEqual(["a"]);
    await model.removeFromLibrary(playlist);
    const seen = [model.view]; while (model.previousPage()) seen.push(model.view); while (model.nextPage()) seen.push(model.view);
    expect(seen.filter(view => view.includes("p.old"))).toEqual([]);
  }
});

test("a search or an artist page left before it arrived is read again on the way back", async () => {
  const { model, library } = setup(); let hold = true;
  library.search = async () => { if (hold) await new Promise(() => {}); return [song("found")]; };
  library.artist = async () => { if (hold) await new Promise(() => {}); return { artist: { ...song("artist"), type: "artists" }, top: [song("top")], shelves: [] }; };
  void model.search("word"); void model.openArtist({ ...song("artist"), type: "artists" }); await Bun.sleep(1);
  void model.openCollection({ ...song("a"), type: "library-albums" }); await Bun.sleep(1); hold = false;
  model.back(); await Bun.sleep(5); expect([ids(model), model.loading]).toEqual([["top"], false]);
  model.back(); await Bun.sleep(5); expect([model.view, ids(model), model.loading]).toEqual(["search", ["found"], false]);
});

test("Peel opens with the page the listener chose, and Home stays one step back", async () => {
  for (const page of ["songs", "favourites", "home"]) {
    const { model, library } = setup();
    library.playlists = async () => [{ ...song("p.fav"), type: "library-playlists", favourite: true }];
    library.songs = async () => ({ items: [song("a")], more: false });
    await model.start(page); expect([page, model.view, ids(model)]).toEqual([page, page, page === "home" ? [] : ["a"]]);
    if (page !== "home") { model.previousPage(); expect(model.view).toBe("home"); }
  }
});

test("songs added to a playlist show in it, whether the sidebar or a page opened it", async () => {
  const { model, library } = setup(), playlist: Media = { ...song("p.to"), type: "library-playlists" }, inside = [song("a")];
  library.songs = async () => ({ items: [...inside], more: false });
  library.addToPlaylist = async (_id, songs) => { inside.push(...songs); };
  await model.start(); await model.openCollection(playlist); expect(model.items.map(item => item.id)).toEqual(["a"]);
  await model.addToPlaylist(playlist, song("b")); await Bun.sleep(5); expect(model.items.map(item => item.id)).toEqual(["a", "b"]);
  // Another page is open: the kept list must not come back without the song.
  await model.open("albums"); await model.addToPlaylist(playlist, song("c")); await model.openCollection(playlist); await Bun.sleep(5);
  expect(model.items.map(item => item.id)).toEqual(["a", "b", "c"]);
});

test("a long playlist goes into another one, a new one and a random order whole", async () => {
  const { model, library, player } = setup(), all = Array.from({ length: 1230 }, (_, index) => song(`i.${index}`)), sent: Media[][] = [];
  library.songs = async (_id, offset = 0) => ({ items: all.slice(offset, offset + 100), more: all.length > offset + 100 });
  library.addToPlaylist = async (_id, songs) => { sent.push(songs); };
  library.createPlaylist = async (name, songs) => { sent.push(songs); return { ...song("p.new"), type: "library-playlists", name }; };
  let played: Media[] = []; player.snapshot = async () => structuredClone(stopped); player.playCollectionTrack = async (_collection, items) => { played = items; };
  const big: Media = { ...song("p.big"), type: "library-playlists" };
  await model.start();
  await model.addToPlaylist({ ...song("p.to"), type: "library-playlists" }, big);
  expect(sent.flat().map(item => item.id)).toEqual(all.map(item => item.id));
  // When the rest fails, the new playlist is there with its first songs.
  sent.length = 0; library.addToPlaylist = async () => { throw new Error("offline"); };
  await model.createPlaylist("Copy", big);
  expect(sent[0]).toHaveLength(100); expect(model.playlists.map(item => item.name)).toContain("Copy"); expect(model.status).toBe("Created Copy, but not all of its 1230 songs are in it. offline");
  await model.playCollection(big, true); expect(new Set(played.map(item => item.id)).size).toBe(1230);
  await model.playCollection(big); expect(played.map(item => item.id)).toEqual(all.map(item => item.id));
  let queued: Media[] = []; player.enqueue = async items => { queued = items; };
  await model.enqueue(big, false); expect(queued).toHaveLength(1230);
});
