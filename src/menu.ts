import type { Model } from "./model";
import type { CreditGroup, Media } from "./types";

// Everything that can be done with a song, album, playlist or artist, as a list any interface can
// show. Entries that this library or this item cannot do are left out.
export type MenuIcon = "play" | "next" | "queue" | "shuffle" | "heart" | "heartOutline" | "hidden" | "shown" | "playlist" | "done" | "album" | "artist" | "lyrics" | "quality" | "link" | "volumeUp" | "back" | "left";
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

// place says where the item was chosen: its row in the queue, or the player.
export function menuFor(model: Model, item: Media, host: MenuHost, place: { queued?: number; player?: boolean } = {}): MenuItem[] {
  const library = model.library, items: MenuItem[] = [];
  const artist = item.type.includes("artists"), album = item.type.includes("albums"), playlist = item.type.includes("playlists"), song = !artist && !album && !playlist;
  const owned = item.type.startsWith("library-");
  const open = (work: Promise<unknown>) => { void work.then(() => host.opened()); };
  const group = (list: (MenuItem | false | undefined)[]) => {
    const shown = list.filter((entry): entry is MenuItem => !!entry);
    if (shown[0] && items.length) shown[0].group = true;
    items.push(...shown);
  };

  if (!song && model.detail?.id !== item.id) group([{ id: "open", label: artist ? "Open the artist" : album ? "Open the album" : "Open the playlist", icon: artist ? "artist" : album ? "album" : "playlist", run: () => open(model.activate(item)) }]);
  if (!artist && !place.player) group([
    { id: "play", label: "Play", icon: "play", run: () => song ? model.activate(item) : model.playCollection(item) },
    collection(item) && { id: "shuffle", label: "Shuffle", icon: "shuffle", run: () => model.playCollection(item, true) },
    place.queued === undefined ? { id: "play-next", label: "Play next", icon: "next", run: () => model.enqueue(item, true) }
      : place.queued > 0 && { id: "play-next", label: "Play next", icon: "next", run: () => model.moveQueued(place.queued!, 0) },
    place.queued === undefined && { id: "queue", label: "Add to the queue", icon: "queue", run: () => model.enqueue(item, false) },
    place.queued !== undefined && { id: "unqueue", label: "Remove from the queue", icon: "hidden", run: () => model.removeQueued(place.queued!) },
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
  group([
    !artist && !owned && !!library.addToLibrary && !/^[il]\./.test(item.id) && { id: "library", label: "Add to your library", icon: "done", run: () => model.addToLibrary(item) },
    !artist && !!library.addToPlaylist && { id: "playlist", label: "Add to a playlist", icon: "playlist", items: [
      ...library.createPlaylist ? [{ id: "new-playlist", label: "New playlist...", icon: "volumeUp" as const, run: () => host.nameList(name => void model.createPlaylist(name, item)) }] : [],
      ...model.editablePlaylists.filter(entry => entry.id !== item.id).map((entry, index): MenuItem => ({ id: `playlist:${entry.id}`, label: entry.name, icon: "playlist", group: index === 0, run: () => model.addToPlaylist(entry, item) })),
    ] },
  ]);
  group([
    song && !!library.albumOf && !model.detail?.type.includes("albums") && { id: "album", label: "Go to the album", icon: "album", run: () => open(model.openAlbumOf(item)) },
    !artist && !playlist && !!item.artist && !model.view.startsWith("artist:") && { id: "artist", label: "Go to the artist", icon: "artist", run: () => open(model.openArtist(item)) },
  ]);
  group([
    song && !!host.showLyrics && playing(model, item) && { id: "lyrics", label: "Show the lyrics", icon: "lyrics", run: () => host.showLyrics!() },
    song && !!library.credits && { id: "credits", label: "Credits", icon: "quality", run: async () => { const credits = await model.creditsOf(item); if (credits) host.showCredits(item, credits); } },
    !!library.link && { id: "link", label: "Copy the link", icon: "link", run: async () => { const link = await model.linkTo(item); if (link) host.copy(link); } },
  ]);
  return items;
}

// Lyrics follow the playing song, so only its menu offers them.
function playing(model: Model, item: Media) {
  const song = model.playback.nowPlaying;
  return !!song && song.name === item.name && song.artistName === item.artist;
}
