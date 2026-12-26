import type { Model } from "../model";
import type { Column } from "./look";
import { colour, icon, joined } from "./theme";
import { duration, type Media } from "../types";
import { glyph, type Row, type Shelf } from "./widgets";

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function releaseDay(date?: string) {
  const [, month, day] = (date ?? "").split("-").map(Number);
  return month ? `${day} ${months[month - 1]}` : "";
}
// "2024-05-12T…" as "12 May 2024".
const day = (date?: string) => releaseDay(date?.slice(0, 10)) && `${releaseDay(date?.slice(0, 10))} ${date!.slice(0, 4)}`;
// The values of the asked fields that a line with the artist and the album does not have yet.
const details = (item: Media, asked: Column[]) => asked.map(column => column === "year" ? item.releaseDate?.slice(0, 4) : column === "genre" ? item.genres?.[0] ?? item.genre
  : column === "added" ? day(item.added) : column === "songs" && item.trackCount ? `${item.trackCount} ${item.trackCount === 1 ? "song" : "songs"}` : undefined);
const today = () => new Date().toISOString().slice(0, 10);
// Apple appends the release type to single and EP names. The shelf title already says it.
const release = (name: string) => name.replace(/ - (Single|EP)$/, "");

const kindOf = (item: Media) => item.type.includes("playlist") ? "Playlist" : item.type === "stations" ? "Station" : "";
const artistDetail = (item: Media) => [item.loved && icon.heart, item.genre].filter(Boolean).join(" ");

// The covers for the open view: one wrapping grid for Albums and Artists, an artist's shelves,
// the shelves of Home, or new releases. Each follows the filter. A library album also names what the albums are
// filtered or sorted by, on a line of its own.
export function shelves(model: Model, asked: Column[] = []): Shelf[] {
  if (model.display === "grid") {
    const kind = model.view === "artists" ? "artists" : "albums";
    return [{ id: kind, title: "", empty: model.loading ? `Loading your ${kind}...` : model.items.length ? `No ${kind} match the filter.` : `No ${kind} in your library yet.`,
      tiles: model.shown.map(item => ({ media: item, caption: item.name, detail: kind === "artists" ? artistDetail(item) : item.artist, note: kind === "albums" && joined(...details(item, asked)) || undefined })) }];
  }
  if (model.display === "sections") {
    const found = model.shelves.map(shelf => ({ ...shelf, items: model.matching(shelf.items) }));
    const shelves = found.filter(shelf => shelf.items.length).map(shelf => ({ id: shelf.id, title: shelf.title, empty: "",
      tiles: shelf.items.map(item => ({ media: item, caption: release(item.name),
        detail: item.type.includes("artists") ? artistDetail(item) : kindOf(item) ? kindOf(item) : shelf.id === "albums" || shelf.id === "appears-on-albums" ? item.artist : item.releaseDate?.slice(0, 4) ?? "" })) }));
    return shelves.length ? shelves : [{ id: "none", title: "", tiles: [], empty: model.loading ? "Loading albums..." : model.filtering ? "No albums match the filter." : model.view === "search" ? "No albums or artists found." : "No albums on Apple Music." }];
  }
  const none = (all: unknown[], text: string) => model.filtering && all.length ? "Nothing here matches the filter." : text;
  if (model.view === "home") {
    const chosen = model.homeShelves.filter(shelf => !shelf.hidden).map(shelf => ({ id: shelf.id, title: shelf.title, empty: "",
      tiles: model.matching(shelf.items).map(item => ({ media: item, caption: release(item.name), detail: item.artist || kindOf(item) })) }));
    // A shelf without music is left out, unless nothing else is there.
    const filled = chosen.filter(shelf => shelf.tiles.length), loading = Object.values(model.homeLoading).some(Boolean);
    return filled.length ? filled : [{ id: "none", title: "", tiles: [], empty: !chosen.length ? "Every shelf is hidden." : loading ? "Loading..." : none(model.homeShelves.flatMap(shelf => shelf.items), "Music you play appears here.") }];
  }
  const now = today();
  return [{ id: "releases", title: "From your favourite artists", empty: model.homeLoading.releases ? "Checking your favourite artists for new releases..." : none(model.home.releases, "No releases from your favourite artists in the last four months."),
    tiles: model.matching(model.home.releases).map(item => {
      const upcoming = (item.releaseDate ?? "") > now;
      return { media: item, caption: item.name, detail: item.artist, note: `${upcoming ? "Out " : ""}${releaseDay(item.releaseDate)}`, noteColour: upcoming ? colour.soon : undefined };
    }) }];
}

// One row per song, album, playlist, or artist in the open list, in the order shown. Rows of two
// lines name what the list is filtered or sorted by after the artist and the album.
export function songRows(model: Model, asked: Column[] = []): Row[] {
  const playing = model.playback.nowPlaying, shown = model.shown;
  const hearts = model.view !== "favourites" || model.preferences.heartsInFavourites;
  const digits = String(model.items.length).length;
  return shown.map((item, index) => {
    const active = !!playing && item.name === playing.name && item.artist === playing.artistName;
    const collection = item.type.includes("albums") || item.type.includes("playlists") || item.type.includes("artists");
    const columns = { artist: item.artist, album: item.album, year: item.releaseDate?.slice(0, 4), genre: item.genres?.[0] ?? item.genre, added: day(item.added), songs: item.trackCount ? String(item.trackCount) : undefined };
    return {
      id: String(index), key: item.id, active, media: item,
      lead: active ? icon.play : collection ? glyph(item) : String((shown === model.items ? index : model.position(item)) + 1).padStart(digits, " "),
      leadColour: active ? colour.accent : colour.faint,
      name: item.name, loved: item.loved && hearts, hearts: hearts && /songs|artists/.test(item.type), ...columns, right: item.duration ? duration(item.duration) : undefined,
      description: item.type.includes("artists") ? joined("Artist", item.genre)
        : joined(item.artist, collection ? (item.type.includes("playlist") ? "Playlist" : "Album") : item.album, ...details(item, asked)),
      activate: () => void model.activate(item),
    };
  });
}
