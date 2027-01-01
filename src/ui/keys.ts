import type { KeyEvent } from "@opentui/core";

// Every action a key can start, with its default keys and the words the shortcut window shows.
// interface.json can give any of them other keys. One key can serve several actions in different
// places: "e" queues a song in a list and edits the sidebar there.
const table = {
  "play-pause": ["Playback", "Play or pause", ["space", "ctrl+p"]],
  "next": ["Playback", "Next song", ["n"]],
  "previous": ["Playback", "Previous song", ["p"]],
  "seek-back": ["Playback", "Back 10 seconds", ["shift+left", "left"]],
  "seek-forward": ["Playback", "Forward 10 seconds", ["shift+right", "right"]],
  "volume-up": ["Playback", "Volume up", ["+", "="]],
  "volume-down": ["Playback", "Volume down", ["-"]],
  "shuffle": ["Playback", "Shuffle", ["s"]],
  "repeat": ["Playback", "Repeat", ["r"]],
  "favourite": ["Playback", "Favourite the playing song", ["f"]],
  "menu": ["Songs and albums", "Open the menu", ["m"]],
  "queue-last": ["Songs and albums", "Add to the queue", ["e"]],
  "queue-next": ["Songs and albums", "Play next", ["shift+e"]],
  "favourite-album": ["Songs and albums", "Favourite the open album or artist", ["l"]],
  "filter": ["Lists", "Filter this list", ["shift+f"]],
  "sort": ["Lists", "Change the order", ["o"]],
  "reverse": ["Lists", "Reverse the order", ["shift+o"]],
  "favourites-only": ["Lists", "Only favourites", ["*"]],
  "toggle-view": ["Lists", "Covers or list", ["v"]],
  "search": ["Go to", "Search Apple Music", ["/", "ctrl+f"]],
  "queue": ["Go to", "Queue", ["u"]],
  "devices": ["Go to", "Devices", ["d"]],
  "lyrics": ["Go to", "Lyrics", ["y"]],
  "cover": ["Go to", "Large cover", ["c"]],
  "help": ["Go to", "Shortcuts", ["?"]],
  "settings": ["Go to", "Settings", [","]],
  "quit": ["Go to", "Quit Peel", ["q"]],
  "up": ["Move", "Up", ["up", "k"]],
  "down": ["Move", "Down", ["down", "j"]],
  "page-up": ["Move", "One page up", ["pageup"]],
  "page-down": ["Move", "One page down", ["pagedown"]],
  "first": ["Move", "First row", ["home"]],
  "last": ["Move", "Last row", ["end"]],
  "open": ["Move", "Open or play", ["return"]],
  "back": ["Move", "Back", ["escape", "backspace"]],
  "previous-page": ["Move", "Page before this one", ["alt+left", "mouse-back"]],
  "next-page": ["Move", "Page you came back from", ["alt+right", "mouse-forward"]],
  "next-panel": ["Move", "Next panel", ["tab"]],
  "previous-panel": ["Move", "Previous panel", ["shift+tab"]],
  "queue-remove": ["In the queue", "Remove the song", ["x", "delete"]],
  "move-up": ["In the queue", "Move up", ["shift+up", "shift+k"]],
  "move-down": ["In the queue", "Move down", ["shift+down", "shift+j"]],
  "edit-sidebar": ["In the sidebar", "Arrange the sidebar", ["e"]],
  "arrange-home": ["On Home", "Choose what Home shows", ["shift+h"]],
  "lyrics-back": ["In the lyrics", "Previous line", ["h", "left"]],
  "lyrics-forward": ["In the lyrics", "Next line", ["l", "right"]],
} as const satisfies Record<string, readonly [string, string, readonly string[]]>;

export type Action = keyof typeof table;
export const actions = Object.keys(table) as Action[];
export const defaultKeys = Object.fromEntries(actions.map(action => [action, [...table[action][2]]])) as Record<Action, string[]>;
export const describeAction = (action: Action) => ({ group: table[action][0] as string, label: table[action][1] as string });

const named = new Set(["space", "return", "escape", "tab", "backspace", "delete", "insert", "up", "down", "left", "right", "home", "end", "pageup", "pagedown", "mouse-back", "mouse-forward", ...Array.from({ length: 12 }, (_, n) => `f${n + 1}`)]);
// Whether a key is written the way interface.json expects: "q", "?", "space", "shift+e", "ctrl+left".
export function validKey(key: string) {
  const match = key.match(/^(ctrl\+)?(alt\+)?(shift\+)?(.+)$/);
  return !!match && (named.has(match[4]!) || [...match[4]!].length === 1 && !/[A-Z\s]/.test(match[4]!));
}

const symbols: Record<string, string> = { space: "Space", return: "⏎", escape: "Esc", tab: "Tab", backspace: "⌫", delete: "Del", up: "↑", down: "↓", left: "←", right: "→", pageup: "PgUp", pagedown: "PgDn", home: "Home", end: "End", "mouse-back": "Mouse back", "mouse-forward": "Mouse forward" };
export function showKey(key: string) {
  const parts = key === "+" ? ["+"] : key.split(/\+(?=.)/), name = parts.pop()!;
  const shift = parts.includes("shift"), letter = [...name].length === 1;
  return `${parts.includes("ctrl") ? "Ctrl+" : ""}${parts.includes("alt") ? "Alt+" : ""}${shift ? "⇧" : ""}${symbols[name] ?? (letter && (shift || parts.length) ? name.toUpperCase() : name)}`;
}

export class Keys {
  private bound = new Map<string, Set<Action>>();
  constructor(private map: Record<Action, string[]> = defaultKeys) {
    for (const action of actions) for (const key of map[action]) this.bound.set(key, (this.bound.get(key) ?? new Set()).add(action));
  }

  // The actions a key press can mean. A symbol counts as itself however it is typed: "?" is Shift+/
  // on one keyboard and a key of its own on another.
  match(event: KeyEvent): Set<Action> {
    const prefix = `${event.ctrl ? "ctrl+" : ""}${event.meta ? "alt+" : ""}`;
    const chords = [`${prefix}${event.shift ? "shift+" : ""}${event.name}`];
    if (!prefix && event.sequence?.length === 1 && /[^\w\s]/.test(event.sequence)) chords.push(event.sequence);
    return new Set(chords.flatMap(chord => [...this.bound.get(chord) ?? []]));
  }

  // The first key of an action as the interface shows it, or nothing when the listener removed it.
  label(action: Action) { const key = this.map[action][0]; return key ? showKey(key) : ""; }
  labels(action: Action) { return this.map[action].map(showKey).join("  "); }
}
