import { EventEmitter } from "node:events";
import type { Preferences } from "./config";
// What the settings page says about updates. index.ts fills it from src/update.ts.
// ready names an installed version that a restart starts, older says it is older, and newEngine
// says its engine differs, which stops the music if this computer plays it. newHires says the
// new version restarts the hi-res host, which stops the music the same way.
export interface UpdateState { version?: string; channel?: string; installed: boolean; message: string; ready?: string; older?: boolean; newEngine?: boolean; newHires?: boolean; checking?: boolean }
import { defaults } from "./config";
import { filterItems, suggestFilters, type Suggestion } from "./filter";
import type { DeviceView, Pairing } from "./devices";
import type { MemoryUse } from "./memory";
import { playlistPart, stopped, type ArtistShelf, type CreditGroup, type Home, type Library, type Media, type Page, type Playback, type Player } from "./types";

export interface Navigation { id: string; name: string; media?: Media; hidden?: boolean }
// A shelf of Home. Hidden ones are listed too, so they can be shown again.
export interface HomeShelf extends ArtistShelf { hidden: boolean }
export interface HomeStore { read(): Promise<Home | undefined>; write(home: Home): Promise<void> }
// Sections: songs above shelves of covers, on artist pages and in search results.
type Display = "home" | "grid" | "list" | "sections";
export type Sort = "playlist" | "title" | "artist" | "album" | "year" | "added" | "length" | "shuffled";
export const sorts: Record<Sort, string> = { playlist: "Original order", title: "Title", artist: "Artist", album: "Album", year: "Year", added: "Date added", length: "Length", shuffled: "Shuffled" };
// What a list shows: matching words and years, an order and its direction, and optionally favourites only.
export interface Filter { text: string; sort: Sort; descending: boolean; loved: boolean }
const unfiltered: Filter = { text: "", sort: "playlist", descending: false, loved: false };

interface Snapshot { view: string; title: string; items: Media[]; more: boolean; loading: boolean; detail?: Media; shelves: ArtistShelf[]; loader?: (offset: number) => Promise<Page>; collection?: { id: string; type: string }; filter: Filter; read?: () => Promise<void> }
// A page left for another one. history is set when it was left from the sidebar or a search, and
// missing when the listener went back from it to the page it was opened from.
interface Left { page: Snapshot; history?: Snapshot[] }

// New releases need one request per hundred library artists, so reuse them for a while.
const releasesFresh = 6 * 60 * 60 * 1000;
// Apple changes its home page during the day.
const suggestedFresh = 10 * 60 * 1000;
// A station gets its next songs when fewer than this many are left.
const stationAhead = 10;
const navigationRetry = 10000;
// Peel asks Apple again whether the playing song is a favourite once its last answer is this old,
// so a change made in another app or Peel window shows while the song plays.
const favouriteRecheck = 60 * 1000;
// Apple updates Favourite Songs a few minutes after a favourite is removed. For this long after the
// player reports another mark than before, each lookup reads Favourite Songs again.
const favouriteSettle = 5 * 60 * 1000;
// Apple returns a hundred items per request. Lists load backgroundLimit items without scrolling.
const pageSize = 100;
export const backgroundLimit = 500;
// Apple's Favourite Songs can take a while to follow a change made here. Until it does, or for this
// long, Peel puts the change into the list itself.
const favouriteFollows = 5 * 60 * 1000;
const keptLists = 40;
const prefetchedLists = 12;
const memoryStore: HomeStore = { read: async () => undefined, write: async () => {} };
// Toggles that repeat after this many presses, so presses still waiting can be counted.
const cycles: Record<string, number> = { "/playback/toggle": 2, "/playback/shuffle/toggle": 2, "/playback/repeat/toggle": 3 };

// Puts a list in a random order, in place.
function mix<T>(list: T[]) {
  for (let index = list.length - 1; index > 0; index--) { const other = Math.floor(Math.random() * (index + 1)); [list[index], list[other]] = [list[other]!, list[index]!]; }
  return list;
}

// Favourite Songs and the playlists, which the sidebar lists under their own heading.
export const playlistEntry = (id: string) => id === "favourites" || id.startsWith("playlist:");

export class Model extends EventEmitter {
  playback: Playback = structuredClone(stopped);
  // The player answered with its playback state. Browsing does not need it.
  connected = false;
  starting = false;
  // The song the listener just chose. The player strip and the song list show it at once, while
  // the player still starts it, until the player reports it with its first second or the choice
  // fails. Meanwhile Peel reads the player's state five times a second instead of once.
  private chosen?: { song: Media; until: number; sent: boolean; poll: ReturnType<typeof setInterval> };
  get choosing() { return !!this.chosen; }
  // Counts changes to songs' favourite marks, which change the songs in place.
  lovedRevision = 0;
  // The latest message for the listener. statusCount grows with each one, so an interface can show
  // the same message twice in a row.
  private message = "Loading your library...";
  statusCount = 0;
  get status() { return this.message; }
  set status(text: string) { this.message = text; this.statusCount++; }
  // "Test build #118 be400a9" while this Peel is a test build (peel --try).
  testBuild?: string;
  playlists: Media[] = [];
  items: Media[] = [];
  title = "Home";
  view = "home";
  home: Home = { recent: [], releases: [] };
  homeLoading = { recent: false, releases: false, suggested: false, added: false };
  detail?: Media;
  // An artist page's albums. Its top songs are the items.
  shelves: ArtistShelf[] = [];
  history: Snapshot[] = [];
  // The pages before and after this one, as in a web browser. history has the ones this page was opened from.
  private past: Left[] = [];
  private future: Left[] = [];
  loading = false;
  more = false;
  private generation = 0;
  private refreshing?: Promise<void>;
  private playbackError?: unknown;
  private engine?: Promise<void>;
  private browsingReady = false;
  private navigating?: Promise<void>;
  private navigationTried = 0;
  private loader?: (offset: number) => Promise<Page>;
  private loads?: Promise<void>;
  private collection?: { id: string; type: string };
  private commands: Promise<unknown> = Promise.resolve();
  // Presses of one control that wait behind other commands, by kind. Each kind waits as one
  // command at most, which uses the newest value when it runs, so a burst of key presses never
  // turns into minutes of old commands.
  private waiting = new Map<string, { value: number; promise: Promise<boolean> }>();
  // The target of a seek or volume change still running, so the next press builds on it.
  private running = new Map<string, number>();
  private queueEdits = 0;
  // Counts queue reads and edits. A read shows its answer only if nothing newer started meanwhile.
  private queueRevision = 0;
  private activation?: { key: string; turn: number; started: number; pending: boolean; promise: Promise<void> };
  // The playing song's favourite mark from Apple or from this Peel. A mark set here (local) wins
  // until the player reports the same, then the player's report wins again.
  private loved?: { key: string; value: boolean; local?: boolean };
  // Albums' favourite marks by album id, once Apple has answered.
  private albumsLoved = new Map<string, boolean>();
  // Artists marked in this Peel, by id. Apple can answer with the old mark shortly after a change.
  private artistMarks = new Map<string, { value: boolean; at: number }>();
  private artistEdits = 0;
  private homeRead = false;
  private prefetched = false;
  // Counts favourite changes, so a slower ratings answer does not undo one.
  private favouriteEdits = 0;
  releases: Promise<void> = Promise.resolve();

  // Starts the player when it is not running. Tests need nothing started.
  wake: () => Promise<void> = async () => {};

  constructor(readonly library: Library, readonly player: Player, public preferences: Preferences = structuredClone(defaults), private save: (value: Preferences) => Promise<void> = async () => {}, private store: HomeStore = memoryStore) { super(); }
  changed() { this.emit("change"); }

  // Views of covers that the interface shows as a table instead: "albums", "artists".
  asList = new Set<string>();
  get display(): Display {
    return this.view === "home" || this.view === "new" ? "home" : (this.view === "albums" || this.view === "artists") && !this.asList.has(this.view) ? "grid" : this.view.startsWith("artist:") || this.view === "search" ? "sections" : "list";
  }

  // Home stays first. The sidebar's editing keys arrange the entries after it.
  navigation(includeHidden = false): Navigation[] {
    return [{ id: "home", name: "Home" }, ...this.entries(includeHidden)];
  }

  entries(includeHidden = false): Navigation[] {
    const entries: Navigation[] = [
      { id: "new", name: "New releases" },
      { id: "favourites", name: "Favourite Songs", media: this.playlists.find(p => p.favourite) },
      ...this.playlists.filter(p => !p.favourite).map(p => ({ id: `playlist:${p.id}`, name: p.name, media: p })),
      { id: "songs", name: "All songs" }, { id: "albums", name: "Albums" }, { id: "artists", name: "Artists" }, { id: "queue", name: "Queue" }, { id: "settings", name: "Settings" },
    ];
    const rank = (id: string) => { const index = this.preferences.order.indexOf(id); return index >= 0 ? index : id === "new" ? -1 : 1e6; };
    entries.sort((a, b) => rank(a.id) - rank(b.id));
    return entries.map(item => ({ ...item, hidden: this.preferences.hidden.includes(item.id) })).filter(item => includeHidden || !item.hidden);
  }

  // Home and the sidebar come from Apple Music, so they load while the player is still starting.
  // view is the page to open with. Favourite Songs is known once the sidebar has loaded.
  async start(view = "home") {
    const sidebar = this.loadNavigation();
    const first = view === "home" ? undefined : Promise.resolve(view === "favourites" ? sidebar : undefined).then(() => { if (this.view === "home" && !this.past.length) return this.open(view); });
    await Promise.all([sidebar, this.loadHome(), this.refresh(), first]);
  }

  private loadNavigation() {
    this.navigationTried = Date.now();
    return this.navigating ??= (async () => {
      try {
        this.playlists = await this.library.playlists();
        this.browsingReady = true;
        this.changed();
        if (!this.prefetched) { this.prefetched = true; void this.prefetch(); }
      } catch (error) { this.fail(error); }
      finally { this.navigating = undefined; }
    })();
  }

