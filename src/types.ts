export interface Media {
  id: string;
  type: string;
  name: string;
  artist: string;
  album: string;
  duration: number;
  favourite?: boolean;
  queueIndex?: number;
  artwork?: string;
  releaseDate?: string;
  trackCount?: number;
  prerelease?: boolean;
  genre?: string;
  // Every genre, when Apple names more than one.
  genres?: string[];
  // When an album or playlist was added to the library.
  added?: string;
  // Whether the listener can change this playlist.
  editable?: boolean;
  // The catalog song a library song belongs to. Apple keeps favourites on catalog songs.
  catalogId?: string;
  // Another catalog ID for the same recording, set only when it differs from catalogId. Apple can
  // drop a library song's catalogId from the catalog and still have the song under this one.
  reportingId?: string;
  // The recording's ISRC, which Apple gives for catalog songs. Every catalog version of one
  // recording has the same ISRC.
  isrc?: string;
  // Rated as a favourite, once known.
  loved?: boolean;
}

export interface Playback {
  state: "playing" | "paused" | "stopped";
  nowPlaying: {
    name?: string; artistName?: string; albumName?: string; artwork?: { url?: string };
    inFavorites?: boolean; playParams?: { id?: string; catalogId?: string };
  } | null;
  time: { currentTime: number; duration: number; remaining?: number };
  volume: number;
  repeatMode: "none" | "one" | "all";
  shuffleMode: boolean;
  queueRevision?: string;
  // The hi-res player's rates in Hz: the playing song's own rate, and the rate Android sends to the
  // computer. Its controller switches Android's mixer to each song's rate, so the two match unless
  // the switch failed and Android resamples the song. The web engine leaves both out.
  sampleRate?: number;
  outputRate?: number;
  // Why playback stopped by itself, when the engine could not continue.
  error?: string;
}

export interface Page {
  items: Media[];
  more: boolean;
}

export interface Home {
  recent: Media[];
  releases: Media[];
  updated?: number;
  // Apple's own home page for this listener, such as Top Picks for You, and when Peel read it.
  suggested?: ArtistShelf[];
  suggestedAt?: number;
  // The albums and playlists added to the library last.
  added?: Media[];
}

// What Apple offers for a search that is still being typed: whole searches, and the best matches.
export interface Suggestions { terms: string[]; items: Media[] }
// The people behind a song, by the part Apple names, such as "Production & Engineering".
export interface CreditGroup { title: string; people: { name: string; roles: string[] }[] }

export interface ArtistShelf { id: string; title: string; items: Media[] }
export interface ArtistPage { artist: Media; top: Media[]; shelves: ArtistShelf[] }

// Apple Music's catalog and the listener's library, read directly from Apple.
export interface Library {
  recent(): Promise<Media[]>;
  releases(): Promise<Media[]>;
  // The shelves of Apple's own home page, in Apple's order. Its shelf of recently played music is
  // empty and named "recent", because recent() has more of it.
  suggested?(): Promise<ArtistShelf[]>;
  recentlyAdded?(): Promise<Media[]>;
  // The next songs of a station. Apple chooses new ones each time.
  stationSongs?(id: string): Promise<Media[]>;
  // The station Apple makes from a song or an artist.
  stationOf?(item: Media): Promise<Media | undefined>;
  playlist(id: string, offset?: number): Promise<Page>;
  playlists(): Promise<Media[]>;
  search(term: string): Promise<Media[]>;
  songs(id?: string, offset?: number): Promise<Page>;
  album(id: string, offset?: number): Promise<Page>;
  albums(offset?: number): Promise<Page>;
  artists(offset?: number): Promise<Page>;
  artistId(item: Media): Promise<string | undefined>;
  artist(id: string): Promise<ArtistPage>;
  // Marks an artist as a favourite, or takes the mark away.
  favouriteArtist?(artist: Media, value: boolean): Promise<void>;
  // The ids of the given songs and artists that are rated as favourites.
  ratings(items: Media[]): Promise<Set<string>>;
  // Removes the favourite mark from every version of song, so it does not stay a favourite
  // through another ID. Apple serves one recording under several IDs.
  forgetFavourite?(song: Media): Promise<void>;
  // Called after a favourite changed, so the next answer reads Favourite Songs again.
  favouritesChanged?(): void;
  // Whether an album is a favourite, and marking or unmarking it as one.
  albumFavourite(item: Media): Promise<boolean>;
  favouriteAlbum(item: Media, value: boolean): Promise<void>;
  // A catalog song's time-synced lyrics as TTML, when the library can read them.
  lyrics?(catalogId: string): Promise<string | undefined>;
  // The parts below serve menus and live search. An interface leaves out what a library lacks.
  suggest?(term: string): Promise<Suggestions>;
  // Marks a song as a favourite (1), asks Apple to suggest less like it (-1), or clears both (0).
  rate?(song: Media, value: 1 | 0 | -1): Promise<void>;
  addToLibrary?(item: Media): Promise<void>;
  addToPlaylist?(playlist: string, songs: Media[]): Promise<void>;
  // Takes a song, album or playlist out of the library, and a song out of a playlist.
  removeFromLibrary?(item: Media): Promise<void>;
  removeFromPlaylist?(playlist: string, song: Media): Promise<void>;
  createPlaylist?(name: string, songs: Media[]): Promise<Media | undefined>;
  // The album a song is on.
  albumOf?(song: Media): Promise<Media | undefined>;
  // The item's page on music.apple.com, or undefined when only the library has it.
  link?(item: Media): Promise<string | undefined>;
  credits?(song: Media): Promise<CreditGroup[]>;
}

