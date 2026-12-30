// Every colour, symbol and separator the terminal interface draws. applyStyle fills them in from
// the listener's interface.json (look.ts) before the interface is built, so nothing else in
// src/ui names a colour.
export const palettes = {
  peel: { text: "#cdd6f4", background: "#11111b", muted: "#9399b2", faint: "#6c7086", accent: "#89b4fa", ink: "#11111b", selected: "#243f75", surface: "#181825", field: "#313244", line: "#313244", heart: "#ff729a", playing: "#a6e3a1", soon: "#fffaa5" },
  mocha: { text: "#cdd6f4", background: "#1e1e2e", muted: "#a6adc8", faint: "#6c7086", accent: "#cba6f7", ink: "#11111b", selected: "#45475a", surface: "#181825", field: "#313244", line: "#313244", heart: "#f38ba8", playing: "#a6e3a1", soon: "#f9e2af" },
  latte: { text: "#4c4f69", background: "#eff1f5", muted: "#6c6f85", faint: "#9ca0b0", accent: "#1e66f5", ink: "#eff1f5", selected: "#bcd0fb", surface: "#e6e9ef", field: "#dce0e8", line: "#ccd0da", heart: "#d20f39", playing: "#40a02b", soon: "#df8e1d" },
  nord: { text: "#eceff4", background: "#2e3440", muted: "#a5b0c5", faint: "#66738c", accent: "#88c0d0", ink: "#2e3440", selected: "#434c5e", surface: "#2e3440", field: "#3b4252", line: "#3b4252", heart: "#d08770", playing: "#a3be8c", soon: "#ebcb8b" },
  gruvbox: { text: "#ebdbb2", background: "#1d2021", muted: "#bdae93", faint: "#7c6f64", accent: "#fabd2f", ink: "#282828", selected: "#504945", surface: "#282828", field: "#3c3836", line: "#3c3836", heart: "#fb4934", playing: "#b8bb26", soon: "#fe8019" },
  "tokyo-night": { text: "#c0caf5", background: "#1a1b26", muted: "#9aa5ce", faint: "#565f89", accent: "#7aa2f7", ink: "#16161e", selected: "#2f3f6b", surface: "#16161e", field: "#292e42", line: "#292e42", heart: "#f7768e", playing: "#9ece6a", soon: "#e0af68" },
  "rose-pine": { text: "#e0def4", background: "#191724", muted: "#a8a3c4", faint: "#6e6a86", accent: "#c4a7e7", ink: "#191724", selected: "#403d52", surface: "#1f1d2e", field: "#26233a", line: "#26233a", heart: "#eb6f92", playing: "#9ccfd8", soon: "#f6c177" },
  apple: { text: "#f5f5f7", background: "#000000", muted: "#a1a1a6", faint: "#6e6e73", accent: "#fa586a", ink: "#ffffff", selected: "#3d2227", surface: "#1c1c1e", field: "#2c2c2e", line: "#2c2c2e", heart: "#fa586a", playing: "#30d158", soon: "#ffd60a" },
} as const;
export type Theme = keyof typeof palettes;
export type Colour = keyof typeof palettes.peel;
export type Palette = Record<Colour, string>;

// text, muted and faint are three strengths of writing. accent marks what plays, has focus or is
// on, and ink is drawn on top of it. selected fills the chosen row, surface a cover still loading,
// and field the search bar, tags and hovered buttons. line is the rule above the player. playing
// is the dot beside the device that plays, and soon a release that is not out yet. background is
// used only when paper.fill is set. Otherwise the terminal's own shows, with its translucency.
export const colour: Palette = { ...palettes.peel };
export const paper: { fill?: string } = {};

