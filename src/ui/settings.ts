import { textSizes } from "../config";
import { formatBytes } from "../memory";
import type { Model } from "../model";
import { shortVersion } from "../update";
import type { Look, LookChange } from "./look";
import { palettes, colour, icon, type Theme } from "./theme";
import type { Row } from "./widgets";

// What the settings rows need from the interface. forgetAsked is when Enter was first pressed on
// "Forget paired devices", which asks for a second press.
export interface SettingsContext {
  model: Model; openDevices: () => void; forgetAsked: number;
  look: Look;
  // Saves a change to interface.json and shows it at once. Undefined where the file is not in use.
  changeLook?: (change: LookChange) => void;
  // Shows every value of a setting to choose from.
  choose: (title: string, values: { label: string; detail?: string; active: boolean; run: () => void }[]) => void;
  openShortcuts: () => void;
  // Shows the shelves of Home to choose from and to put in order.
  arrangeHome: () => void;
  // Where interface.json is, and what is wrong in it.
  file?: string; problems: string[]; openFile: () => void;
}

const names: Record<Theme, string> = { peel: "Peel", mocha: "Catppuccin Mocha", latte: "Catppuccin Latte", nord: "Nord", gruvbox: "Gruvbox", "tokyo-night": "Tokyo Night", "rose-pine": "Rosé Pine", apple: "Apple Music" };