  fail(error: unknown) { this.status = error instanceof Error ? error.message : String(error); this.changed(); }

  // The engine's last reason for stopping that the status line showed.
  private shownError?: string;

  // How much memory Peel uses on this computer, for the settings page. index.ts reads it on Linux.
  memory?: MemoryUse;
  readMemory?: () => Promise<MemoryUse | undefined>;
  private memoryRead = 0;
  private async updateMemory() {
    if (!this.readMemory || Date.now() - this.memoryRead < 5000) return;
    this.memoryRead = Date.now();
    this.memory = await this.readMemory().catch(() => undefined);
    this.changed();
  }

  // Concurrent callers share one playback request and its result.
  refresh() {
    // The settings page shows memory, read again every five seconds while it is open.
    if (this.view === "settings") void this.updateMemory();
    if (this.switchingOutput) return Promise.resolve();
    if (!this.browsingReady && Date.now() - this.navigationTried > navigationRetry) void this.loadNavigation();
    return this.refreshing ??= (async () => {
      try {
        const playing = this.playback.nowPlaying?.playParams?.id, revision = this.playback.queueRevision;
        this.playback = this.withChosen(await this.player.snapshot());
        this.playbackError = undefined;
        this.followFavourite();
        // A queued song leaves the queue when it starts playing.
        if (this.view === "queue" && !this.loading && (playing !== this.playback.nowPlaying?.playParams?.id || revision !== this.playback.queueRevision)) void this.requeue();
        void this.lookUpFavourite();
        const recovering = !this.connected;
        this.connected = true;
        // A started or restarted engine plays at its default quality until told otherwise.
        if (recovering) void this.player.setQuality?.(this.preferences.quality).catch(() => {});
        if (recovering && !this.starting) this.status = "Ready to play";
        // The engine says why playback stopped when it could not continue by itself.
        if (this.playback.error && this.playback.error !== this.shownError) this.status = this.playback.error;
        this.shownError = this.playback.error;
        this.changed();
        void this.feedStation();
      } catch (error) {
        // A player that is not running yet is normal. Losing a working connection is reported.
        if (this.connected) this.fail(error);
        this.connected = false; this.playbackError = error; this.changed();
      } finally { this.refreshing = undefined; }
    })();
  }

  // Playback commands wait here. Concurrent commands share one player startup, and a failure allows a retry.
  ensurePlayback(): Promise<void> {
    if (this.connected) return Promise.resolve();
    return this.engine ??= (async () => {
      this.starting = true; this.changed();
      try {
        await this.wake();
        // A poll that began before the player answered can still be in flight.
        await this.refresh();
        if (!this.connected) await this.refresh();
        if (!this.connected) throw this.playbackError ?? new Error("The player is not responding.");
        this.status = "Ready to play";
      } finally { this.starting = false; this.engine = undefined; this.changed(); }
    })();
  }

  async open(id: string) {
    if (this.view !== id) this.leave();
    this.filter = unfiltered;
    this.collection = undefined;
    this.detail = undefined;
    this.shelves = [];
    this.history = [];
    this.view = id;
    const navigation = this.navigation(true).find(item => item.id === id);
    this.title = navigation?.name ?? id;
    if (id === "home" || id === "new") {
      this.generation++; this.loader = undefined; this.items = []; this.more = false; this.loading = false;
      this.changed(); await this.loadHome(); return;
    }
    if (id === "settings") {
      this.generation++; this.loader = undefined; this.items = []; this.more = false; this.loading = false;
      this.changed(); void this.updateMemory(); return;
    }
    if (id === "favourites" || id.startsWith("playlist:")) {
      if (!navigation?.media) {
        this.generation++; this.items = []; this.more = false; this.loading = false;
        this.status = "No Favourite Songs playlist returned by Apple Music."; this.changed(); return;
      }
      this.collection = { id: navigation.media.id, type: navigation.media.type };
    }
    this.loader = this.loaderFor(id, navigation);
    await this.load(false);
  }

  private loaderFor(id: string, navigation?: Navigation): (offset: number) => Promise<Page> {
    if (navigation?.media) return offset => this.library.songs(navigation.media!.id, offset);
    if (id === "albums") return offset => this.library.albums(offset);
    if (id === "artists") return offset => this.library.artists(offset);
    // The queue lives in the player. Before it runs there is nothing queued.
    if (id === "queue") return offset => this.connected ? this.player.queue(offset) : Promise.resolve({ items: [], more: false });
    return offset => this.library.songs(undefined, offset);
  }

  // Reads the first page of the sidebar's lists once the sidebar has loaded, so even the first
  // visit to one shows songs at once. The library's own lists come first, then playlists in
  // sidebar order. Two requests run at a time, so Apple is not flooded.
  private async prefetch() {
    const visible = this.entries().map(item => item.id).filter(id => !["new", "queue", "settings"].includes(id));
    const ids = [...visible.filter(id => !id.startsWith("playlist:")), ...visible.filter(id => id.startsWith("playlist:"))].slice(0, prefetchedLists);
    const next = async (): Promise<void> => {
      const id = ids.shift();
      if (!id) return;
      const navigation = this.navigation().find(item => item.id === id);
      if (!this.lists.has(id) && (id !== "favourites" && !id.startsWith("playlist:") || navigation?.media)) {
        try {
          const page = await this.loaderFor(id, navigation)(0);
          // A visit that started meanwhile has newer songs.
          if (!this.lists.has(id) && page.items.length) this.keep(id, page.items, page.more);
        } catch {}
      }
      return next();
    };
    await Promise.all([next(), next()]);
  }

  async loadHome(force = false) {
    if (!this.homeRead) {
      this.homeRead = true;
      const cached = await this.store.read().catch(() => undefined);
      if (cached && !this.home.updated) { this.home = cached; this.changed(); }
    }
    // The release scan takes seconds. Playback polling must not wait for it.
    if (!this.homeLoading.releases && (force || !this.home.updated || Date.now() - this.home.updated > releasesFresh)) {
      this.releases = this.homeShelf("releases", () => this.library.releases());
    }
    const { library } = this;
    if (library.suggested && !this.homeLoading.suggested && (force || !this.home.suggested || Date.now() - (this.home.suggestedAt ?? 0) > suggestedFresh)) void this.homeShelf("suggested", () => library.suggested!());
    if (library.recentlyAdded && !this.homeLoading.added && !this.preferences.homeHidden.includes("added")) void this.homeShelf("added", () => library.recentlyAdded!());
    if (!this.homeLoading.recent) await this.homeShelf("recent", () => this.library.recent());
  }

  // Every shelf Home can show, in the listener's order. A shelf that is new since then follows the
  // one that Apple puts before it.
  get homeShelves(): HomeShelf[] {
    const recent = { id: "recent", title: "Recently played", items: this.home.recent }, suggested = this.home.suggested ?? [];
    const usual: ArtistShelf[] = [
      ...suggested.some(shelf => shelf.id === "recent") ? [] : [recent], ...suggested.map(shelf => shelf.id === "recent" ? recent : shelf),
      { id: "releases", title: "From your favourite artists", items: this.home.releases },
      ...this.library.recentlyAdded ? [{ id: "added", title: "Recently added to your library", items: this.home.added ?? [] }] : [],
    ];
    const { homeOrder, homeHidden } = this.preferences;
    const ordered = homeOrder.flatMap(id => usual.find(shelf => shelf.id === id) ?? []);
    usual.forEach((shelf, index) => { if (!homeOrder.includes(shelf.id)) ordered.splice(index ? ordered.indexOf(usual[index - 1]!) + 1 : 0, 0, shelf); });
    return ordered.map(shelf => ({ ...shelf, hidden: homeHidden.includes(shelf.id) }));
  }
  async hideShelf(id: string) {
    await this.persist(current => ({ ...current, homeHidden: current.homeHidden.includes(id) ? current.homeHidden.filter(entry => entry !== id) : [...current.homeHidden, id] }));
    if (this.view === "home") void this.loadHome();
  }
  // Moves a shelf by one place. past says whether hidden shelves count as places.
  async moveShelf(id: string, direction: number, past = false) {
    await this.persist(current => {
      const shelves = this.homeShelves, ids = shelves.map(shelf => shelf.id), index = ids.indexOf(id);
      let target = index + direction;
      while (past && shelves[target]?.hidden) target += direction;
      if (index < 0 || target < 0 || target >= ids.length) return current;
      ids.splice(target, 0, ...ids.splice(index, 1));
      // Apple leaves some shelves out for a while. They keep their place for when they are back.
      return { ...current, homeOrder: [...ids, ...current.homeOrder.filter(entry => !ids.includes(entry))] };
    });
  }

  private async homeShelf<Shelf extends "recent" | "releases" | "suggested" | "added">(shelf: Shelf, load: () => Promise<Home[Shelf]>) {
    this.homeLoading[shelf] = true; this.changed();
    const edits = this.artistEdits;
    try {
      const items = await load();
      this.home = { ...this.home, [shelf]: items, ...(shelf === "releases" ? { updated: edits === this.artistEdits ? Date.now() : undefined } : shelf === "suggested" ? { suggestedAt: Date.now() } : {}) };
      await this.store.write(this.home).catch(() => {});
    } catch (error) { this.fail(error); }
    finally { this.homeLoading[shelf] = false; this.changed(); }
  }

  // Albums and playlists open as their own view. Back returns to the previous one.
  async openCollection(item: Media) {
    const view = `collection:${item.type}:${item.id}`;
    // Opening the same album again reads it again and adds no page to go back to.
    if (this.view !== view) this.remember();
    this.view = view; this.title = item.name; this.detail = item; this.shelves = [];
    this.collection = { id: item.id, type: item.type };
    this.loader = this.songsOf(item);
    if (item.type.includes("albums") && !this.albumsLoved.has(item.id)) void this.library.albumFavourite(item).then(value => { this.albumsLoved.set(item.id, value); this.changed(); }, () => {});
    await this.load(false);
  }