// The playback engine: the player state, the queue, and the playing song's rating.
// The most songs Apple takes into a playlist at once.
export const playlistPart = 100;

export interface Player {
  snapshot(): Promise<Playback>;
  rating(): Promise<number>;
  queue(offset?: number): Promise<Page>;
  queuePosition(): Promise<{ position: number; total: number }>;
  playItem(item: Media): Promise<void>;
  // items is the collection as loaded so far, with the selected track at index.
  playCollectionTrack(collection: { id: string; type: string }, items: Media[], index: number): Promise<void>;
  // Adds songs after the playing song (next) or after the songs already added.
  // With last they go behind everything as a part of what plays, so another choice replaces them.
  enqueue(items: Media[], next: boolean, last?: boolean): Promise<void>;
  command(path: string, body?: unknown, method?: string): Promise<void>;
  // The web engine's stream quality. A lossless player ignores it.
  setQuality?(quality: "high" | "standard"): Promise<void>;
  // True while the player plays Apple's lossless stream, whose quality Peel does not choose.
  readonly lossless?: boolean;
}

export function media(item: Record<string, any>, type = "songs"): Media {
  const resource = item.track ?? item;
  const attrs = resource.attributes ?? resource;
  return {
    id: String(resource.id), type: resource.type ?? type,
    name: attrs.name ?? "Untitled", artist: attrs.artistName ?? "", album: attrs.albumName ?? "",
    duration: (attrs.durationInMillis ?? attrs.durationMs ?? 0) / 1000,
    favourite: attrs.tags?.includes("favorited") ?? false,
    artwork: attrs.artwork?.url, releaseDate: attrs.releaseDate, trackCount: attrs.trackCount,
    prerelease: attrs.isPrerelease, genre: attrs.genreNames?.[0],
    ...attrs.genreNames?.length > 1 ? { genres: attrs.genreNames.filter((name: unknown) => name !== "Music") } : {},
    ...attrs.dateAdded ? { added: String(attrs.dateAdded) } : {},
    ...typeof attrs.inFavorites === "boolean" && /artists/.test(resource.type ?? type) ? { loved: attrs.inFavorites } : {},
    ...typeof attrs.canEdit === "boolean" ? { editable: attrs.canEdit } : {},
    catalogId: attrs.playParams?.catalogId ?? (/^\d+$/.test(String(resource.id)) ? String(resource.id) : undefined),
    ...attrs.isrc ? { isrc: String(attrs.isrc) } : {},
    ...attrs.playParams?.reportingId && attrs.playParams.reportingId !== attrs.playParams.catalogId ? { reportingId: String(attrs.playParams.reportingId) } : {},
  };
}

export const stopped: Playback = {
  state: "stopped", nowPlaying: null, time: { currentTime: 0, duration: 0 },
  volume: 0.5, repeatMode: "none", shuffleMode: false,
};

export function duration(seconds: number): string {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}