// Material Design glyphs from Nerd Fonts. Ghostty, kitty and WezTerm have them built in.
const nerd = {
  home: "\u{F02DC}",
  heart: "\u{F02D1}",
  heartOutline: "\u{F02D5}",
  playlist: "\u{F0CB8}",
  songs: "\u{F0387}",
  album: "\u{F0025}",
  artist: "\u{F0803}",
  queue: "\u{F0411}",
  search: "\u{F0349}",
  play: "\u{F040A}",
  pause: "\u{F03E4}",
  previous: "\u{F04AE}",
  next: "\u{F04AD}",
  shuffle: "\u{F049D}",
  shuffleOff: "\u{F049E}",
  repeat: "\u{F0456}",
  repeatOff: "\u{F0457}",
  repeatOne: "\u{F0458}",
  volumeDown: "\u{F075E}",
  volumeUp: "\u{F075D}",
  back: "\u{F004D}",
  hidden: "\u{F0209}",
  shown: "\u{F0208}",
  edit: "\u{F03EB}",
  done: "\u{F012C}",
  filter: "\u{F0232}",
  sort: "\u{F04BA}",
  left: "\u{F0141}",
  right: "\u{F0142}",
  lyrics: "\u{F036C}",
  settings: "\u{F0493}",
  quality: "\u{F062E}",
  update: "\u{F06B0}",
  devices: "\u{F0FB0}",
  speaker: "\u{F04C3}",
  laptop: "\u{F0322}",
  link: "\u{F0337}",
  console: "\u{F018D}",
  memory: "\u{F035B}",
  textSize: "\u{F0254}",
  // Powerline's half circles. A filled field between them reads as a rounded tag.
  capLeft: "\u{E0B6}",
  capRight: "\u{E0B4}",
  more: "\u{F01D8}",
  check: "\u{F012C}",
  rewind: "\u{F045F}",
  forward: "\u{F0211}",
  covers: "\u{F0570}",
  list: "\u{F0279}",
  palette: "\u{F03D8}",
  keys: "\u{F030C}",
  file: "\u{F0219}",
  station: "\u{F0439}",
  up: "\u{F005D}",
  down: "\u{F0045}",
  // The lines of the progress and the volume: what is done, and the rest.
  bar: "━",
  barRest: "━",
};
export type IconName = keyof typeof nerd;

// The same symbols from characters nearly every font has, each one cell wide.
const plain: Record<IconName, string> = {
  home: "⌂", heart: "♥", heartOutline: "♡", playlist: "≡", songs: "♪", album: "◉", artist: "○", queue: "≡", search: "›", play: "▶", pause: "‖",
  previous: "«", next: "»", shuffle: "⇄", shuffleOff: "⇄", repeat: "↻", repeatOff: "↻", repeatOne: "1", volumeDown: "−", volumeUp: "+", back: "←",
  hidden: "○", shown: "●", edit: "~", done: "✓", filter: "▽", sort: "↕", left: "‹", right: "›", lyrics: "♫", settings: "*", quality: "≈", update: "↓",
  devices: "▭", speaker: "♪", laptop: "▭", link: "+", console: "$", memory: "▦", textSize: "A", capLeft: "▐", capRight: "▌", more: "⋯", check: "✓",
  rewind: "‹", forward: "›", covers: "▦", list: "≡", palette: "◐", keys: "#", file: "▤", station: "◎", up: "↑", down: "↓", bar: "━", barRest: "━",
};
export const icon: Record<IconName, string> = { ...nerd };
export const iconNames = Object.keys(nerd) as IconName[];

// The macOS Terminal and the Linux console draw boxes instead of Nerd Font symbols.
const knownPlain = () => process.env.TERM_PROGRAM === "Apple_Terminal" || process.env.TERM === "linux";

// What stands between names on one line, such as an artist and an album.
export const text = { separator: " · " };
export const joined = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join(text.separator);

// Corners and lines. style is for floating windows, and panel has the lines of the page's panels,
// which can be blank. A blank line keeps its cells, so titles and sizes stay the same.
const blank = { topLeft: " ", topRight: " ", bottomLeft: " ", bottomRight: " ", horizontal: " ", vertical: " ", topT: " ", bottomT: " ", leftT: " ", rightT: " ", cross: " " };
type Lines = "rounded" | "single" | "double" | "heavy";
export const border: { style: Lines; panel: { borderStyle: Lines; customBorderChars?: typeof blank } } = { style: "rounded", panel: { borderStyle: "rounded" } };

export interface Style { theme: Theme; colours: Partial<Palette>; icons: "auto" | "nerd" | "plain"; symbols: Partial<Record<IconName, string>>; separator: string; corners: Lines | "none"; background: "auto" | "terminal" | "theme" }

const light = (hex: string) => { const [r, g, b] = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number]; return r * 0.299 + g * 0.587 + b * 0.114 > 140; };

// terminal says whether the terminal itself is dark or light, where it is known. A light theme in
// a dark terminal, or the other way round, brings its own background, or nobody could read it.
export function applyStyle(style: Style, terminal?: "dark" | "light" | null) {
  Object.assign(colour, palettes[style.theme], style.colours);
  Object.assign(icon, style.icons === "plain" || style.icons === "auto" && knownPlain() ? plain : nerd, style.symbols);
  text.separator = style.separator;
  border.style = style.corners === "none" ? "rounded" : style.corners;
  border.panel = { borderStyle: border.style, ...style.corners === "none" && { customBorderChars: blank } };
  paper.fill = style.background === "theme" || style.background === "auto" && light(colour.background) !== (terminal === "light") ? colour.background : undefined;
}