  private songsOf(item: Media): (offset: number) => Promise<Page> {
    return item.type === "library-playlists" ? offset => this.library.songs(item.id, offset)
      : item.type === "playlists" ? offset => this.library.playlist(item.id, offset)
      : offset => this.library.album(item.id, offset);
  }

  private get page(): Snapshot {
    return { view: this.view, title: this.title, items: this.items, more: this.more, loading: this.loading, detail: this.detail, shelves: this.shelves, loader: this.loader, collection: this.collection, filter: this.filter, read: this.read };
  }
  // A search or an artist page that has not arrived yet has nothing to come back to.
  private get arrived() { return !this.loading || !!this.loader; }

  private leave() {
    this.future = [];
    if (this.arrived) this.past.push({ page: this.page, history: this.history });
    if (this.past.length > 20) this.past.shift();
  }

  // Back to the page before this one, also from one part of the sidebar to another.
  previousPage(): boolean {
    if (this.history.length) { this.back(); return true; }
    const before = this.past.pop();
    if (!before) return false;
    if (this.arrived) this.future.push({ page: this.page, history: this.history });
    this.history = before.history!;
    this.show(before.page);
    return true;
  }

  // To the page that was left by going back.
  nextPage(): boolean {
    const after = this.future.pop();
    if (!after) return false;
    if (after.history) { this.past.push({ page: this.page, history: this.history }); this.history = after.history; }
    else this.history.push(this.page);
    this.show(after.page);
    return true;
  }

  // Every page that can be returned to.
  private get pages(): Snapshot[] { return [...this.history, ...[...this.past, ...this.future].flatMap(left => [left.page, ...left.history ?? []])]; }

  private remember() {
    this.future = [];
    this.history.push(this.page);
    // Each entry keeps its whole list, so only the last 20 pages can be returned to.
    if (this.history.length > 20) this.history.shift();
    this.filter = unfiltered;
  }

  // The artist of a song, album, or artist. Back returns to the page it was opened from.
  async openArtist(item: Media) {
    const artist = item.type.includes("artists");
    const name = artist ? item.name : item.artist;
    if (!name || item.type.includes("playlists")) { this.status = "Playlists have no artist page."; this.changed(); return; }
    if (this.view.startsWith("artist:") && (this.detail?.id === item.id || this.detail?.name === name)) return;
    this.remember();
    this.view = `artist:${artist ? item.id : name}`; this.title = name;
    this.detail = artist ? item : { id: "", type: "artists", name, artist: "", album: "", duration: 0 };
    this.collection = undefined; this.loader = undefined;
    this.items = []; this.shelves = []; this.more = false;
    await (this.read = () => this.readArtist(item, name))();
  }
  private async readArtist(item: Media, name: string) {
    const generation = ++this.generation;
    this.loading = true; this.changed();
    try {
      const id = await this.library.artistId(item);
      if (generation !== this.generation) return;
      if (!id) { this.status = `Apple Music has no artist page for ${name}.`; return; }
      // A collaboration can lead back to the artist page it was opened from.
      if (this.history.at(-1)?.view === `artist:${id}`) { this.back(); return; }
      const page = await this.library.artist(id);
      if (generation !== this.generation) return;
      this.view = `artist:${id}`; this.title = page.artist.name; this.detail = page.artist;
      this.keepArtistMarks([page.artist]);
      this.items = page.top; this.shelves = page.shelves;
      void this.markLoved(page.top);
      this.status = page.artist.name;
    } catch (error) { if (generation === this.generation) this.fail(error); }
    finally { if (generation === this.generation) { this.loading = false; this.changed(); } }
  }

  // The playing song as an item, so its artist can be opened.
  get playing(): Media | undefined {
    const song = this.playback.nowPlaying;
    if (!song?.artistName) return undefined;
    return { id: song.playParams?.catalogId ?? song.playParams?.id ?? "", type: "songs", name: song.name ?? "", artist: song.artistName, album: song.albumName ?? "", duration: 0, ...this.favourite === undefined ? {} : { loved: this.favourite } };
  }

  back(): Media | undefined {
    const page = this.page, arrived = this.arrived, previous = this.history.pop();
    if (!previous) return undefined;
    if (arrived) this.future.push({ page });
    this.show(previous);
    return page.detail;
  }

  private show(previous: Snapshot) {
    this.generation++; this.loading = false;
    ({ view: this.view, title: this.title, items: this.items, more: this.more, detail: this.detail, shelves: this.shelves, loader: this.loader, collection: this.collection, filter: this.filter } = previous);
    this.items = this.withFavourites(this.items);
    this.changed();
    // Opening the page stopped this list's loading. A list that was empty or was being refreshed
    // from the cache loads again, with its kept songs on screen meanwhile. A list already longer
    // than the cache keeps, or one with nothing kept, continues where it was.
    const key = this.listKey();
    if (previous.loading && this.loader && (!this.items.length || key && this.lists.has(key) && this.items.length <= backgroundLimit)) void this.load(false);
    else if (this.more && this.items.length < backgroundLimit) void this.load(true, backgroundLimit);
    // A search or an artist page that was left before it arrived is asked for again.
    else if (previous.loading && !previous.loader && previous.read) void previous.read();
    // A filter needs the whole list, so its loading starts again too.
    void this.setFilter({});
    // These have changed since, or may have.
    if (this.view === "queue") void this.requeue();
    else if (this.view === "home" || this.view === "new") void this.loadHome();
  }

  // Live results for a search that is still being typed: the listener's own playlists at once, and
  // Apple's suggestions shortly after the last letter. An answer for an older text is dropped.
  suggestions: { term: string; terms: string[]; items: Media[]; loading: boolean } = { term: "", terms: [], items: [], loading: false };
  private suggestTimer?: ReturnType<typeof setTimeout>;
  suggest(term: string, delay = 180) {
    term = term.trim();
    // A space after the word changes nothing, so its lookup goes on.
    if (term === this.suggestions.term) return;
    clearTimeout(this.suggestTimer);
    const playlists = term ? filterItems(this.playlists, `"${term.replaceAll('"', "")}"`).slice(0, 3) : [];
    if (!term || !this.library.suggest) { this.suggestions = { term, terms: [], items: playlists, loading: false }; this.changed(); return; }
    // The last answers stay until the new ones arrive, so the list does not blink.
    const before = this.suggestions.items.filter(item => item.type !== "library-playlists");
    this.suggestions = { term, terms: this.suggestions.terms, items: [...playlists, ...before], loading: true };
    this.changed();
    this.suggestTimer = setTimeout(() => void this.library.suggest!(term).then(found => {
      if (this.suggestions.term !== term) return;
      this.suggestions = { term, terms: found.terms, items: [...playlists, ...found.items], loading: false }; this.changed();
    }, () => { if (this.suggestions.term === term) { this.suggestions = { term, terms: [], items: playlists, loading: false }; this.changed(); } }), delay);
  }

  async search(term: string) {
    clearTimeout(this.suggestTimer);
    if (!term.trim()) return;
    this.leave();
    this.filter = unfiltered;
    this.collection = undefined;
    this.loader = undefined;
    this.detail = undefined;
    this.shelves = [];
    this.history = [];
    this.view = "search"; this.title = `Search: ${term}`; this.items = []; this.more = false;
    await (this.read = () => this.readSearch(term))();
  }
  // How the open search or artist page is read.
  private read?: () => Promise<void>;
  private async readSearch(term: string) {
    const generation = ++this.generation;
    this.loading = true; this.changed();
    try {
      const items = await this.library.search(term);
      if (generation !== this.generation) return;
      // Songs form the list. Albums and artists get shelves of covers.
      const of = (kind: string) => items.filter(item => item.type.includes(kind));
      this.items = items.filter(item => !/albums|artists|playlists/.test(item.type));
      void this.markLoved([...this.items, ...of("artists")]);
      this.shelves = [{ id: "albums", title: "Albums", items: of("albums") }, { id: "artists", title: "Artists", items: of("artists") }, { id: "playlists", title: "Playlists", items: of("playlists") }].filter(shelf => shelf.items.length);
    } catch (error) { if (generation === this.generation) this.fail(error); }
    finally { if (generation === this.generation) { this.loading = false; this.changed(); } }
  }

  // A list opens with its first page, then keeps loading pages in the background up to
  // backgroundLimit items. Past that, scrolling near the end loads one more page each time.
  // A list opened before shows its last songs at once while Apple is asked again. The answer
  // replaces them in one step, and only if something changed.
  load(append: boolean, until = append ? 0 : backgroundLimit) {
    if (!this.loader || append && this.loading) return this.loads ?? Promise.resolve();
    const generation = ++this.generation, loader = this.loader, key = this.listKey();
    const cached = append || !key ? undefined : this.lists.get(key);
    if (!append) { this.items = this.withFavourites(cached?.items ?? []); this.more = cached?.more ?? false; }
    const target = Math.max(until, cached?.items.length ?? 0);
    this.loading = true; this.changed();
    const loads = this.loads = (async () => {
      // A list shown from the cache stays until the new answer has as many songs. From then on
      // the new songs show as they arrive, as in a list opened for the first time.
      const favourites = this.view === "favourites";
      let items = cached || favourites && !append ? [] : this.items, more = cached ? false : this.more, live = !cached;
      try {
        do {
          // The first page of a new list comes alone so the list shows at once. A list already on
          // screen first asks for as many pages as it shows. Later pages arrive four at a time.
          const count = Math.max(1, Math.min(4, Math.ceil((items.length ? target - items.length : cached?.items.length ?? 0) / pageSize)));
          // Favourite Songs can have songs on top that Apple does not list yet.
          const from = items.length - (favourites ? items.filter(item => this.ahead.has(item)).length : 0);
          const results = await Promise.all(Array.from({ length: count }, (_, index) => loader(from + index * pageSize)));
          if (generation !== this.generation) return;
          for (const result of results) {
            const listed = favourites ? this.favouritesListed(result.items) : undefined;
            items = [...listed?.size ? items.filter(item => !listed.has(item)) : items, ...result.items];
            more = result.more;
            if (live) void this.markLoved(result.items);
            // A short page means the offsets after it are off. The next round starts from here.
            if (!result.more || result.items.length < pageSize) break;
          }
          if (favourites) items = this.withFavourites(items);
          if (cached && !live && (!more || items.length >= cached.items.length)) {
            live = true;
            // Songs still in the list show their earlier favourite marks until Apple answers, so
            // hearts do not blink. A song favourited elsewhere meanwhile gets its heart then.
            const loved = new Map(cached.items.map(item => [item.id, item.loved]));
            for (const item of items) item.loved ??= loved.get(item.id);
            void this.markLoved(items, true);
          }
          if (live) { this.items = items; this.more = more; this.keep(); this.changed(); }
        } while (more && items.length < target);
      } catch (error) { if (generation === this.generation) { if (live) this.more = false; this.fail(error); } }
      finally { if (generation === this.generation) { this.loading = false; this.changed(); } }
    })();
    return loads;
  }

