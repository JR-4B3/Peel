import type { Model } from "./model";
import type { CreditGroup, Media } from "./types";

// Everything that can be done with a song, album, playlist or artist, as a list any interface can
// show. Entries that this library or this item cannot do are left out.
export type MenuIcon = "play" | "next" | "queue" | "shuffle" | "heart" | "heartOutline" | "hidden" | "shown" | "playlist" | "done" | "album" | "artist" | "lyrics" | "quality" | "link" | "volumeUp" | "back" | "left" | "station" | "up" | "down" | "covers";
export interface MenuItem {
  id: string; label: string; icon: MenuIcon;
  // Starts a new group, set apart by a line.
  group?: boolean;
  // Entries of a second level, such as the playlists to add a song to.
  items?: MenuItem[];
  run?: () => unknown;
}

// What a menu needs from the interface that shows it.
export interface MenuHost {
  copy(text: string): void;
  // Undefined when lyrics cannot be shown.
  showLyrics?(): void;
  showCredits(song: Media, credits: CreditGroup[]): void;
  // Asks for a new playlist's name.
  nameList(done: (name: string) => void): void;
  // Runs after an entry opened another page.
  opened(): void;
}

const collection = (item: Media) => /albums|playlists/.test(item.type);

// place says where the item was chosen: in the queue, or in the player.
export function menuFor(model: Model, item: Media, host: MenuHost, place: { queued?: boolean; player?: boolean } = {}): MenuItem[] {
  const library = model.library, items: MenuItem[] = [];
  const artist = item.type.includes("artists"), album = item.type.includes("albums"), playlist = item.type.includes("playlists"), station = item.type === "stations", song = !artist && !album && !playlist && !station;
  const owned = item.type.startsWith("library-");
  const open = (work: Promise<unknown>) => { void work.then(() => host.opened()); };
  const group = (list: (MenuItem | false | undefined)[]) => {
    const shown = list.filter((entry): entry is MenuItem => !!entry);
    if (shown[0] && items.length) shown[0].group = true;
    items.push(...shown);
  };

  if (!song && !station && model.detail?.id !== item.id) group([{ id: "open", label: artist ? "Open the artist" : album ? "Open the album" : "Open the playlist", icon: artist ? "artist" : album ? "album" : "playlist", run: () => open(model.activate(item)) }]);
  if (!artist && !place.player) group([
    { id: "play", label: "Play", icon: "play", run: () => song || station ? model.activate(item) : model.playCollection(item) },
    collection(item) && { id: "shuffle", label: "Shuffle", icon: "shuffle", run: () => model.playCollection(item, true) },
    station ? undefined : !place.queued ? { id: "play-next", label: "Play next", icon: "next", run: () => model.enqueue(item, true) }
      : model.queuePlace(item) > 0 && { id: "play-next", label: "Play next", icon: "next", run: () => model.moveQueued(model.queuePlace(item), 0) },
    !station && !place.queued && { id: "queue", label: "Add to the queue", icon: "queue", run: () => model.enqueue(item, false) },
    place.queued && { id: "unqueue", label: "Remove from the queue", icon: "hidden", run: () => model.removeQueued(model.queuePlace(item)) },
  ]);

  const loved = place.player ? model.favourite : item.loved;
  group([
    song && (place.player || !!library.rate) && (loved
      ? { id: "favourite", label: "Remove from favourites", icon: "heart", run: () => place.player ? model.toggleFavourite() : model.rate(item, 0) }
      : { id: "favourite", label: "Favourite", icon: "heartOutline", run: () => place.player ? model.toggleFavourite() : model.rate(item, 1) }),
    album && model.detail?.id === item.id && { id: "favourite", label: model.albumFavourite ? "Remove from favourites" : "Favourite", icon: model.albumFavourite ? "heart" : "heartOutline", run: () => model.toggleAlbumFavourite() },
    item.type === "artists" && !!item.id && !!library.favouriteArtist && { id: "favourite", label: loved ? "Remove from favourites" : "Favourite", icon: loved ? "heart" : "heartOutline", run: () => model.favouriteArtist(item, !loved) },
    song && !!library.rate && !loved && { id: "less", label: "Suggest less like this", icon: "hidden", run: () => model.rate(item, -1) },
  ]);
  group([(song || artist) && !!library.stationOf && { id: "station", label: artist ? "Play the artist's station" : "Start a station", icon: "station", run: () => model.playStationOf(item) }]);
  group([
    !artist && !station && !owned && !!library.addToLibrary && !/^[il]\./.test(item.id) && { id: "library", label: "Add to your library", icon: "done", run: () => model.addToLibrary(item) },
    !artist && !station && !!library.addToPlaylist && { id: "playlist", label: "Add to a playlist", icon: "playlist", items: [
      ...library.createPlaylist ? [{ id: "new-playlist", label: "New playlist...", icon: "volumeUp" as const, run: () => host.nameList(name => void model.createPlaylist(name, item)) }] : [],
      ...model.editablePlaylists.filter(entry => entry.id !== item.id).map((entry, index): MenuItem => ({ id: `playlist:${entry.id}`, label: entry.name, icon: "playlist", group: index === 0, run: () => model.addToPlaylist(entry, item) })),
    ] },
  ]);
  group([
    song && !!library.albumOf && (place.player || !model.detail?.type.includes("albums")) && { id: "album", label: "Go to the album", icon: "album", run: () => open(model.openAlbumOf(item)) },
    !artist && !playlist && !station && !!item.artist && (place.player || !model.view.startsWith("artist:")) && { id: "artist", label: "Go to the artist", icon: "artist", run: () => open(model.openArtist(item)) },
  ]);
  group([
    song && !!host.showLyrics && playing(model, item) && { id: "lyrics", label: "Show the lyrics", icon: "lyrics", run: () => host.showLyrics!() },
    song && !!library.credits && { id: "credits", label: "Credits", icon: "quality", run: async () => { const credits = await model.creditsOf(item); if (credits) host.showCredits(item, credits); } },
    !!library.link && { id: "link", label: "Copy the link", icon: "link", run: async () => { const link = await model.linkTo(item); if (link) host.copy(link); } },
  ]);
  // The second level asks again, because Apple keeps no copy of what it removes.
  // Apple removes every copy of a song from a playlist, so the entry says so when there are more,
  // or when songs not loaded yet could hold one.
  const from = song && !place.queued && !place.player && item.id.startsWith("i.") ? model.openPlaylist : undefined;
  group([
    !!from && !!library.removeFromPlaylist && { id: "take-out", label: "Remove from this playlist", icon: "hidden", items: [{ id: "take-out-yes", label: `Remove ${model.more || model.items.filter(entry => entry.id === item.id).length > 1 ? "every copy" : "it"} from ${from.name}`, icon: "done", run: () => model.removeFromPlaylist(from, item) }] },
    owned && !artist && !item.favourite && item.editable !== false && !place.queued && !place.player && !!library.removeFromLibrary && { id: "remove", label: playlist ? "Delete the playlist" : "Remove from your library", icon: "hidden",
      items: [{ id: "remove-yes", label: playlist ? "Delete it for good" : album ? "Remove the album and its songs" : "Remove the song", icon: "done", run: () => model.removeFromLibrary(item) }] },
  ]);
  return items;
}

// Lyrics follow the playing song, so only its menu offers them.
function playing(model: Model, item: Media) {
  const song = model.playback.nowPlaying;
  return !!song && song.name === item.name && song.artistName === item.artist;
}