// The settings page: one row per setting, grouped, its value on the right. Enter changes it.
export function settingsRows(settings: SettingsContext): Row[] {
  const model = settings.model, preferences = model.preferences, update = model.update;
  const lossless = !!model.player.lossless;
  const high = preferences.quality === "high", stable = preferences.channel === "stable";
  const hearts = preferences.heartsInFavourites;
  const heading = (name: string): Row => ({ id: `heading:${name}`, heading: true, name: name.toUpperCase(), activate: () => {} });
  const say = (text: string) => { model.status = text; model.changed(); };

  const rows: Row[] = [
    heading("Playback"),
    model.hiresReady && !lossless ? {
      id: "quality", lead: icon.quality, name: "Audio quality", right: "Restart for Hi-Res Lossless",
      description: "Hi-res is set up. Peel restarts into it, and the music stops.",
      activate: () => model.switchToHires(),
    } : {
      id: "quality", lead: icon.quality, name: "Audio quality",
      right: lossless ? "Hi-Res Lossless" : high ? "High  256 kbps" : "Standard  64 kbps",
      description: lossless ? "ALAC up to 24-bit/192 kHz. Apple Music's Android app chooses the quality."
        : "AAC from Apple. On Linux, peel --hires setup adds Hi-Res Lossless.",
      activate: () => {
        if (lossless) return say("Hi-res plays lossless. Apple Music's Android app chooses the quality.");
        void model.setPreference({ quality: high ? "standard" : "high" }, `Audio quality: ${high ? "Standard, 64 kbps" : "High, 256 kbps"}`);
      },
    },
    {
      id: "hearts", lead: icon.heart, leadColour: colour.heart, name: "Hearts in Favourite Songs", right: hearts ? "Shown" : "Hidden",
      description: "Every song there is a favourite, so the hearts are off by default.",
      activate: () => void model.setPreference({ heartsInFavourites: !hearts }, `Hearts in Favourite Songs: ${hearts ? "hidden" : "shown"}`),
    },
  ];

  const shelves = model.homeShelves, visible = shelves.filter(shelf => !shelf.hidden).length;
  rows.push(heading("Home"), { id: "home", lead: icon.home, name: "What Home shows", right: `${visible} of ${shelves.length} shelves`, description: "Which shelves Home has, and their order.", activate: () => settings.arrangeHome() });

  const look = settings.look, change = settings.changeLook;
  if (change) {
    // A row that opens its values. labels name each value of the option.
    const pick = <T extends string>(id: string, lead: string, name: string, description: string, current: T, labels: Record<T, string>, set: (value: T) => LookChange): Row => ({
      id, lead, name, description, right: labels[current],
      activate: () => settings.choose(name, (Object.keys(labels) as T[]).map(value => ({ label: labels[value], active: value === current, run: () => { if (value !== current) change(set(value)); } }))),
    });
    rows.push(
      heading("Look"),
      pick("theme", icon.palette, "Theme", "The colours of the whole interface.", look.theme, Object.fromEntries((Object.keys(palettes) as Theme[]).map(theme => [theme, names[theme]])) as Record<Theme, string>, theme => ({ theme })),
      pick("buttons", icon.play, "Playback buttons", "Automatic uses medium ones where the window has room.", look.player.buttons, { auto: "Automatic", large: "Large", medium: "Medium", small: "Small" }, buttons => ({ player: { buttons } })),
      pick("song", icon.songs, "Room for the song", "More room shows longer titles and moves the playback buttons to the right.", look.player.song as "auto" | "wide" | "row", { auto: "Automatic", wide: "More room", row: "Its own rows", ...typeof look.player.song === "number" && { [look.player.song]: `${look.player.song}%` } }, song => ({ player: { song } })),
      pick("albums", icon.album, "Albums", "How your albums open. The button beside the filter switches it too.", look.lists.albums, { covers: "Covers", list: "List" }, albums => ({ lists: { albums } })),
      pick("artists", icon.artist, "Artists", "How your artists open.", look.lists.artists, { covers: "Covers", list: "List" }, artists => ({ lists: { artists } })),
      pick("covers", icon.covers, "Cover size", "Automatic fills the panel best.", look.lists.covers, { auto: "Automatic", small: "Small", medium: "Medium", large: "Large" }, covers => ({ lists: { covers } })),
      pick("sidebar", icon.playlist, "Sidebar", "Where the library and the playlists are.", look.layout.sidebar, { left: "Left", right: "Right", tabs: "Tabs above the content" }, sidebar => ({ layout: { sidebar } })),
      pick("icons", icon.heartOutline, "Icons", "Plain ones work in every font. Automatic knows the terminals that need them.", look.icons, { auto: "Automatic", nerd: "Nerd Font", plain: "Plain" }, icons => ({ icons })),
      { id: "hints", lead: icon.keys, name: "Keys at the bottom", right: look.layout.hints ? "Shown" : "Hidden", description: "One line with the keys for what has focus.", activate: () => change({ layout: { hints: !look.layout.hints } }) },
      { id: "interface", lead: icon.file, leadColour: settings.problems.length ? colour.soon : undefined, name: "Everything else", right: settings.problems.length ? `${settings.problems.length} to fix` : "interface.json",
        description: settings.problems[0] ?? "Colours, layout, columns and keys, in one file. Enter copies its path.", activate: () => settings.openFile() },
    );
  }
  rows.push({ id: "shortcuts", lead: icon.keys, name: "Shortcuts", right: "", description: "Every key and what it does.", activate: () => settings.openShortcuts() });

  rows.push(heading("Updates"),
    {
      id: "channel", lead: icon.update, name: "Updates", right: stable ? "Stable" : "Nightly",
      description: stable ? "Tested releases." : "Each night's build with the newest features. It can break.",
      activate: () => void model.setPreference({ channel: stable ? "nightly" : "stable" },
        stable ? "Updates: Nightly. Peel checks for the newest nightly build now." : "Updates: Stable. Peel checks for the newest stable release now."),
    },
    update.ready ? {
      id: "update", lead: icon.update, name: update.older ? "Restart to switch" : "Restart to update", right: shortVersion(update.ready),
      description: update.newHires && model.playsLocally() ? "The music stops and the queue clears, since hi-res restarts too."
        : update.newEngine && model.playsLocally() ? "The music stops and the queue clears, since the engine restarts too."
        : "Restarts Peel here. The music keeps playing and the queue stays.",
      activate: () => model.onRestart(),
    } : {
      id: "update", lead: icon.update, name: "Check for updates", right: update.checking ? "Checking..." : update.version ? shortVersion(update.version) : "",
      description: update.message || "Peel checks every six hours and installs updates by itself.",
      activate: () => { if (!update.checking) model.onCheckUpdate(); },
    });

  const devices: Row[] = [];
  if (model.onPlayOn) {
    const paired = model.devices.filter(device => device.paired && !device.self);
    devices.push({
      id: "devices", lead: icon.devices, name: "Devices", right: paired.length ? `${paired.filter(device => device.online).length} of ${paired.length} online` : "None paired",
      description: "Peels on this network. Choose which one plays, or pair another.",
      activate: () => settings.openDevices(),
    });
    if (paired.length) devices.push({
      id: "forget-devices", lead: icon.link, name: "Forget paired devices", right: Date.now() - settings.forgetAsked < 5000 ? "Press Enter again" : "",
      description: "This computer leaves its device group. Pair again to control the others.",
      activate: () => {
        if (Date.now() - settings.forgetAsked > 5000) { settings.forgetAsked = Date.now(); return say("Press Enter again to forget every paired device on this computer."); }
        settings.forgetAsked = 0;
        void model.onForgetDevices?.().then(() => say("Forgot the paired devices. Pair again from the devices popup."), error => model.fail(error));
      },
    });
  }
  if (model.onOutput && model.outputTargets.length) devices.push({
    id: "output", lead: icon.console, name: "Control over SSH", right: preferences.remote ?? "Off",
    description: "Controls the player of an SSH host. peel --remote <ssh-host> adds one.",
    activate: () => {
      const targets = [undefined, ...model.outputTargets];
      void model.selectOutput(targets[(targets.indexOf(preferences.remote) + 1) % targets.length]);
    },
  });
  if (devices.length) rows.push(heading("Devices"), ...devices);

  const computer: Row[] = [];
  // Peel's menu entry opens Ghostty on Linux and macOS. Windows opens Windows Terminal.
  if (process.platform !== "win32") computer.push({
    id: "text-size", lead: icon.textSize, name: "Text size", right: preferences.textSize ? `${preferences.textSize} pt` : "Ghostty's",
    description: "Ghostty's font size the next time Peel opens from its menu entry.",
    activate: () => {
      const next = textSizes[(textSizes.indexOf(preferences.textSize) + 1) % textSizes.length]!;
      void model.setPreference({ textSize: next }, next ? `Text size: ${next} pt, the next time Peel opens from its menu entry` : "Text size: Ghostty's own");
    },
  });
  if (model.memory) {
    const parts = model.memory.parts.map(part => `${part.name} ${formatBytes(part.bytes)}`).join(", ");
    computer.push({
      id: "memory", lead: icon.memory, name: "Memory", right: formatBytes(model.memory.total),
      description: `${parts[0]!.toUpperCase()}${parts.slice(1)}.`,
      activate: () => {},
    });
  }
  if (computer.length) rows.push(heading("This computer"), ...computer);
  return rows.map(row => ({ ...row, key: row.id }));
}