  // Changes to favourites that Apple's Favourite Songs may not have yet, by the song's catalog id.
  private favouriteChanges = new Map<string, { song: Media; value: boolean; at: number }>();
  private changeFavourite(song: Media, value: boolean) {
    const key = song.catalogId ?? song.id;
    this.favouriteChanges.delete(key);
    this.favouriteChanges.set(key, { song, value, at: Date.now() });
  }
  private favouriteChange(item: Media) {
    const change = this.favouriteChanges.get(item.catalogId ?? item.id) ?? [...this.favouriteChanges.values()].find(({ song }) => song.id === item.id);
    return change && Date.now() - change.at < favouriteFollows ? change : undefined;
  }
  // The songs Peel put into Favourite Songs before Apple did.
  private ahead = new WeakSet<Media>();
  // Apple lists these songs now, so a song that was put in ahead gives way to Apple's own entry.
  private favouritesListed(items: Media[]) {
    const listed = new Set<Media>();
    for (const item of items) { const change = this.favouriteChange(item); if (change?.value) { listed.add(change.song); this.favouriteChanges.delete(change.song.catalogId ?? change.song.id); } }
    return listed;
  }
  // Favourite Songs with the changes made here: new favourites on top, and without the removed ones.
  private withFavourites(items: Media[]) {
    if (this.view !== "favourites" || !this.favouriteChanges.size) return items;
    const kept = items.filter(item => this.favouriteChange(item)?.value !== false);
    const added = [...this.favouriteChanges.values()].filter(({ song, value }) => value && this.favouriteChange(song) && !kept.some(item => item.id === song.id || !!item.catalogId && item.catalogId === song.catalogId));
    for (const { song } of added) this.ahead.add(song);
    // The pages of a list shortened here overlap, so a song can come twice.
    return [...new Map([...added.reverse().map(({ song }) => song), ...kept].map(item => [item.id, item])).values()];
  }
  // The song's row where a list has one, which knows more than the player does.
  private rowOf(song: Media): Media {
    const same = (item: Media) => /songs/.test(item.type) && (item.id === song.id || !!song.catalogId && item.catalogId === song.catalogId);
    for (const items of [this.items, ...this.pages.map(page => page.items), ...[...this.lists.values()].map(list => list.items)]) { const row = items.find(same); if (row) return row; }
    return song;
  }

  // Lists shown before, by view, so switching back to one shows it at once. The queue follows
  // the player and is always read again.
  private lists = new Map<string, { items: Media[]; more: boolean }>();
  private listKey() { return this.view === "queue" || this.view === "settings" || this.view === "home" || this.view === "new" ? undefined : this.view; }
  // Only the first backgroundLimit songs are kept, so going back to a long list does not read
  // all of it again. Filtering the list loads the rest, as on a first visit.
  private keep(key = this.listKey(), items = this.items, more = this.more) {
    if (!key) return;
    this.lists.delete(key);
    // An emptied list must not show its old songs on the next visit.
    if (!items.length) return;
    this.lists.set(key, items.length > backgroundLimit ? { items: items.slice(0, backgroundLimit), more: true } : { items, more });
    // The oldest lists go first once there are many.
    while (this.lists.size > keptLists) this.lists.delete(this.lists.keys().next().value!);
  }

  filter: Filter = unfiltered;
  private filtered?: { items: Media[]; filter: Filter; loved: number; shown: Media[] };
  private order?: { items: Media[]; index: Map<string, number> };

