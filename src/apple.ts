import { createHash } from "node:crypto";
import { cacheDir, readCache, saveJson } from "./config";
import { media, playlistPart, type ArtistPage, type ArtistShelf, type CreditGroup, type Library, type Suggestions, type Media, type Page } from "./types";
import { Versions } from "./versions";

type Resource = Record<string, any>;

const collections = ["albums", "playlists", "library-albums", "library-playlists", "stations"];
// What Peel can open or play from one of Apple's shelves. A live station or a radio show is a
// broadcast without a list of songs, which neither player can take.
const shown = (item: Resource) => collections.includes(item.type) && !!item.attributes?.name && !item.attributes.isLive && item.attributes.playParams?.format !== "stream";
const releaseWindow = 120 * 24 * 60 * 60 * 1000;
// Apple's artist views, in the order the artist page shows them.
const artistViews = [
  ["full-albums", "Albums"], ["singles", "Singles and EPs"], ["featured-playlists", "Playlists"], ["live-albums", "Live albums"],
  ["compilation-albums", "Compilations"], ["appears-on-albums", "Appears on"], ["similar-artists", "Similar artists"],
];

interface Cached { token: string; expires: number }

function claims(token: string): Resource | undefined {
  try { return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()); } catch { return undefined; }
}

// music.apple.com's web player embeds its developer token in the main script.
// Apple accepts it from the web player's origin, so no developer membership is needed.
async function scrapeToken(): Promise<Cached> {
  const page = await (await fetch("https://music.apple.com/us/new", { signal: AbortSignal.timeout(15000) })).text();
  const script = page.match(/\/assets\/index[^"'\s]*\.js/)?.[0];
  if (!script) throw new Error("Could not find Apple Music's web player script.");
  const source = await (await fetch(`https://music.apple.com${script}`, { signal: AbortSignal.timeout(30000) })).text();
  // The script holds several JWTs. Only the web player's own token is accepted.
  for (const token of source.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g) ?? []) {
    const value = claims(token);
    if (value?.iss === "AMPWebPlay" && typeof value.exp === "number") return { token, expires: value.exp * 1000 };
  }
  throw new Error("Apple Music's web player script no longer contains its developer token.");
}

let pending: Promise<string> | undefined;

// Reuse the cached token until a day before it expires. Concurrent requests share one refresh.
export function webPlayerToken(refresh = false, dir = cacheDir): Promise<string> {
  if (pending) return pending;
  pending = (async () => {
    const cached = refresh ? undefined : await readCache<Cached>("apple-developer-token.json", dir);
    if (cached?.token && cached.expires - Date.now() > 24 * 60 * 60 * 1000) return cached.token;
    const fresh = await scrapeToken();
    await saveJson("apple-developer-token.json", fresh, dir).catch(() => {});
    return fresh.token;
  })().finally(() => { pending = undefined; });
  return pending;
}

export interface AppleOptions {
  base?: string;
  // Lyrics come from the web player's own host; api.music.apple.com rejects the lyrics endpoint.
  lyricsBase?: string;
  developerToken?: (refresh: boolean) => Promise<string>;
  // The account's country, when it is certain. Apple is asked otherwise: a wrong one finds no lyrics.
  storefront?: string;
  // Asks the playback engine for a current Music User Token after Apple rejects the saved one.
  renewUser?: () => Promise<string | undefined>;
  // False makes a song's heart follow only the mark on its own ID. The interface tests use it,
  // because their fixture lists songs in Favourite Songs that have no mark.
  favouriteVersions?: boolean;
  // Where Peel keeps its copy of Favourite Songs. Peel's cache folder unless given.
  cacheDir?: string;
}

// How long Peel trusts its copy of Favourite Songs before reading it again.
const favouriteVersionsAge = 10 * 60 * 1000;
// Peel's copy of Favourite Songs in its cache folder, for the first answer after a start. A song
// whose catalog song Apple no longer serves is saved with an empty ISRC. Older versions of Peel
// left the ISRC out both for those and for songs whose ISRC read failed.
const favouriteVersionsFile = "favourite-songs.json";
interface SavedVersions { base: string; account?: string; songs: (Media & { isrc?: string })[] }
// How long a removed favourite stays out of Peel's copy of Favourite Songs while Apple catches up.
const forgottenAge = 5 * 60 * 1000;

export class AppleMusic implements Library {
  readonly base: string;
  readonly lyricsBase: string;
  private developerToken: (refresh: boolean) => Promise<string>;
  private storefront?: Promise<string>;
  private renewing?: Promise<string | undefined>;

  constructor(private userToken: string, private options: AppleOptions = {}) {
    this.base = options.base ?? process.env.APPLE_MUSIC_API_BASE ?? "https://api.music.apple.com";
    this.lyricsBase = options.lyricsBase ?? (options.base ? options.base : process.env.APPLE_MUSIC_LYRICS_BASE ?? "https://amp-api.music.apple.com");
    this.developerToken = options.developerToken ?? (refresh => webPlayerToken(refresh));
    if (options.storefront) this.storefront = Promise.resolve(options.storefront);
  }

  // A request that only reads, or that sets a value, is sent once more after a short failure, such
  // as a dropped connection or Apple's 502. Adding something could then happen twice, so it is not.
  // Favourites and stations are the exceptions, because marking one twice changes nothing, and a station
  // has always more songs. Apple sometimes answers a station with 500 and then with its songs.
  private async fetch(path: string, developer: string, init: RequestInit = {}, base = this.base) {
    const began = Date.now(), repeatable = init.method !== "POST" || path.startsWith("v1/me/favorites?") || path.startsWith("v1/me/stations/");
    const again = () => repeatable && Date.now() - began < 5000;
    const response = await this.fetchOnce(path, developer, init, base).catch(error => { if (!again()) throw error; });
    if (response && !(response.status >= (path.startsWith("v1/me/stations/") ? 500 : 502) && response.status <= 504 && again())) return response;
    await response?.body?.cancel();
    await Bun.sleep(300);
    const second = await this.fetchOnce(path, developer, init, base);
    // The first try can have removed it although its answer was lost, and then it is gone.
    return second.status === 404 && init.method === "DELETE" ? new Response(null, { status: 204 }) : second;
  }
  private async fetchOnce(path: string, developer: string, init: RequestInit, base: string) {
    try {
      return await fetch(`${base.replace(/\/$/, "")}/${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${developer}`, "Music-User-Token": this.userToken, Origin: "https://music.apple.com", ...init.body ? { "Content-Type": "application/json" } : {} },
        signal: AbortSignal.timeout(35000),
      });
    } catch { throw new Error("Cannot reach Apple Music. Check the network connection."); }
  }

  // Tells the accounts of this computer apart in Peel's cache, without the sign-in itself.
  get account() { return this.userToken && createHash("sha256").update(this.userToken).digest("hex").slice(0, 16); }

  // Apple answers 401 for a stale developer token and 403 for a stale user token.
  // Each is renewed once per request, so a lasting rejection cannot loop.
  async request(path: string, init: RequestInit = {}, base = this.base, found = init.method === "POST"): Promise<Resource> {
    this.userToken ||= await this.renewUser() ?? "";
    if (!this.userToken) throw new Error("Peel has no Apple Music sign-in. Run peel --connect.");
    path = path.replace("$STOREFRONT", await this.storefrontId(path));
    let developer = await this.developerToken(false), sent = this.userToken;
    let response = await this.fetch(path, developer, init, base);
    if (response.status === 401) { developer = await this.developerToken(true); sent = this.userToken; response = await this.fetch(path, developer, init, base); }
    if (response.status === 401 || response.status === 403) {
      // Another request may have renewed the sign-in since this one was sent.
      if (sent === this.userToken) this.userToken = await this.renewUser() || this.userToken;
      if (sent !== this.userToken) response = await this.fetch(path, await this.developerToken(false), init, base);
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error("Apple Music rejected Peel's sign-in. Run peel --connect.");
    }
    // Nothing found is an empty answer. An addition that Apple cannot place has failed.
    if (response.status === 404 && !found) return { data: [] };
    if (!response.ok) throw new Error(`Apple Music returned HTTP ${response.status}.`);
    // A deleted rating and an accepted change have no body.
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }

  // Concurrent rejections share one renewal, so the saved sign-in is written once.
  private renewUser(): Promise<string | undefined> {
    if (!this.options.renewUser) return Promise.resolve(undefined);
    return this.renewing ??= this.options.renewUser().catch(() => undefined).finally(() => { this.renewing = undefined; });
  }

  private storefrontId(path: string): Promise<string> {
    if (!path.includes("$STOREFRONT")) return Promise.resolve("");
    this.storefront ??= this.request("v1/me/storefront").then(response => {
      const id = response.data?.[0]?.id;
      if (!id) throw new Error("Apple Music did not report the account's country.");
      return String(id);
    });
    // A failed lookup must be retried on the next request.
    return this.storefront.catch(error => { this.storefront = undefined; throw error; });
  }

  // The time-synced lyrics of a catalog song as TTML, or undefined when Apple has none. Most songs
  // have a time for every word. The others have one per line, under their own address.
  async lyrics(catalogId: string): Promise<string | undefined> {
    for (const kind of ["syllable-lyrics", "lyrics"]) {
      const asked = this.request(`v1/catalog/$STOREFRONT/songs/${encodeURIComponent(catalogId)}/${kind}`, {}, this.lyricsBase);
      // A song can have timed lines without timed words, so an error for the words asks for the lines.
      const response = kind === "lyrics" ? await asked : await asked.catch(() => ({} as Resource));
      const ttml = response.data?.[0]?.attributes?.ttml;
      if (typeof ttml === "string" && ttml) return ttml;
    }
  }

  async playlists(): Promise<Media[]> {
    // The extended listing includes Apple's "favorited" tag for Favourite Songs.
    const items: Media[] = [];
    let path = "v1/me/library/playlists?limit=100&extend[library-playlists]=tags";
    const visited = new Set<string>();
    while (path && !visited.has(path)) {
      visited.add(path);
      const response = await this.request(path);
      items.push(...(response.data ?? []).map((item: Resource) => media(item, "library-playlists")));
      path = response.next ? String(response.next).replace(/^\//, "") : "";
      if (path && !path.startsWith("v1/")) throw new Error("Apple Music returned an unsupported playlist pagination path.");
    }
    return items;
  }

  async recent(): Promise<Media[]> {
    // Apple serves recently played collections ten at a time.
    const pages = await Promise.all([0, 10].map(offset => this.request(`v1/me/recent/played?limit=10&offset=${offset}`)));
    const items = pages.flatMap(page => page.data ?? []).filter(shown);
    return [...new Map(items.map((item: Resource) => [item.id, media(item)])).values()];
  }

  // The page the web player opens with. Only the web player's own host knows it by this name. The
  // public host has a shorter one, which counts when the first does not answer. Peel's interface is
  // in English, so the titles are too.
  async suggested(): Promise<ArtistShelf[]> {
    const minutes = -new Date().getTimezoneOffset(), two = (value: number) => String(value).padStart(2, "0");
    const timezone = `${minutes < 0 ? "-" : "+"}${two(Math.floor(Math.abs(minutes) / 60))}:${two(Math.abs(minutes) % 60)}`;
    const query = new URLSearchParams({ name: "listen-now", platform: "web", timezone, l: "en-GB", limit: "30", "omit[resource]": "autos" });
    const response = await this.request(`v1/me/recommendations?${query}`, {}, this.lyricsBase).catch(() => this.request("v1/me/recommendations?limit=30&l=en-GB"));
    return (response.data ?? []).map((shelf: Resource) => shelf.attributes?.kind === "recently-played" ? { id: "recent", title: "", items: [] } : {
      id: String(shelf.id), title: String(shelf.attributes?.title?.stringForDisplay ?? ""),
      items: (shelf.relationships?.contents?.data ?? []).filter(shown).map((item: Resource) => media(item)),
    }).filter((shelf: ArtistShelf) => shelf.id === "recent" || shelf.title && shelf.items.length);
  }

  async recentlyAdded(): Promise<Media[]> {
    return ((await this.request("v1/me/library/recently-added?limit=25")).data ?? []).filter(shown).map((item: Resource) => media(item));
  }

  // Apple gives at most ten songs at a time.
  async stationSongs(id: string): Promise<Media[]> {
    const response = await this.request(`v1/me/stations/next-tracks/${encodeURIComponent(id)}?limit=10`, { method: "POST" }, this.lyricsBase);
    return (response.data ?? []).filter((item: Resource) => item.type === "songs").map((item: Resource) => media(item));
  }

  async stationOf(item: Media): Promise<Media | undefined> {
    const artist = item.type.includes("artists"), id = artist ? await this.artistId(item) : item.catalogId ?? (/^\d+$/.test(item.id) ? item.id : undefined);
    const station = id && (await this.request(`v1/catalog/$STOREFRONT/${artist ? "artists" : "songs"}/${encodeURIComponent(id)}/station`)).data?.[0];
    return station ? media(station, "stations") : undefined;
  }

  async releases(): Promise<Media[]> {
    // Favourite artists are library artists with Apple's inFavorites flag. Pagination
    // links drop the extend parameter, so request each offset explicitly.
    const scan = (offset: number) => this.request(`v1/me/library/artists?limit=100&offset=${offset}&extend=inFavorites&include=catalog`);
    const first = await scan(0);
    const offsets = Array.from({ length: Math.max(0, Math.ceil((first.meta?.total ?? 0) / 100) - 1) }, (_, index) => (index + 1) * 100);
    const artists = [first, ...await Promise.all(offsets.map(scan))].flatMap(page => page.data ?? [])
      .filter((artist: Resource) => artist.attributes?.inFavorites)
      .map((artist: Resource) => artist.relationships?.catalog?.data?.[0]?.id).filter(Boolean);
    const batches = Array.from({ length: Math.ceil(artists.length / 25) }, (_, index) => artists.slice(index * 25, index * 25 + 25));
    const catalog = await Promise.all(batches.map(ids => this.request(`v1/catalog/$STOREFRONT/artists?ids=${ids.join(",")}&views=latest-release`)));
    const since = Date.now() - releaseWindow;
    const releases = catalog.flatMap(page => page.data ?? []).flatMap((artist: Resource) => artist.views?.["latest-release"]?.data ?? [])
      .map((item: Resource) => media(item, "albums")).filter((item: Media) => Date.parse(item.releaseDate ?? "") >= since);
    return [...new Map(releases.map((item: Media) => [item.id, item])).values()]
      .sort((a, b) => (b.releaseDate ?? "").localeCompare(a.releaseDate ?? "")).slice(0, 48);
  }

  private async page(path: string, type: string, offset: number): Promise<Page> {
    const response = await this.request(`${path}${path.includes("?") ? "&" : "?"}offset=${offset}&limit=100`);
    return { items: (response.data ?? []).map((item: Resource) => media(item, type)), more: !!response.next };
  }

  playlist(id: string, offset = 0) { return this.page(`v1/catalog/$STOREFRONT/playlists/${encodeURIComponent(id)}/tracks`, "songs", offset); }
  songs(id?: string, offset = 0) { return this.page(id ? `v1/me/library/playlists/${encodeURIComponent(id)}/tracks` : "v1/me/library/songs", "library-songs", offset); }
  albums(offset = 0) { return this.page("v1/me/library/albums", "library-albums", offset); }
  album(id: string, offset = 0) {
    return id.startsWith("l.") ? this.page(`v1/me/library/albums/${encodeURIComponent(id)}/tracks`, "library-songs", offset)
      : this.page(`v1/catalog/$STOREFRONT/albums/${encodeURIComponent(id)}/tracks`, "songs", offset);
  }

  async search(term: string): Promise<Media[]> {
    if (!term.trim()) return [];
    const response = await this.request(`v1/catalog/$STOREFRONT/search?${new URLSearchParams({ term, types: "artists,songs,albums,playlists", limit: "25" })}`);
    const results = (type: string) => (response.results?.[type]?.data ?? []).map((item: Resource) => media(item, type));
    return [...results("songs"), ...results("albums"), ...results("artists"), ...results("playlists")];
  }

  // A few whole searches and the best matches, for each letter typed.
  async suggest(term: string): Promise<Suggestions> {
    if (!term.trim()) return { terms: [], items: [] };
    const response = await this.request(`v1/catalog/$STOREFRONT/search/suggestions?${new URLSearchParams({ term, kinds: "terms,topResults", types: "songs,albums,artists,playlists", "limit[results:terms]": "3", "limit[results:topResults]": "10" })}`);
    const found: Resource[] = response.results?.suggestions ?? [];
    return {
      terms: found.filter(entry => entry.kind === "terms").map(entry => String(entry.displayTerm ?? entry.searchTerm ?? "")).filter(Boolean),
      items: found.filter(entry => entry.kind === "topResults" && entry.content?.id).map(entry => media(entry.content)),
    };
  }

  // The path of an item's page in the catalog. Library items reach it through their catalog link.
  private async catalogItem(item: Media): Promise<Resource | undefined> {
    const kind = item.type.replace("library-", "");
    const id = kind === "songs" ? item.catalogId ?? (item.type.startsWith("library-") ? undefined : item.id) : item.type.startsWith("library-") ? undefined : item.id;
    const path = id ? `v1/catalog/$STOREFRONT/${kind}/${encodeURIComponent(id)}` : `v1/me/library/${kind}/${encodeURIComponent(item.id)}/catalog`;
    return (await this.request(path)).data?.[0];
  }

  async link(item: Media): Promise<string | undefined> {
    const url = (await this.catalogItem(item))?.attributes?.url;
    return typeof url === "string" ? url : undefined;
  }

  async albumOf(song: Media): Promise<Media | undefined> {
    if (!song.id && !song.catalogId) return undefined;
    const library = song.id.startsWith("i.");
    const response = await this.request(library ? `v1/me/library/songs/${encodeURIComponent(song.id)}/albums` : `v1/catalog/$STOREFRONT/songs/${encodeURIComponent(song.catalogId ?? song.id)}/albums`);
    const album = response.data?.[0];
    return album ? media(album, library ? "library-albums" : "albums") : undefined;
  }

  // Credits come from the web player's own host, like lyrics.
  async credits(song: Media): Promise<CreditGroup[]> {
    const id = song.catalogId ?? (/^\d+$/.test(song.id) ? song.id : undefined);
    if (!id) return [];
    const response = await this.request(`v1/catalog/$STOREFRONT/songs/${encodeURIComponent(id)}/credits`, {}, this.lyricsBase);
    return (response.data ?? []).map((group: Resource) => ({
      title: String(group.attributes?.title ?? ""),
      people: (group.relationships?.["credit-artists"]?.data ?? []).map((person: Resource) => ({ name: String(person.attributes?.name ?? ""), roles: (person.attributes?.roleNames ?? []).map(String) })).filter((person: { name: string }) => person.name),
    })).filter((group: CreditGroup) => group.people.length);
  }

  async rate(song: Media, value: 1 | 0 | -1) {
    // Taking a favourite back also clears the marks on the song's other versions.
    if (!value) return this.forgetFavourite(song);
    const id = song.catalogId ?? song.id;
    const path = song.id.startsWith("i.") ? `v1/me/ratings/library-songs/${encodeURIComponent(song.id)}` : `v1/me/ratings/songs/${encodeURIComponent(id)}`;
    await this.request(path, { method: "PUT", body: JSON.stringify({ type: "rating", attributes: { value } }) });
    this.favouritesChanged();
  }

  // Apple takes catalog items into the library. Library items are there already.
  async addToLibrary(item: Media) {
    const id = item.type.includes("songs") ? item.catalogId ?? item.id : item.id;
    await this.request(`v1/me/library?${new URLSearchParams({ [`ids[${item.type}]`]: id })}`, { method: "POST" });
  }

  // Apple answers these only at the web player's own host. Its address has the kind without "library-".
  async removeFromLibrary(item: Media) {
    const kind = item.type.match(/^library-(songs|albums|playlists)$/)?.[1];
    if (!kind) throw new Error(`${item.name} is not in your library.`);
    await this.change(`v1/me/library/${kind}/${encodeURIComponent(item.id)}`, "DELETE");
  }
  // Apple removes every copy of the song from the playlist.
  async removeFromPlaylist(playlist: string, song: Media) {
    await this.change(`v1/me/library/playlists/${encodeURIComponent(playlist)}/tracks?ids[library-songs]=${encodeURIComponent(song.id)}&mode=all`, "DELETE");
  }
  // A change at the web player's own host. Nothing found means that nothing changed.
  private async change(path: string, method: "POST" | "DELETE") { await this.request(path, { method }, this.lyricsBase, true); }

  private tracks(songs: Media[]) { return songs.map(song => ({ id: song.id, type: song.id.startsWith("i.") ? "library-songs" : "songs" })); }
  async addToPlaylist(playlist: string, songs: Media[]) {
    // Apple takes at most a hundred at a time, in order.
    for (let start = 0; start < songs.length; start += playlistPart) try {
      await this.request(`v1/me/library/playlists/${encodeURIComponent(playlist)}/tracks`, { method: "POST", body: JSON.stringify({ data: this.tracks(songs.slice(start, start + playlistPart)) }) });
    } catch (error) {
      // Trying the whole list again would add its first songs twice.
      if (!start) throw error;
      throw new Error(`Only the first ${start} of ${songs.length} songs were added. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async createPlaylist(name: string, songs: Media[]): Promise<Media | undefined> {
    const response = await this.request("v1/me/library/playlists", { method: "POST", body: JSON.stringify({ attributes: { name }, relationships: { tracks: { data: this.tracks(songs.slice(0, playlistPart)) } } }) });
    const made = response.data?.[0];
    return made ? { ...media(made, "library-playlists"), name } : undefined;
  }

  // A song is a favourite when any version of it is: its own ID has the mark, or it is the same
  // recording as a song in the library's Favourite Songs (src/versions.ts). Apple lists one
  // recording under several IDs, and a mark on one of them counts for all.
  async ratings(items: Media[]): Promise<Set<string>> {
    const songs = items.filter(item => /songs/.test(item.type)), artists = items.filter(item => item.type === "artists").map(item => item.id);
    const [loved, versions, lovedArtists] = await Promise.all([
      this.ownRatings(songs), this.options.favouriteVersions === false ? undefined : this.favouriteVersions(),
      // Songs keep their hearts when Apple does not answer for the artists.
      this.rated("artists", artists).catch(() => new Set<string>()),
    ]);
    for (const id of lovedArtists) loved.add(id);
    if (!versions) return loved;
    // A song's ISRC is read before its title, artist and length can match, because a separate
    // master has its own ISRC. A song whose ISRC could not be read matches by ID only.
    const rest = songs.filter(item => !loved.has(item.id) && !versions.hasId(item));
    await this.readIsrcs(rest.flatMap(item => item.isrc || !item.catalogId ? [] : [item.catalogId])).catch(() => {});
    for (const item of songs) {
      if (loved.has(item.id)) continue;
      if (this.isrcRead(item) ? versions.has(item, item.isrc ?? this.isrcOf(item.catalogId)) : versions.hasId(item)) loved.add(item.id);
    }
    return loved;
  }

  private async rated(kind: string, ids: string[]): Promise<Set<string>> {
    const loved = new Set<string>();
    for (let start = 0; start < ids.length; start += 100) {
      const response = await this.request(`v1/me/ratings/${kind}?ids=${ids.slice(start, start + 100).map(encodeURIComponent).join(",")}`);
      for (const rating of response.data ?? []) if (rating.attributes?.value === 1) loved.add(String(rating.id));
    }
    return loved;
  }

  // The marks on the songs' own IDs. A library song's rating can differ from its linked catalog
  // song, so library songs are asked by their library ID and catalog songs by their catalog ID.
  private async ownRatings(songs: Media[]): Promise<Set<string>> {
    const [catalog, library] = await Promise.all([
      this.rated("songs", [...new Set(songs.flatMap(item => !item.id.startsWith("i.") && item.catalogId ? [item.catalogId] : []))]),
      this.rated("library-songs", [...new Set(songs.filter(item => item.id.startsWith("i.")).map(item => item.id))]),
    ]);
    return new Set(songs.filter(item => item.id.startsWith("i.") ? library.has(item.id) : !!item.catalogId && catalog.has(item.catalogId)).map(item => item.id));
  }

  // The songs in the library's Favourite Songs, with the ISRC of each one's catalog song. Read
  // again after favouriteVersionsAge, and at once after Peel changes a favourite. Reading two
  // thousand songs takes several seconds, so the first answer after a start comes from the copy
  // saved last time while the fresh read runs. Without any answer, hearts follow each song's own
  // mark as before.
  private versions?: { at: number; read: Promise<Versions | undefined> };
  private savedVersionsUsed = false;
  private async favouriteVersions(): Promise<Versions | undefined> {
    if (this.versions && Date.now() - this.versions.at < favouriteVersionsAge) return this.versions.read;
    const read = this.readFavouriteVersions().catch(() => undefined);
    const versions = { at: Date.now(), read };
    this.versions = versions;
    // A failed read is tried again with the next question.
    void read.then(answer => { if (!answer && this.versions === versions) this.versions = undefined; });
    if (!this.savedVersionsUsed) {
      this.savedVersionsUsed = true;
      const saved = await readCache<SavedVersions>(favouriteVersionsFile, this.options.cacheDir ?? cacheDir);
      if (saved?.base === this.base && saved.account === this.account && Array.isArray(saved.songs)) return this.versionsOf(saved.songs);
    }
    return read;
  }

  private async readFavouriteVersions(): Promise<Versions> {
    const playlist = (await this.playlists()).find(item => item.favourite);
    const songs: Media[] = [], account = this.account;
    // Four pages at a time, so a list of two thousand songs takes a few seconds.
    for (let offset = 0, more = !!playlist; more && offset < 50000; offset += 400) {
      const pages = await Promise.all([0, 100, 200, 300].map(step => this.songs(playlist!.id, offset + step)));
      for (const page of pages) { songs.push(...page.items); if (!page.more) { more = false; break; } }
    }
    // A favourite without its ISRC could match a separate master by title, so a failed ISRC read
    // fails the whole read, which is tried again with the next question.
    await this.readIsrcs(songs.flatMap(song => song.catalogId ? [song.catalogId] : []));
    const saved = songs.map(song => ({ id: song.id, type: song.type, name: song.name, artist: song.artist, album: "", duration: song.duration,
      ...song.catalogId ? { catalogId: song.catalogId } : {}, ...song.reportingId ? { reportingId: song.reportingId } : {},
      ...song.catalogId && this.isrcs.has(song.catalogId) ? { isrc: this.isrcs.get(song.catalogId) } : {} }));
    await saveJson(favouriteVersionsFile, { base: this.base, account, songs: saved } satisfies SavedVersions, this.options.cacheDir ?? cacheDir).catch(() => {});
    return this.versionsOf(saved);
  }

  // Apple updates Favourite Songs a little after a favourite is removed, so a song removed in the
  // last few minutes stays out although the list still holds it.
  //
  // A favourite from a saved copy without an ISRC may come from a failed ISRC read, and then it
  // could be a separate master of the song asked about. It matches by ID only until the fresh read,
  // which reads every ISRC, replaces the copy. An ISRC read since then is copied into the
  // favourite now. One read later does not count for this snapshot, since the favourite would
  // still lack it and so match by title.
  private versionsOf(listed: (Media & { isrc?: string })[]) {
    const songs = listed.map(song => song.isrc === undefined && song.catalogId && this.isrcs.has(song.catalogId) ? { ...song, isrc: this.isrcs.get(song.catalogId) } : song);
    const checked = (song: Media & { isrc?: string }) => song.isrc !== undefined || !song.catalogId || !/^\d+$/.test(song.catalogId);
    const forgotten = new Versions(this.forgotten.filter(entry => Date.now() - entry.at < forgottenAge).flatMap(entry => entry.songs));
    return new Versions(songs.filter(song => !(checked(song) ? forgotten.has(song) : forgotten.hasId(song))), checked);
  }

  favouritesChanged() { this.versions = undefined; }
  private forgotten: { at: number; songs: (Media & { isrc?: string })[] }[] = [];

  // Removes the mark from the song and from every version of it in Favourite Songs. Without the
  // song's ISRC a separate master with the same title, artist and length would lose its mark too,
  // so nothing is removed when it cannot be read.
  async forgetFavourite(song: Media) {
    const versions = this.options.favouriteVersions === false ? undefined : await this.favouriteVersions();
    if (song.catalogId && !song.isrc) await this.readIsrcs([song.catalogId]).catch(() => {});
    if (versions && !this.isrcRead(song)) throw new Error(`Could not read the ISRC of catalog song ${song.catalogId}`);
    const isrc = song.isrc ?? this.isrcOf(song.catalogId);
    const all = [{ ...song, isrc }, ...versions?.of(song, isrc) ?? []];
    this.forgotten = [...this.forgotten.filter(entry => Date.now() - entry.at < forgottenAge), { at: Date.now(), songs: all }];
    const paths = new Set(all.flatMap(item => [
      ...item.id.startsWith("i.") ? [`v1/me/ratings/library-songs/${encodeURIComponent(item.id)}`] : [],
      ...item.catalogId ? [`v1/me/ratings/songs/${encodeURIComponent(item.catalogId)}`] : [],
    ]));
    try { await Promise.all([...paths].map(path => this.request(path, { method: "DELETE" }))); }
    finally { this.favouritesChanged(); }
  }

  // ISRCs of catalog songs, read 300 at a time and kept. An ID Apple no longer serves is kept
  // as unknown, so it is not asked again. A failed read is asked again next time, and the read
  // throws once every batch has finished.
  private isrcs = new Map<string, string>();
  private isrcOf(catalogId?: string) { return catalogId ? this.isrcs.get(catalogId) || undefined : undefined; }
  // Whether the song's ISRC is known, or known to be missing because Apple no longer serves its
  // catalog song.
  private isrcRead(song: Media & { isrc?: string }) {
    return !!song.isrc || !song.catalogId || !/^\d+$/.test(song.catalogId) || this.isrcs.has(song.catalogId);
  }
  private async readIsrcs(ids: string[]) {
    const missing = [...new Set(ids)].filter(id => /^\d+$/.test(id) && !this.isrcs.has(id));
    const batches = Array.from({ length: Math.ceil(missing.length / 300) }, (_, index) => missing.slice(index * 300, index * 300 + 300));
    const results = await Promise.allSettled(batches.map(async batch => {
      const response = await this.request(`v1/catalog/$STOREFRONT/songs?ids=${batch.join(",")}`);
      for (const id of batch) this.isrcs.set(id, "");
      for (const song of response.data ?? []) if (song.attributes?.isrc) this.isrcs.set(String(song.id), String(song.attributes.isrc));
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  // Apple keeps an album's favourite mark on the catalog album, which library albums reach through
  // their catalog link. An album only in the library is rated as a library album.
  private albumRatings = new Map<string, Promise<string>>();
  private albumRatingPath(item: Media): Promise<string> {
    if (item.catalogId) return Promise.resolve(`v1/me/ratings/albums/${encodeURIComponent(item.catalogId)}`);
    const library = `v1/me/ratings/library-albums/${encodeURIComponent(item.id)}`;
    let path = this.albumRatings.get(item.id);
    if (!path) {
      path = this.request(`v1/me/library/albums/${encodeURIComponent(item.id)}/catalog`)
        .then(response => { const id = response.data?.[0]?.id; return id ? `v1/me/ratings/albums/${encodeURIComponent(String(id))}` : library; });
      // A failed lookup must be retried next time.
      this.albumRatings.set(item.id, path.catch(error => { this.albumRatings.delete(item.id); throw error; }));
    }
    return path;
  }

  // Asked by id, Apple lists only rated albums, so an unrated album is an empty list.
  async albumFavourite(item: Media): Promise<boolean> {
    const path = await this.albumRatingPath(item), at = path.lastIndexOf("/");
    const response = await this.request(`${path.slice(0, at)}?ids=${path.slice(at + 1)}`);
    return response.data?.[0]?.attributes?.value === 1;
  }

  async favouriteAlbum(item: Media, value: boolean) {
    const path = await this.albumRatingPath(item);
    await this.request(path, value ? { method: "PUT", body: JSON.stringify({ type: "rating", attributes: { value: 1 } }) } : { method: "DELETE" });
  }

  async favouriteArtist(artist: Media, value: boolean) {
    await this.change(`v1/me/favorites?ids[artists]=${encodeURIComponent(artist.id)}`, value ? "POST" : "DELETE");
  }

  // Library artists carry their catalog artist, which has the photo and the artist page.
  async artists(offset = 0): Promise<Page> {
    // Pagination links drop these parameters, so request each offset explicitly.
    const response = await this.request(`v1/me/library/artists?limit=100&offset=${offset}&extend=inFavorites&include=catalog`);
    const items = (response.data ?? []).map((artist: Resource) => {
      const catalog = artist.relationships?.catalog?.data?.[0];
      return catalog?.attributes ? { ...media(catalog, "artists"), name: artist.attributes?.name ?? catalog.attributes.name, loved: artist.attributes?.inFavorites === true } : media(artist, "library-artists");
    });
    return { items, more: !!response.next };
  }

  // Songs and albums link to their artists. Library items reach them through the
  // catalog. Uploads and other unlinked items fall back to a search by name.
  async artistId(item: Media): Promise<string | undefined> {
    if (item.type === "artists") return item.id;
    const name = item.type === "library-artists" ? item.name : item.artist;
    let artists: Resource[] = [];
    try {
      if (item.type === "library-artists") artists = (await this.request(`v1/me/library/artists/${encodeURIComponent(item.id)}/catalog`)).data ?? [];
      else if (/^\d+$/.test(item.id)) artists = (await this.request(`v1/catalog/$STOREFRONT/${item.type.includes("album") ? "albums" : "songs"}/${item.id}/artists`)).data ?? [];
      else if (/^[il]\./.test(item.id)) {
        const linked = (await this.request(`v1/me/library/${item.id.startsWith("l.") ? "albums" : "songs"}/${encodeURIComponent(item.id)}/artists?include=catalog`)).data ?? [];
        artists = linked.map((artist: Resource) => artist.relationships?.catalog?.data?.[0]).filter(Boolean);
      }
    } catch {}
    // Collaborations list every artist. Prefer the one named in the credit.
    const linked = artists.find(artist => artist.attributes?.name === name) ?? artists[0];
    if (linked) return String(linked.id);
    if (!name) return undefined;
    const found = (await this.request(`v1/catalog/$STOREFRONT/search?${new URLSearchParams({ term: name, types: "artists", limit: "5" })}`)).results?.artists?.data ?? [];
    return (found.find((artist: Resource) => artist.attributes?.name?.toLowerCase() === name.toLowerCase()) ?? found[0])?.id;
  }

  // Apple has no per-listener play counts. Top songs are the artist's most played songs on Apple Music.
  async artist(id: string): Promise<ArtistPage> {
    const path = `v1/catalog/$STOREFRONT/artists/${encodeURIComponent(id)}`;
    const [info, top, ...views] = await Promise.all([
      this.request(`${path}?extend=inFavorites`), this.request(`${path}/view/top-songs?limit=20`),
      // A view the storefront does not offer must not hide the rest of the page.
      ...artistViews.map(([view]) => this.view(`${path}/view/${view}`).catch(() => [])),
    ]);
    const artist = info.data?.[0];
    if (!artist) throw new Error("Apple Music returned no artist page.");
    return {
      artist: media(artist, "artists"),
      top: (top.data ?? []).map((item: Resource) => media(item)),
      shelves: artistViews.map(([id, title], index) => ({ id, title, items: views[index].map((item: Resource) => media(item, "albums")) })),
    };
  }

  // View links drop the limit, so request each offset explicitly. Three pages cover nearly every discography.
  private async view(path: string): Promise<Resource[]> {
    const items: Resource[] = [];
    for (let offset = 0; offset < 300; offset += 100) {
      const response = await this.request(`${path}?limit=100&offset=${offset}`);
      items.push(...response.data ?? []);
      if (!response.next) break;
    }
    return items;
  }
}