  // The songs as shown: the loaded songs, filtered and sorted.
  get shown(): Media[] {
    const { text, sort, descending, loved } = this.filter;
    if (!this.filtering) return this.items;
    const cached = this.filtered;
    if (cached && cached.items === this.items && cached.filter === this.filter && cached.loved === this.lovedRevision) return cached.shown;
    let shown = filterItems(loved ? this.items.filter(item => item.loved) : this.items, text);
    const by = (key: (item: Media) => string | number) => (a: Media, b: Media) => {
      const x = key(a), y = key(b);
      return typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { sensitivity: "base", numeric: true });
    };
    if (sort === "title") shown = shown.toSorted(by(item => item.name));
    else if (sort === "artist") shown = shown.toSorted((a, b) => by(item => item.artist)(a, b) || by(item => item.album)(a, b));
    else if (sort === "album") shown = shown.toSorted((a, b) => by(item => item.album)(a, b) || by(item => item.artist)(a, b));
    else if (sort === "length") shown = shown.toSorted(by(item => item.duration));
    else if (sort === "added") shown = shown.toSorted(by(item => item.added ?? ""));
    else if (sort === "year") shown = shown.toSorted((a, b) => by(item => item.releaseDate ?? "")(a, b) || by(item => item.album)(a, b));
    else if (sort === "shuffled") {
      shown = mix([...shown]);
    }
    if (descending && sort !== "shuffled") shown = shown.toReversed();
    this.filtered = { items: this.items, filter: this.filter, loved: this.lovedRevision, shown };
    return shown;
  }

  // Shelves of covers follow the filter too, on Home, on artist pages and in search results.
  matching(items: Media[]) { return filterItems(items, this.filter.text); }

  // Every list can be filtered. The orders depend on what the list holds.
  get filterable() { return this.view !== "settings"; }
  get filtering() { return this.filter.text.trim() !== "" || this.filter.sort !== "playlist" || this.filter.descending || this.filter.loved; }
  get sortable(): Sort[] {
    if (this.view === "home" || this.view === "new" || this.view === "queue" || this.view === "search") return [];
    if (this.view === "artists") return ["playlist", "title", "shuffled"];
    if (this.view === "albums") return ["playlist", "title", "artist", "year", "added", "shuffled"];
    return ["playlist", "title", "artist", "album", "year", "length", "shuffled"];
  }
  // What the end of the filter's text can become, from the songs and albums in this view.
  filterSuggestions(limit?: number): Suggestion[] {
    const shelves = this.view === "home" ? this.homeShelves.filter(shelf => !shelf.hidden).map(shelf => shelf.items) : this.view === "new" ? [this.home.releases] : this.display === "sections" ? this.shelves.map(shelf => shelf.items) : [];
    return suggestFilters([...this.items, ...shelves.flat()], this.filter.text, limit);
  }

  // A song's place in the playlist, which its row shows when the list is filtered.
  position(item: Media) {
    if (this.order?.items !== this.items) this.order = { items: this.items, index: new Map(this.items.map((song, index) => [song.id, index])) };
    return this.order.index.get(item.id) ?? -1;
  }

  // Filtering and sorting cover the whole list, so the rest of it loads first.
  async setFilter(change: Partial<Filter>) {
    this.filter = { ...this.filter, ...change };
    this.changed();
    const view = this.view;
    // A load that is already running finishes first, then the rest of the list loads.
    // A page that is not a list, such as an artist or a search, has nothing more to load. Waiting for
    // the same finished load again would never end and would stop the whole interface.
    for (let last: Promise<void> | undefined; view === this.view && this.loader && (this.loading || this.more) && this.filtering;) {
      const loads = this.loading ? this.loads : this.load(true, Infinity);
      if (!loads || loads === last) return;
      await (last = loads);
    }
  }

  // Whether this view can show only its favourites. Every song in Favourite Songs is one.
  get canShowFavourites() { return this.view === "artists" || this.view !== "favourites" && this.sortable.includes("length"); }

  // Marks which songs and artists are favourites, so their rows show a heart. Every song in Favourite Songs is one.
  // Marks shown from an earlier answer are asked again when recheck is set.
  private async markLoved(items: Media[], recheck = false) {
    this.keepArtistMarks(items);
    const songs = items.filter(item => (/songs/.test(item.type) || item.type === "artists") && (recheck && item.type !== "artists" || item.loved === undefined));
    if (!songs.length) return;
    if (this.view === "favourites") { for (const item of songs) item.loved = true; this.lovedRevision++; this.changed(); return; }
    const edits = this.favouriteEdits;
    try {
      const loved = await this.library.ratings(songs);
      // A favourite changed meanwhile may be missing from Apple's answer, so marks already shown stay.
      for (const item of songs) if (edits === this.favouriteEdits || item.loved === undefined) item.loved = loved.has(item.id);
      this.lovedRevision++; this.changed();
    } catch {}
  }

  async activate(item: Media) {
    if (item.type.includes("artists")) return this.openArtist(item);
    if (item.type.includes("albums") || item.type.includes("playlists")) return this.openCollection(item);
    if (item.type === "stations") return this.playStation(item);
    const collection = this.collection;
    // A filtered or sorted list plays in its displayed order.
    const list = this.shown;
    const index = list.indexOf(item);
    // A double-click on one row starts it once. The row's place is part of the key, so another
    // copy of the same song in the list is a new choice.
    const key = JSON.stringify([this.view, item.type, item.id, item.queueIndex, index]);
    const previous = this.activation;
    if (previous?.key === key && previous.turn === this.choices && (previous.pending || Date.now() - previous.started < 500)) {
      await previous.promise;
      return;
    }
    // A song chosen in the queue belongs to what plays, so a station goes on after it.
    if (item.queueIndex === undefined) this.station = undefined;
    const activation = { key, turn: ++this.choices, started: Date.now(), pending: true, promise: Promise.resolve() };
    this.activation = activation;
    this.choose(item);
    activation.promise = (async () => {
      let played = false;
      try {
        if (item.queueIndex !== undefined) played = await this.act("/queue/jump", { index: item.queueIndex, id: item.id });
        else if (collection && index >= 0) played = await this.execute(() => this.player.playCollectionTrack(collection, list, index), true);
        else played = await this.execute(() => this.player.playItem(item), true);
      } finally {
        activation.pending = false;
        if (this.started(played, item) && this.chosen?.song === item) { this.playback = this.withChosen(this.playback); this.changed(); }
      }
    })();
    await activation.promise;
  }

  // The station that plays: its songs so far, by id, and the song that was playing when Peel last
  // looked whether it needs more. Peel asks Apple for the songs, so both players can play stations.
  // Counts what the listener chose to play. A choice that still waits for its songs gives way to a later one.
  private choices = 0;
  private opening?: { key: string; turn: number };
  private station?: { id: string; songs: Set<string>; seen?: string };
  private feeding = false;
  async playStation(station: Media) {
    // A second click while it starts is the same choice.
    if (this.chosen?.song.id === station.id) return;
    this.station = undefined;
    const turn = ++this.choices, still = () => turn === this.choices;
    // The player shows the station at once, and its first song as soon as Apple has named it.
    this.choose({ ...station, artist: station.artist || "Station" });
    let songs: Media[] = [];
    try { songs = await this.library.stationSongs!(station.id); }
    catch (error) { if (still()) { this.unchoose(); this.fail(error); } return; }
    // Another song was chosen meanwhile.
    if (!still()) return;
    if (!songs.length) { this.unchoose(); this.status = `Apple Music has no songs for ${station.name} right now.`; this.changed(); return; }
    this.choose(songs[0]!);
    const played = await this.execute(() => this.player.playCollectionTrack({ id: station.id, type: station.type }, songs, 0), true);
    if (!this.started(played, songs[0]!) || !still()) return;
    this.station = { id: station.id, songs: new Set(songs.map(song => song.id)) };
    void this.feedStation();
  }
  async playStationOf(item: Media) {
    const turn = ++this.choices;
    this.status = `Making a station from ${item.name}...`; this.changed();
    try {
      const station = await this.library.stationOf!(item);
      if (turn !== this.choices) return;
      if (station) return await this.playStation(station);
      this.status = `Apple Music has no station for ${item.name}.`; this.changed();
    } catch (error) { this.fail(error); }
  }
  // Adds the station's next songs while one of its songs plays and few are left. It looks once for
  // each song. Another song means that the listener, or another Peel, plays something else now.
  private async feedStation() {
    const station = this.station, playing = this.playback.nowPlaying?.playParams?.id;
    if (!station || this.feeding || !playing || station.seen === playing || this.chosen || !station.songs.has(playing)) return;
    this.feeding = true; station.seen = playing;
    try {
      const { position, total } = await this.player.queuePosition();
      if (total - position - 1 >= stationAhead) return;
      const songs = (await this.library.stationSongs!(station.id)).filter(song => !station.songs.has(song.id));
      if (this.station !== station || !songs.length || !station.songs.has(this.playback.nowPlaying?.playParams?.id ?? "")) return;
      // They belong to the station, so they leave with it when the listener chooses something else.
      if (await this.execute(() => this.player.enqueue(songs, false, true))) for (const song of songs) station.songs.add(song.id);
      if (this.view === "queue") await this.requeue();
    } catch { /* The next song asks again. */ }
    finally { this.feeding = false; }
  }

  // Plays an album or playlist from its start, or its songs in a random order.
  async playCollection(item: Media, shuffled = false) {
    // A second click while the songs load is the same choice.
    const key = JSON.stringify([item.type, item.id, shuffled]);
    if (this.opening?.key === key && this.opening.turn === this.choices) return;
    const turn = ++this.choices, opening = this.opening = { key, turn };
    // The player shows the album or playlist at once, and its first song once the songs are there.
    this.choose(item);
    const songs = await this.songsIn(item);
    if (this.opening === opening) this.opening = undefined;
    // Something else was chosen meanwhile.
    if (turn !== this.choices) return;
    if (!songs?.length) return this.unchoose();
    this.station = undefined;
    if (shuffled) mix(songs);
    this.choose(songs[0]!);
    this.started(await this.execute(() => this.player.playCollectionTrack({ id: item.id, type: item.type }, songs, 0), true), songs[0]!);
  }
  // The player took the chosen song or refused it. A song it took counts as started once it plays or
  // holds still, or after 10 seconds.
  private started(played: boolean, song: Media) {
    if (!played) this.unchoose(song);
    else if (this.chosen?.song === song) { this.chosen.sent = true; this.chosen.until = Math.min(this.chosen.until, Date.now() + 10000); }
    return played;
  }

  // All songs of an album or playlist, or the song itself.
  private async songsIn(item: Media): Promise<Media[] | undefined> {
    if (!/albums|playlists/.test(item.type)) return [item];
    // The open page has its songs already.
    if (this.detail?.id === item.id && !this.more && !this.loading) return [...this.items];
    try {
      const load = this.songsOf(item), songs: Media[] = [];
      // The first page says whether there are more, which then arrive four at a time.
      for (let more = true, count = 1; more; count = 4) {
        const from = songs.length;
        for (const page of await Promise.all(Array.from({ length: count }, (_, index) => load(from + index * pageSize)))) {
          songs.push(...page.items); more = page.more && page.items.length > 0;
          // A short page means the offsets after it are off.
          if (!more || page.items.length < pageSize) break;
        }
      }
      if (!songs.length) { this.status = `${item.name} has no songs.`; this.changed(); }
      return songs;
    } catch (error) { this.fail(error); }
  }

  // Changes to the listener's library, each with a message once Apple has taken it.
  private async change(work: () => Promise<string>) {
    try { this.status = await work(); this.changed(); return true; }
    catch (error) { this.fail(error); return false; }
  }

  // Saves for one song, album or artist run one after another, so Apple ends up with the last press.
  // A press that a later one took over is not sent. before is what Apple had before the first press
  // and after what this one asks for. When the last press fails, restore gets what Apple has.
  private saves = new Map<string, { turn: number; saved: unknown; last: Promise<void> }>();
  private saveInOrder<T>(key: string, before: T, after: T, work: (latest: () => boolean) => Promise<boolean>, restore: (saved: T) => void): Promise<void> {
    const entry = this.saves.get(key) ?? { turn: 0, saved: before, last: Promise.resolve() }, turn = ++entry.turn;
    const latest = () => turn === entry.turn;
    this.saves.set(key, entry);
    return entry.last = entry.last.then(async () => {
      if (!latest()) return;
      const done = await work(latest).catch(error => { this.fail(error); return false; });
      if (done) entry.saved = after;
      if (!latest()) return;
      this.saves.delete(key);
      if (!done) restore(entry.saved as T);
    });
  }

  private restoreChange(key: string, before?: { song: Media; value: boolean; at: number }) {
    if (before) this.favouriteChanges.set(key, before); else this.favouriteChanges.delete(key);
  }

  // Marks any song, playing or not. The playing song also tells the player.
  async rate(song: Media, value: 1 | 0 | -1) {
    const key = song.catalogId ?? song.id;
    if (value >= 0 && this.songKey() && (this.songKey() === key || this.playback.nowPlaying?.playParams?.id === song.id) && this.favourite === !value) return this.toggleFavourite();
    const before = this.favouriteChanges.get(key);
    this.changeFavourite({ ...song, loved: value === 1 }, value === 1);
    await this.saveInOrder(`song:${key}`, before, this.favouriteChanges.get(key), latest => this.change(async () => {
      await this.library.rate!(song, value);
      this.favouriteEdits++; this.lovedRevision++;
      if (latest()) for (const items of [this.items, ...[...this.lists.values()].map(entry => entry.items)]) for (const item of items) if (item.id === song.id || !!item.catalogId && item.catalogId === song.catalogId) item.loved = value === 1;
      if (this.songKey() === key) this.favouriteLookup = undefined;
      return value === 1 ? `Added to Favourite Songs: ${song.name}` : value ? `Apple Music will suggest less like ${song.name}` : `Removed from Favourite Songs: ${song.name}`;
    }), saved => this.restoreChange(key, saved));
  }

  addToLibrary(item: Media) {
    return this.change(async () => {
      await this.library.addToLibrary!(item);
      // The library's own lists are read again on the next visit.
      for (const view of ["songs", "albums", "artists"]) this.lists.delete(view);
      return `Added to your library: ${item.name}`;
    });
  }

  // Takes an item out of the library, and out of every list Peel shows.
  removeFromLibrary(item: Media) {
    return this.change(async () => {
      await this.library.removeFromLibrary!(item);
      this.dropItem(item);
      // An album takes its songs along.
      if (item.type.includes("albums")) for (const view of ["songs", "artists"]) this.lists.delete(view);
      if (item.type === "library-playlists") this.playlists = this.playlists.filter(playlist => playlist.id !== item.id);
      // Its page closes, and going back or forward does not lead there.
      const kept = (page: Snapshot) => page.view !== `playlist:${item.id}` && page.view !== `collection:${item.type}:${item.id}`, open = !kept(this.page);
      if (open && !this.back()) void this.open("home");
      const left = (pages: Left[]) => pages.filter(entry => kept(entry.page)).map(entry => ({ ...entry, ...entry.history && { history: entry.history.filter(kept) } }));
      this.history = this.history.filter(kept); this.past = left(this.past); this.future = left(this.future);
      return item.type === "library-playlists" ? `Deleted ${item.name}` : `Removed from your library: ${item.name}`;
    });
  }
  // The playlist the open page shows, when the listener can change it.
  get openPlaylist(): Media | undefined {
    const id = this.collection?.type === "library-playlists" ? this.collection.id : undefined;
    return id ? this.editablePlaylists.find(playlist => playlist.id === id) : undefined;
  }
  removeFromPlaylist(playlist: Media, song: Media) {
    return this.change(async () => {
      await this.library.removeFromPlaylist!(playlist.id, song);
      this.dropItem(song, `playlist:${playlist.id}`);
      return `Removed from ${playlist.name}: ${song.name}`;
    });
  }
  // Without a view, the item goes from all of them.
  private dropItem(item: Media, view?: string) {
    const without = (items: Media[]) => items.filter(entry => entry.id !== item.id);
    if (!view || this.openPlaylist && view === `playlist:${this.openPlaylist.id}`) this.items = without(this.items);
    for (const [key, list] of this.lists) if (!view || key === view || key === view.replace("playlist:", "collection:library-playlists:")) this.lists.set(key, { ...list, items: without(list.items) });
    if (!view) for (const page of this.pages) page.items = without(page.items);
  }

  // The playlists songs can be added to.
  get editablePlaylists() { return this.playlists.filter(playlist => playlist.editable !== false && !playlist.favourite); }

  async addToPlaylist(playlist: Media, item: Media) {
    const songs = await this.songsIn(item);
    if (songs?.length) await this.change(async () => {
      await this.library.addToPlaylist!(playlist.id, songs);
      // The sidebar and the pages open the same playlist under two names.
      const views = [`playlist:${playlist.id}`, `collection:library-playlists:${playlist.id}`];
      for (const view of views) this.lists.delete(view);
      if (views.includes(this.view)) void this.load(false);
      return `Added to ${playlist.name}: ${item.name}`;
    });
  }

  async createPlaylist(name: string, item?: Media) {
    name = name.trim();
    if (!name) return;
    const songs = item ? await this.songsIn(item) : [];
    if (songs) await this.change(async () => {
      // The playlist exists from here on, also when adding the rest of a long list fails.
      const made = await this.library.createPlaylist!(name, songs.slice(0, playlistPart));
      if (made) this.playlists = [...this.playlists, made];
      if (songs.length > playlistPart) {
        const partly = (error: unknown) => { throw new Error(`Created ${name}, but not all of its ${songs.length} songs are in it. ${error instanceof Error ? error.message : ""}`.trim()); };
        if (made) await this.library.addToPlaylist!(made.id, songs.slice(playlistPart)).catch(partly); else partly(undefined);
      }
      return item ? `Created ${name} with ${item.name}` : `Created ${name}`;
    });
  }

  async openAlbumOf(song: Media) {
    const generation = this.generation;
    try {
      const album = await this.library.albumOf?.(song);
      if (generation !== this.generation) return;
      if (album) await this.openCollection(album);
      else { this.status = `Apple Music has no album page for ${song.name}.`; this.changed(); }
    } catch (error) { this.fail(error); }
  }

  async linkTo(item: Media) {
    try {
      const link = await this.library.link?.(item);
      if (!link) { this.status = `${item.name} is only in your library, so it has no link.`; this.changed(); }
      return link;
    } catch (error) { this.fail(error); }
  }

  async creditsOf(song: Media): Promise<CreditGroup[] | undefined> {
    try {
      const credits = await this.library.credits?.(song);
      if (!credits?.length) { this.status = `Apple Music has no credits for ${song.name}.`; this.changed(); return undefined; }
      return credits;
    } catch (error) { this.fail(error); }
  }

  private choose(song: Media) {
    if (this.chosen) clearInterval(this.chosen.poll);
    const poll = setInterval(() => void this.refresh(), 200);
    poll.unref?.();
    this.chosen = { song, until: Date.now() + 30000, sent: false, poll };
    this.playback = this.withChosen(this.playback);
    this.changed();
  }

  private unchoose(song?: Media) {
    if (!this.chosen || song && this.chosen.song !== song) return;
    clearInterval(this.chosen.poll);
    this.chosen = undefined;
    this.changed();
    void this.refresh();
  }

  // The player's state with the chosen song in place of what it still plays. The choice ends once
  // the player reports that song playing past its start, or, after the player took the song, the
  // song holding still. It also ends after 30 seconds.
  private withChosen(playback: Playback): Playback {
    const chosen = this.chosen;
    if (!chosen) return playback;
    const song = chosen.song, now = playback.nowPlaying;
    const same = !!now && (now.playParams?.id === song.id || !!song.catalogId && now.playParams?.catalogId === song.catalogId
      || now.name === song.name && now.artistName === song.artist);
    if (Date.now() > chosen.until || same && (playback.state === "playing" ? playback.time.currentTime > 0 : chosen.sent)) {
      clearInterval(chosen.poll);
      this.chosen = undefined;
      return playback;
    }
    return {
      ...playback, state: "playing", error: undefined, sampleRate: undefined, outputRate: undefined,
      nowPlaying: { name: song.name, artistName: song.artist, albumName: song.album, artwork: { url: song.artwork }, playParams: { id: song.id, catalogId: song.catalogId } },
      time: { currentTime: 0, duration: song.duration },
    };
  }

  // Reads the open queue again without clearing it first. Edits still on their way to the
  // player would be undone on screen, so the last edit reads it.
  private async requeue() {
    if (this.queueEdits) return;
    const generation = this.generation, revision = ++this.queueRevision;
    try {
      const page = await this.player.queue(0);
      // An edit or a newer read that started meanwhile makes this answer stale. Showing it would
      // also give the rows queue places that no longer match the player's queue.
      if (generation !== this.generation || this.view !== "queue" || revision !== this.queueRevision || this.queueEdits) return;
      this.items = page.items; this.more = page.more; this.changed();
    } catch {}
  }

  // Adds a song, album, or playlist directly after the playing song (next), or after the songs
  // already added, before the rest of the playing collection.
  async enqueue(item: Media, next: boolean) {
    if (item.type.includes("artists")) { this.status = "Artists cannot be queued. Open the artist and queue a song or album."; this.changed(); return; }
    if (item.type === "stations") { this.status = "A station cannot be queued. Open it to play it."; this.changed(); return; }
    const songs = await this.songsIn(item);
    if (!songs?.length) return;
    if (!await this.execute(() => this.player.enqueue(songs, next))) return;
    // An open queue reads its songs again.
    if (this.view === "queue") await this.requeue();
    this.status = `${next ? "Plays next" : "Added to the queue"}: ${item.name}`;
    this.changed();
  }

  // Where a queued song is in the open queue now, or -1. A menu stays open while songs play and the
  // queue is read again, and a filtered list shows only some of its songs, so its row says little.
  queuePlace(item: Media) {
    const same = this.items.indexOf(item);
    if (same >= 0) return same;
    const copies = this.items.filter(entry => entry.id === item.id);
    return this.items.indexOf(copies.find(entry => entry.queueIndex === item.queueIndex) ?? copies[0]!);
  }

  private leftQueue() { this.status = "That song is not in the queue any more."; this.changed(); }

  // Moves the song at from in the open queue to to, both places in the list. The list changes at
  // once. The songs keep the player's queue places they had, which are consecutive after the playing song.
  async moveQueued(from: number, to: number) {
    const item = this.items[from], target = this.items[to];
    if (this.view === "queue" && from < 0) return this.leftQueue();
    if (this.view !== "queue" || from === to || item?.queueIndex === undefined || target?.queueIndex === undefined) return;
    const places = this.items.map(entry => entry.queueIndex);
    this.items = this.items.toSpliced(from, 1).toSpliced(to, 0, item).map((entry, index) => ({ ...entry, queueIndex: places[index] }));
    this.changed();
    await this.editQueue(() => this.act("/queue/move", { from: item.queueIndex, to: target.queueIndex, id: item.id, targetId: target.id }));
  }

  async removeQueued(index: number) {
    const item = this.items[index], place = item?.queueIndex;
    if (this.view === "queue" && index < 0) return this.leftQueue();
    if (this.view !== "queue" || place === undefined) return;
    this.items = this.items.toSpliced(index, 1).map(entry => entry.queueIndex! > place ? { ...entry, queueIndex: entry.queueIndex! - 1 } : entry);
    this.status = `Removed from the queue: ${item!.name}`;
    this.changed();
    await this.editQueue(() => this.act(`/queue/items/${place}`, { id: item.id }, "DELETE"));
  }

  private async editQueue(edit: () => Promise<unknown>) {
    this.queueEdits++; this.queueRevision++;
    try { await edit(); } finally { this.queueEdits--; }
    await this.requeue();
  }

  act(path: string, body: unknown = {}, method = "POST") {
    if (path === "/playback/seek") return this.seekTo((typeof body === "function" ? body() : body).position);
    const cycle = cycles[path];
    // Two presses of play/pause cancel out, so only the presses that change anything run.
    if (cycle) return this.combine(path, (count = 0) => count + 1, count => count % cycle ? this.repeat(count % cycle, () => this.player.command(path, {}, method)) : Promise.resolve());
    return this.execute(() => this.player.command(path, typeof body === "function" ? body() : body, method));
  }

  private async repeat(times: number, command: () => Promise<void>) { for (let i = 0; i < times; i++) await command(); }

  // Adds a press to the command of its kind that is still waiting, or queues a new one. With target,
  // a new command builds on the one still running, whose result Peel has not read back yet.
  private combine(kind: string, press: (value?: number) => number, run: (value: number) => Promise<void>, target = false) {
    const waiting = this.waiting.get(kind);
    if (waiting) { waiting.value = press(waiting.value); return waiting.promise; }
    const entry = { value: press(target ? this.running.get(kind) : undefined), promise: Promise.resolve(false) };
    this.waiting.set(kind, entry);
    const done = () => { if (this.waiting.get(kind) === entry) this.waiting.delete(kind); };
    const finished = () => { done(); if (this.running.get(kind) === entry.value) this.running.delete(kind); };
    entry.promise = this.execute(async () => { done(); if (target) this.running.set(kind, entry.value); await run(entry.value); }).finally(finished);
    return entry.promise;
  }

  // The choice of a song that still starts: what it waited for, and the commands that end with it.
  private turn?: { waited: Promise<unknown>; commands: Promise<unknown> };
  private async execute(command: () => Promise<void>, choice = false) {
    let success = false;
    // Keep rapid clicks ordered, start the player for the first one, and always read its state after a command.
    // The hi-res player replaces a song that still starts with the next one chosen, so that choice
    // does not wait for it, unless another command came between them.
    const waited = choice && this.player.lossless && this.turn?.commands === this.commands ? this.turn.waited : this.commands;
    const run = waited.then(async () => {
      try {
        await this.ensurePlayback();
        await command();
        success = true;
        await this.refresh();
      } catch (error) { this.fail(error); }
    });
    this.commands = Promise.all([this.commands, run]);
    const turn = this.turn = choice ? { waited, commands: this.commands } : undefined;
    await run;
    if (turn && this.turn === turn) this.turn = undefined;
    return success;
  }

  // Seeks are relative to a seek still waiting, so ten presses of Left go back 100 seconds in one
  // command. A seek meant for a song that has stopped playing is dropped.
  seek(delta: number) { return this.seekBy(position => position + delta); }
  seekTo(position: number) { return this.seekBy(() => position); }
  private seekBy(target: (position: number) => number) {
    const maximum = this.playback.time.duration, song = this.songKey();
    if (!(maximum > 0)) return Promise.resolve(false);
    // Seek targets belong to their song, so a target for one song never carries over to the next.
    return this.combine(`seek:${song}`, (position = this.playback.time.currentTime) => Math.min(maximum, Math.max(0, target(position))),
      async position => { if (this.songKey() === song) await this.player.command("/playback/seek", { position }); }, true);
  }
  volume(delta: number) {
    return this.combine("volume", (volume = this.playback.volume) => Math.min(1, Math.max(0, volume + delta)), volume => this.player.command("/audio/volume", { volume }, "PATCH"), true);
  }

  // Skips add up while they wait: three presses of Next skip three songs, and Next then Previous
  // skip none. Several skips are one jump, so a burst of presses is one command, not one per press.
  skip(direction: -1 | 1) {
    return this.combine("skip", (count = 0) => count + direction, async count => {
      const mode = this.playback.repeatMode;
      if (!count) return;
      // Next in repeat-one mode would repeat the current song, so that mode jumps instead.
      if (Math.abs(count) === 1 && mode !== "one") return this.player.command(count > 0 ? "/playback/next" : "/playback/previous", count < 0 ? { force: true } : {});
      const queue = await this.player.queuePosition();
      if (queue.total < 2) return;
      const index = mode === "none" ? Math.min(queue.total - 1, Math.max(0, queue.position + count)) : ((queue.position + count) % queue.total + queue.total) % queue.total;
      if (index !== queue.position) await this.player.command("/queue/jump", { index });
    });
  }

  // Undefined until Apple has said whether the playing song is a favourite. The player knows only
  // the mark on the ID it plays, and Peel's own lookup also counts the song's other versions, so
  // either answer makes it a favourite. A favourite set on another device or in another app shows
  // here too. A change made in this Peel wins until the player agrees with it.
  get favourite(): boolean | undefined {
    const key = this.songKey(), reported = this.playback.nowPlaying?.inFavorites;
    if (this.loved?.key === key && this.loved.local) return this.loved.value;
    const looked = this.loved?.key === key ? this.loved.value : undefined;
    return reported || looked ? true : reported ?? looked;
  }

  // The rows of the playing song show the player's answer too.
  private followFavourite() {
    const key = this.songKey(), reported = this.playback.nowPlaying?.inFavorites, song = this.playback.nowPlaying;
    if (reported === undefined || !song) return;
    // The player's mark changed while the song kept playing, and not through a change made here, so
    // another app or Peel window changed it. Its "no" covers only the ID it plays, so the heart
    // keeps Peel's earlier answer until a new lookup with a fresh Favourite Songs replaces it.
    const before = this.reportedMark;
    this.reportedMark = { key, value: reported };
    if (before?.key === key && before.value !== reported && !(this.loved?.key === key && this.loved.local)) {
      this.favouriteLookup = { key, at: 0, running: false, settleUntil: Date.now() + favouriteSettle };
    }
    if (this.loved?.key === key && this.loved.local) {
      if (this.loved.value !== reported) return;
      this.loved = { key, value: reported };
    }
    // The player's "no" covers only the ID it plays. Rows wait for Peel's own lookup, which also
    // counts the song's other versions.
    if (!reported && this.loved?.key !== key) return;
    const value = this.favourite ?? reported;
    const id = song.playParams?.id, catalog = song.playParams?.catalogId;
    // Library songs and catalog songs have separate ratings, so a row follows only its own song: the
    // same ID, or the catalog song itself when a catalog song plays.
    const library = !!id && id.startsWith("i.");
    const matches = (item: Media) => /songs/.test(item.type) && (item.id === id || !library && !!catalog && !item.type.startsWith("library-") && item.id === catalog);
    let changed = false;
    const lists = [this.items, ...this.pages.map(entry => entry.items), ...[...this.lists.values()].map(entry => entry.items)];
    for (const items of new Set(lists)) for (const item of items) if (matches(item) && item.loved !== undefined && item.loved !== value) { item.loved = value; changed = true; }
    if (changed) this.lovedRevision++;
  }

  private songKey(playback = this.playback) {
    const song = playback.nowPlaying;
    return song ? song.playParams?.catalogId ?? song.playParams?.id ?? `${song.name}/${song.artistName}` : "";
  }

  // The player can take seconds to report a song's favourite mark, or never report it, and it knows
  // only the mark on the ID it plays. So Peel asks Apple itself, counting the song's other versions
  // too: when the song starts, again every favouriteRecheck while it plays, and at once when the
  // player's mark changes. A failed lookup is tried again on the next refresh.
  private favouriteLookup?: { key: string; at: number; running: boolean; settleUntil: number };
  // The player's last mark for the playing song.
  private reportedMark?: { key: string; value: boolean };
  private async lookUpFavourite() {
    const key = this.songKey(), song = this.playback.nowPlaying, last = this.favouriteLookup;
    if (!key || !song || last?.key === key && (last.running || Date.now() - last.at < favouriteRecheck)) return;
    const lookup = { key, at: Date.now(), running: true, settleUntil: last?.key === key ? last.settleUntil : 0 };
    this.favouriteLookup = lookup;
    // Apple's Favourite Songs may still list a favourite just removed elsewhere, and the library
    // keeps its copy for minutes, so it is read again until the answer agrees with the player.
    if (Date.now() < lookup.settleUntil) this.library.favouritesChanged?.();
    const id = song.playParams?.id ?? key;
    const catalogId = song.playParams?.catalogId ?? (/^\d+$/.test(id) ? id : undefined);
    const duration = this.playback.time.duration > 0 ? this.playback.time.duration : 0;
    // A favourite changed here meanwhile wins over this answer, which may predate it.
    const edits = this.favouriteEdits;
    try {
      const loved = await this.library.ratings([{ id, catalogId, type: "songs", name: song.name ?? "", artist: song.artistName ?? "", album: song.albumName ?? "", duration }]);
      if (this.favouriteLookup !== lookup || this.songKey() !== key || edits !== this.favouriteEdits || this.loved?.key === key && this.loved.local) return;
      const value = loved.has(id);
      if (value === this.playback.nowPlaying?.inFavorites) lookup.settleUntil = 0;
      if (this.loved?.key !== key || this.loved.value !== value) { this.loved = { key, value }; this.followFavourite(); this.changed(); }
    } catch { lookup.at = 0; }
    finally { lookup.running = false; }
  }

  async toggleFavourite() {
    const key = this.songKey();
    if (!key || !this.connected) return;
    // Toggling an unknown state could remove a favourite, which would move it in Favourite Songs.
    if (this.favourite === undefined) { this.status = "Still checking whether this song is a favourite."; this.changed(); return; }
    const value = !this.favourite;
    const song = this.playback.nowPlaying;
    const id = song?.playParams?.id;
    this.loved = { key, value, local: true }; this.changed();
    const row = this.playing && { ...this.rowOf({ ...this.playing, id: id ?? key, catalogId: song?.playParams?.catalogId ?? (/^\d+$/.test(id ?? key) ? id ?? key : undefined), artwork: song?.artwork?.url, duration: Math.max(0, this.playback.time.duration) || 0 }), loved: value, queueIndex: undefined };
    const listed = row && (row.catalogId ?? row.id), before = listed ? this.favouriteChanges.get(listed) : undefined;
    if (row) this.changeFavourite(row, value);
    await this.saveInOrder(`song:${key}`, before, listed ? this.favouriteChanges.get(listed) : undefined, latest => this.saveFavourite(key, value, song, latest),
      saved => { if (listed) this.restoreChange(listed, saved); });
  }

  // Tells the player and reads back what Apple stored. Returns whether the change may stay.
  private async saveFavourite(key: string, value: boolean, song: Playback["nowPlaying"], latest: () => boolean): Promise<boolean> {
    const id = song?.playParams?.id;
    // The player rates whatever plays when the command runs. A command queued before this one,
    // such as starting another song, can change that, so the song is checked first.
    let moved = false;
    const done = await this.execute(async () => {
      if (this.songKey(await this.player.snapshot()) !== key) { moved = true; return; }
      await (value
        ? this.player.command("/library/now-playing/rating", { rating: 1, id }, "PUT")
        : this.player.command("/library/now-playing/rating", { id }, "DELETE"));
    });
    if (moved) {
      if (this.loved?.key === key) this.loved = undefined;
      this.status = "The song changed before the favourite was saved. Nothing was changed.";
      this.changed();
      return false;
    }
    // Apple stores ratings asynchronously. Read the stored rating before claiming it.
    let saved = !value;
    try {
      for (let attempt = 0; done && attempt < 30 && saved !== value && latest() && this.songKey() === key; attempt++) {
        saved = await this.player.rating() === 1;
        if (saved !== value) await Bun.sleep(100);
      }
    } catch {}
    // A later press follows and has the last word.
    if (!latest()) return done;
    // The player removed the mark on the ID it plays. Other versions of the song can hold one too,
    // and the song would stay a favourite through them.
    let forgotten = true;
    if (done && !value && saved === value && song) {
      const playing = id ?? key, catalogId = song.playParams?.catalogId ?? (/^\d+$/.test(playing) ? playing : undefined);
      try {
        await this.library.forgetFavourite?.({ id: playing, catalogId, type: "songs", name: song.name ?? "", artist: song.artistName ?? "", album: song.albumName ?? "", duration: this.playback.time.duration > 0 ? this.playback.time.duration : 0 });
      } catch { forgotten = false; }
    }
    this.library.favouritesChanged?.();
    if (!latest()) return done;
    // A song that changed meanwhile leaves the answer open, and then the player's yes counts.
    if (this.songKey() !== key) return done || saved === value;
    this.loved = { key, value: saved, local: true };
    // The song's row shows its heart too.
    for (const item of this.items) if (item.id === key || item.catalogId === key) item.loved = saved;
    this.favouriteEdits++;
    this.lovedRevision++;
    if (saved !== value) this.status = "Apple Music did not save the favourite. Try again.";
    else if (!forgotten) this.status = "Removed the favourite from this version, but another version of the song may still be one. Try again.";
    else this.status = value ? "Added to Favourite Songs" : "Removed from Favourite Songs";
    this.changed();
    return saved === value;
  }

  // The open album's or artist's favourite mark, or undefined until Apple has answered.
  get openFavourite(): boolean | undefined {
    return this.detail?.type.includes("artists") ? this.detail.loved : this.albumFavourite;
  }
  // Whether the open page is something that can be a favourite.
  get canFavouriteOpen() { return !!this.detail && (this.detail.type.includes("albums") || this.detail.type.includes("artists") && !!this.library.favouriteArtist); }

  async toggleOpenFavourite() {
    const artist = this.detail;
    if (!this.canFavouriteOpen || !artist) return;
    if (!artist.type.includes("artists")) return this.toggleAlbumFavourite();
    if (artist.type !== "artists" || !artist.id || artist.loved === undefined && this.loading) { this.status = "Still checking whether this artist is a favourite."; this.changed(); return; }
    await this.favouriteArtist(artist, !artist.loved);
  }

  // New releases on Home come from favourite artists, so they are read again on the next visit.
  favouriteArtist(artist: Media, value: boolean): Promise<void> {
    this.markArtist(artist, value);
    return this.saveInOrder(`artist:${artist.id}`, !value, value, async latest => {
      const saved = await this.change(async () => {
        await this.library.favouriteArtist!(artist, value);
        return value ? `Added ${artist.name} to favourite artists` : `Removed ${artist.name} from favourite artists`;
      });
      if (!saved) return false;
      if (latest()) this.markArtist(artist, value);
      this.home = { ...this.home, updated: undefined };
      await this.store.write(this.home).catch(() => {});
      return true;
    }, saved => this.markArtist(artist, saved));
  }

  private markArtist(artist: Media, value: boolean) {
    this.artistMarks.set(artist.id, { value, at: Date.now() });
    this.artistEdits++; this.favouriteEdits++; this.lovedRevision++;
    this.keepArtistMarks([artist, ...this.detail ? [this.detail] : [], ...this.items, ...this.shelves.flatMap(shelf => shelf.items),
      ...[...this.lists.values()].flatMap(list => list.items), ...this.pages.flatMap(page => [...page.detail ? [page.detail] : [], ...page.items, ...page.shelves.flatMap(shelf => shelf.items)])]);
    this.changed();
  }

  // A mark set here wins over Apple's answers for a minute.
  private keepArtistMarks(items: Media[]) {
    if (!this.artistMarks.size) return;
    for (const item of items) {
      const mark = item.type === "artists" ? this.artistMarks.get(item.id) : undefined;
      if (mark && Date.now() - mark.at < 60_000) item.loved = mark.value;
    }
  }

  // Undefined until Apple has said whether the open album is a favourite.
  get albumFavourite(): boolean | undefined {
    return this.detail?.type.includes("albums") ? this.albumsLoved.get(this.detail.id) : undefined;
  }

  async toggleAlbumFavourite() {
    const album = this.detail;
    if (!album?.type.includes("albums")) return;
    const current = this.albumFavourite;
    if (current === undefined) { this.status = "Still checking whether this album is a favourite."; this.changed(); return; }
    this.albumsLoved.set(album.id, !current); this.changed();
    await this.saveInOrder(`album:${album.id}`, current, !current, () => this.change(async () => {
      await this.library.favouriteAlbum(album, !current);
      return current ? `Removed ${album.name} from favourite albums` : `Added ${album.name} to favourite albums`;
    }), saved => { this.albumsLoved.set(album.id, saved); this.changed(); });
  }

  async reorder(id: string, direction: number) {
    await this.persist(current => {
      // entries() sorts by this.preferences, which is the saved order this change builds on.
      const entries = this.entries(true).map(item => item.id);
      // The sidebar shows the library and the playlists apart, so an entry moves within its group.
      const index = entries.indexOf(id);
      let target = index + direction;
      while (target >= 0 && target < entries.length && playlistEntry(entries[target]!) !== playlistEntry(id)) target += direction;
      if (index < 0 || target < 0 || target >= entries.length) return current;
      [entries[index], entries[target]] = [entries[target], entries[index]];
      return { ...current, order: entries };
    });
  }
  async hide(id: string) {
    await this.persist(current => ({ ...current, hidden: current.hidden.includes(id) ? current.hidden.filter(value => value !== id) : [...current.hidden, id] }));
  }
  // Peels on the network, for the devices popup. index.ts fills them from src/devices.ts.
  devices: DeviceView[] = [];
  pairing?: Pairing;
  // The device this Peel controls when it is not this computer.
  target?: string;
  targetId?: string;
  onPlayOn?: (id: string) => Promise<void>;
  onPair?: (id: string) => void;
  onForgetDevices?: () => Promise<void>;
  // Opening the devices popup lets nearby devices ask to pair for a while.
  onDevicesOpened?: () => void;

  // Moves the music to a device, or makes this computer the one that plays.
  playOn(id: string) {
    const device = this.devices.find(device => device.id === id);
    return this.switchTarget(async () => {
      await this.onPlayOn?.(id);
      if (this.preferences.remote) await this.persist({ remote: undefined });
      return device?.self ? "Playing on this computer" : `Playing on ${device?.name ?? "the other device"}`;
    });
  }

  // The music moved away from the SSH host this Peel controlled, so the saved host is cleared.
  async forgetRemote() { if (this.preferences.remote) await this.persist({ remote: undefined }); }

  // Another Peel moved the music, or the device that played went offline.
  retarget(apply: () => string | undefined | Promise<string | undefined>) { return this.switchTarget(async () => apply()); }

  private switchTarget(change: () => Promise<string | undefined>) {
    this.commands = this.commands.then(async () => {
      this.switchingOutput = true; this.changed();
      try {
        await this.refreshing;
        const text = await change();
        if (text) {
          this.connected = false; this.queueRevision++;
          this.loved = undefined; this.favouriteLookup = undefined; this.reportedMark = undefined;
          this.status = text;
        }
      } catch (error) { this.fail(error); }
      finally { this.switchingOutput = false; }
      await this.refresh();
      if (this.view === "queue") await this.requeue();
    });
    return this.commands;
  }

  outputTargets: string[] = [];
  onOutput?: (host?: string) => Promise<void>;
  private switchingOutput = false;

  selectOutput(host?: string) {
    this.commands = this.commands.then(async () => {
      this.switchingOutput = true; this.changed();
      try {
        await this.refreshing;
        const previous = this.preferences.remote;
        await this.onOutput?.(host);
        if (!await this.persist({ remote: host }, `Controlling ${host ?? "this computer"}`)) {
          await this.onOutput?.(previous);
          return;
        }
        this.connected = false;
        this.queueRevision++;
      } catch (error) { this.fail(error); }
      finally { this.switchingOutput = false; }
      await this.refresh();
      if (this.view === "queue") await this.requeue();
    });
    return this.commands;
  }

  update: UpdateState = { installed: false, message: "" };
  // Called when the update channel changes, so the new channel is checked at once.
  onChannel: () => void = () => {};
  // Checks for an update now, from the settings page.
  onCheckUpdate: () => void = () => {};
  // Closes this Peel and starts the ready version in the same terminal.
  onRestart: () => void = () => {};
  // Set once peel --hires setup finished while this Peel plays through the web engine. Then
  // switchToHires restarts this Peel into hi-res, or says to restart it by hand.
  hiresReady = false;
  switchToHires: () => void = () => {};
  // Whether this computer's engine plays, so restarting into a new engine stops the music.
  playsLocally: () => boolean = () => false;

  // Changes one setting on the settings page and saves it with the layout.
  async setPreference(change: Partial<Preferences>, message: string) {
    let previous = this.preferences;
    if (!await this.persist(current => { previous = current; return { ...current, ...change }; }, message)) return;
    if (change.quality && change.quality !== previous.quality && this.connected) {
      await this.player.setQuality?.(change.quality).catch(error => this.fail(error));
    }
    if (change.channel && change.channel !== previous.channel) this.onChannel();
  }

  // Saves a change to the preferences. Changes save one at a time, and each one applies to what the
  // one before it saved, so a second change made during a save never writes over the first.
  private saving: Promise<unknown> = Promise.resolve();
  private persist(change: Partial<Preferences> | ((current: Preferences) => Preferences), message = "Layout saved") {
    const result = this.saving.then(async () => {
      const value = typeof change === "function" ? change(this.preferences) : { ...this.preferences, ...change };
      try { await this.save(value); this.preferences = value; this.status = message; this.changed(); return true; }
      catch (error) { this.fail(error); return false; }
    });
    this.saving = result;
    return result;
  }
}
