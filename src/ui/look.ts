import { watch } from "node:fs";
import { access, mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { configDir, saveJson } from "../config";
import { actions, defaultKeys, describeAction, validKey, type Action } from "./keys";
import { iconNames, palettes, type Colour, type IconName, type Theme } from "./theme";

// interface.json: everything a listener, or an agent working for one, can change about how the
// terminal interface looks and answers keys. The table below is the only place an option is
// described. The defaults, the checks, the JSON schema and docs/interface.md all come from it.

type Problem = (path: string, text: string) => void;
interface Option<T> { fallback: T; about: string; json: object; read(value: unknown, path: string, problem: Problem): T }

const shown = (value: unknown) => { const text = JSON.stringify(value) ?? String(value); return text.length > 40 ? `${text.slice(0, 39)}…` : text; };
const option = <T>(fallback: T, about: string, json: object, valid: (value: unknown) => boolean, expected: string): Option<T> => ({
  fallback, about, json: { ...json, default: fallback },
  read: (value, path, problem) => { if (valid(value)) return value as T; problem(path, `${shown(value)} is not ${expected}`); return fallback; },
});
const oneOf = <const T extends string>(values: readonly T[], fallback: T, about: string) => option<T>(fallback, about, { enum: values }, value => values.includes(value as T), `one of ${values.join(", ")}`);
const flag = (fallback: boolean, about: string) => option<boolean>(fallback, about, { type: "boolean" }, value => typeof value === "boolean", "true or false");
const whole = (fallback: number, minimum: number, maximum: number, about: string) => option<number>(fallback, about, { type: "integer", minimum, maximum }, value => Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum, `a whole number from ${minimum} to ${maximum}`);
// One of some words, or a number for listeners who want it exact.
const wordOr = <const T extends string>(values: readonly T[], minimum: number, maximum: number, fallback: T, about: string) => option<T | number>(fallback, about, { anyOf: [{ enum: values }, { type: "integer", minimum, maximum }] },
  value => values.includes(value as T) || Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum, `${values.join(", ")} or a whole number from ${minimum} to ${maximum}`);
// An ordered choice of parts. Leaving one out hides it.
const some = <const T extends string>(values: readonly T[], fallback: T[], about: string): Option<T[]> => ({
  fallback, about, json: { type: "array", items: { enum: values }, uniqueItems: true, default: fallback },
  read(value, path, problem) {
    if (!Array.isArray(value)) { problem(path, `${shown(value)} is not a list`); return fallback; }
    return [...new Set(value)].filter((entry): entry is T => { const known = values.includes(entry); if (!known) problem(path, `${shown(entry)} is not one of ${values.join(", ")}`); return known; });
  },
});
// Named values of one kind, such as colours by their name. Names left out keep their usual value.
const named = <K extends string, V>(names: readonly K[], about: string, json: object, valid: (value: unknown) => boolean, expected: string): Option<Partial<Record<K, V>>> => ({
  fallback: {}, about, json: { type: "object", additionalProperties: false, properties: Object.fromEntries(names.map(name => [name, json])), default: {} },
  read(value, path, problem) {
    if (!value || typeof value !== "object" || Array.isArray(value)) { problem(path, `${shown(value)} is not an object`); return {}; }
    return Object.fromEntries(Object.entries(value).filter(([name, entry]) => {
      if (!names.includes(name as K)) { problem(`${path}.${name}`, `there is no such name. Known: ${names.join(", ")}`); return false; }
      if (!valid(entry)) { problem(`${path}.${name}`, `${shown(entry)} is not ${expected}`); return false; }
      return true;
    })) as Partial<Record<K, V>>;
  },
});

export const controls = ["shuffle", "previous", "rewind", "play", "forward", "next", "repeat"] as const;
export type ControlName = typeof controls[number];
export const columnNames = ["artist", "album", "genre", "year", "added", "songs", "time"] as const;
export type Column = typeof columnNames[number];

const options = {
  "": {
    theme: oneOf(Object.keys(palettes) as Theme[], "peel", "The colours everything starts from."),
    background: oneOf(["auto", "terminal", "theme"], "auto", "terminal keeps the terminal's own background, theme paints the theme's. auto paints it only when a light theme meets a dark terminal, or the other way round."),
    colours: named<Colour, string>(Object.keys(palettes.peel) as Colour[], "Single colours that replace the theme's.", { type: "string", pattern: "^#[0-9a-fA-F]{6}$" }, value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value), "a colour such as #89b4fa"),
    icons: oneOf(["auto", "nerd", "plain"], "auto", "nerd uses Nerd Font symbols, plain uses characters nearly every font has. auto picks plain only in terminals known to lack them."),
    symbols: named<IconName, string>(iconNames, "Single symbols that replace the icon set's, one cell wide each.", { type: "string", minLength: 1 }, value => typeof value === "string" && Bun.stringWidth(value) === 1, "one character that is one cell wide"),
    separator: option<string>(" · ", "What stands between names on one line, such as an artist and an album.", { type: "string", maxLength: 5 }, value => typeof value === "string" && value.length > 0 && Bun.stringWidth(value) <= 5 && !/[\u0000-\u001f\u007f-\u009f]/.test(value), "one to five characters"),
    corners: oneOf(["rounded", "single", "double", "heavy", "none"], "rounded", "The lines around panels and floating windows. none draws panels without lines. Floating windows keep theirs, so they stand out."),
  },
  layout: {
    start: oneOf(["home", "new", "favourites", "songs", "albums", "artists", "queue"], "home", "The page Peel opens with."),
    order: some(["search", "content", "player"], ["search", "content", "player"], "The parts from top to bottom. Put player first to have it at the top. A part left out is hidden, and the search field then shows while it is in use."),
    sidebar: oneOf(["left", "right", "tabs"], "left", "Where the library and the playlists are. tabs shows them in one row above the content, as narrow windows always do."),
    sidebarWidth: whole(24, 16, 48, "The sidebar's width in cells."),
    lyrics: oneOf(["right", "left"], "right", "The side of the content that lyrics open on."),
    lyricsWidth: wordOr(["auto"], 24, 120, "auto", "The width of the lyrics beside the content, in cells. auto takes 30% of the window, from 34 to 56 cells. The content keeps at least 45."),
    hints: flag(false, "Shows the keys for what has focus in a line at the bottom. The shortcut window (?) always lists them."),
  },
  player: {
    buttons: oneOf(["auto", "large", "medium", "small"], "auto", "large draws the playback buttons three rows tall, medium two, and small one. auto uses medium where the window has room."),
    song: wordOr(["auto", "wide", "row"], 15, 85, "auto", "The room for the song beside the large or medium buttons. auto keeps the buttons in the middle of the window. wide moves them to the right, so longer titles fit. row puts the song on rows above the buttons, across the whole player, where the window is high enough. A number is the song's share of the player in percent, as far as the buttons and the sound leave room."),
    controls: some(controls, ["shuffle", "previous", "play", "next", "repeat"], "The playback buttons, from left to right."),
    cover: flag(true, "Shows the playing song's cover."),
    quality: flag(true, "Shows the stream's quality, such as Lossless · 48 kHz."),
    volume: flag(true, "Shows the volume and its buttons. The mouse wheel and the keys work without them."),
  },
  lists: {
    albums: oneOf(["covers", "list"], "covers", "How Albums opens. The toggle-view key switches it."),
    artists: oneOf(["covers", "list"], "covers", "How Artists opens."),
    covers: oneOf(["auto", "small", "medium", "large"], "auto", "The size of covers. auto fills the panel best."),
    rows: oneOf(["auto", "one-line", "two-line"], "auto", "one-line lists songs as a table, two-line puts the artist under the title. auto uses a table where it fits."),
    songColumns: some(columnNames, ["artist", "album", "time"], "The columns after the title in song lists. The ones that do not fit are left out, the last ones first, but time and artist stay longest. A list also shows what it is filtered or sorted by."),
    widths: named<"title" | "artist" | "album" | "genre", number>(["title", "artist", "album", "genre"], "How the names in a table share its width. Usually title has 4 parts, artist and album 3, and genre 2.", { type: "integer", minimum: 1, maximum: 20 }, value => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 20, "a whole number from 1 to 20"),
    albumColumns: some(columnNames, ["artist", "genre", "year", "songs"], "The columns after the title when Albums is a list."),
  },
};

type Value<O> = O extends Option<infer T> ? T : never;
type Section<S> = { [K in keyof S]: Value<S[K]> };
export type Look = Section<typeof options[""]> & { layout: Section<typeof options.layout>; player: Section<typeof options.player>; lists: Section<typeof options.lists>; keys: Record<Action, string[]> };
// A change to a few options, in the file's own shape.
export type LookChange = Partial<Omit<Look, "layout" | "player" | "lists" | "keys">> & { layout?: Partial<Look["layout"]>; player?: Partial<Look["player"]>; lists?: Partial<Look["lists"]>; keys?: Partial<Look["keys"]> };

// Reads whatever the file holds. An option that is wrong keeps its default and adds a problem that
// names it, so one typing mistake never costs the listener the rest of their interface.
export function readLook(value: unknown): { look: Look; problems: string[] } {
  const problems: string[] = [], problem: Problem = (path, text) => problems.push(`${path}: ${text}`);
  const isObject = (entry: unknown): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry);
  if (!isObject(value)) { problems.push("The file is not a JSON object."); value = {}; }
  const file = value as Record<string, unknown>;
  const section = (table: Record<string, Option<unknown>>, from: Record<string, unknown>, path: string) =>
    Object.fromEntries(Object.entries(table).map(([name, entry]) => [name, from[name] === undefined ? structuredClone(entry.fallback) : entry.read(from[name], path + name, problem)]));
  const look = section(options[""], file, "") as unknown as Look;
  for (const name of ["layout", "player", "lists"] as const) {
    const from = file[name];
    if (from !== undefined && !isObject(from)) problem(name, `${shown(from)} is not an object`);
    const entries = isObject(from) ? from : {};
    for (const key of Object.keys(entries)) if (!(key in options[name])) problem(`${name}.${key}`, `there is no such option. Known: ${Object.keys(options[name]).join(", ")}`);
    Object.assign(look, { [name]: section(options[name], entries, `${name}.`) });
  }
  const keys = structuredClone(defaultKeys);
  if (file.keys !== undefined && !isObject(file.keys)) problem("keys", `${shown(file.keys)} is not an object`);
  for (const [action, wanted] of Object.entries(isObject(file.keys) ? file.keys : {})) {
    if (!(action in keys)) { problem(`keys.${action}`, "there is no such action. peel --interface lists them"); continue; }
    const list = typeof wanted === "string" ? [wanted] : wanted;
    if (!Array.isArray(list)) { problem(`keys.${action}`, `${shown(wanted)} is not a key or a list of keys`); continue; }
    keys[action as Action] = list.filter((key): key is string => { const valid = typeof key === "string" && validKey(key); if (!valid) problem(`keys.${action}`, `${shown(key)} is not a key such as q, ?, space, shift+e or ctrl+left`); return valid; });
  }
  look.keys = keys;
  const known = new Set(["$schema", "keys", ...Object.keys(options), ...Object.keys(options[""])]);
  for (const key of Object.keys(file)) if (!known.has(key)) problem(key, "there is no such option");
  return { look, problems };
}

export const defaultLook: Look = readLook({}).look;

export const lookFile = (dir = configDir) => join(dir, "interface.json");
interface Loaded { look: Look; problems: string[]; raw: Record<string, unknown>; broken?: boolean }

export async function loadLook(dir = configDir): Promise<Loaded> {
  let text: string;
  try { text = await readFile(lookFile(dir), "utf8"); }
  catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { look: structuredClone(defaultLook), raw: {}, problems: missing ? [] : [`Could not read interface.json: ${error instanceof Error ? error.message : String(error)}`], broken: !missing };
  }
  try {
    const raw = JSON.parse(text);
    return { ...readLook(raw), raw: raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {} };
  } catch (error) {
    return { look: structuredClone(defaultLook), raw: {}, problems: [`interface.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`], broken: true };
  }
}

// Editors complete and check the options with the schema.
const schema = "https://raw.githubusercontent.com/JR-4B3/Peel/main/docs/interface.schema.json";

// Creates interface.json with only its schema, so later defaults still reach the listener.
// Returns whether it was missing.
export async function createLookFile(dir = configDir) {
  try { await access(lookFile(dir)); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  await saveJson("interface.json", { $schema: schema }, dir);
  return true;
}

// Changes are saved one after another, so none of them reads the file before the last was written.
let saving: Promise<unknown> = Promise.resolve();
export function saveLook(change: LookChange, dir = configDir): Promise<void> {
  const saved = saving.then(() => writeChange(change, dir));
  saving = saved.catch(() => {});
  return saved;
}

// Saves a change made in Peel, such as another theme. The rest of the file stays as the listener
// wrote it. A file Peel cannot read is left alone.
async function writeChange(change: LookChange, dir: string) {
  const { raw, broken, problems } = await loadLook(dir);
  if (broken) throw new Error(`${problems[0]} Fix the file first.`);
  const next: Record<string, unknown> = { ...Object.keys(raw).length ? raw : { $schema: schema } };
  for (const [name, value] of Object.entries(change)) {
    const before = raw[name];
    next[name] = value && typeof value === "object" && !Array.isArray(value) ? { ...before && typeof before === "object" ? before : {}, ...value } : value;
  }
  // A file that is a link, as in many dotfiles folders, stays one. The file it points to changes.
  const target = await realpath(lookFile(dir)).catch(() => lookFile(dir));
  await saveJson(basename(target), next, dirname(target));
}

// Calls back after the file changed, however it was saved: editors often replace the file, so its
// folder is watched, not the file.
export async function watchLook(changed: () => void, dir = configDir): Promise<() => void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The file's own folder, and the one it points to when it is a link.
  const files = [...new Set([lookFile(dir), await realpath(lookFile(dir)).catch(() => lookFile(dir))])];
  const watchers = files.map(file => {
    const watcher = watch(dirname(file), (_, name) => { if (name && String(name) !== basename(file)) return; clearTimeout(timer); timer = setTimeout(changed, 120); });
    watcher.on("error", () => watcher.close());
    return watcher;
  });
  return () => { clearTimeout(timer); for (const watcher of watchers) watcher.close(); };
}

// The JSON schema, which gives editors completion and lets an agent check its own work.
export function lookSchema() {
  const object = (table: Record<string, Option<unknown>>) => Object.fromEntries(Object.entries(table).map(([name, entry]) => [name, { description: entry.about, ...entry.json }]));
  const key = { type: "string", description: "Such as q, ?, space, shift+e or ctrl+left" };
  return {
    $schema: "http://json-schema.org/draft-07/schema#", title: "Peel's interface.json", type: "object", additionalProperties: false,
    properties: {
      $schema: { type: "string" }, ...object(options[""]),
      ...Object.fromEntries((["layout", "player", "lists"] as const).map(name => [name, { type: "object", additionalProperties: false, properties: object(options[name]) }])),
      keys: { type: "object", additionalProperties: false, description: "The keys of each action. An empty list removes them.", properties: Object.fromEntries(actions.map(action => [action, { description: describeAction(action).label, anyOf: [key, { type: "array", items: key }], default: defaultKeys[action] }])) },
    },
  };
}

// The tables in docs/interface.md.
export function lookReference() {
  const cell = (value: unknown) => `\`${JSON.stringify(value)}\``.replaceAll("|", "\\|");
  const kind = (json: any): string => json.anyOf ? json.anyOf.map(kind).join(", or ") : json.enum ? json.enum.map((value: string) => `\`${value}\``).join(", ") : json.items?.enum ? `A list of ${json.items.enum.map((value: string) => `\`${value}\``).join(", ")}` : json.minimum !== undefined ? `${json.minimum} to ${json.maximum}` : json.type === "boolean" ? "`true`, `false`" : json.type === "object" ? Object.keys(json.properties).length > 5 ? "Names and values, see below" : `Values for ${Object.keys(json.properties).map(name => `\`${name}\``).join(", ")}` : "Text";
  const table = (prefix: string, section: Record<string, Option<unknown>>) => ["| Option | Values | Default | What it does |", "| --- | --- | --- | --- |", ...Object.entries(section).map(([name, entry]) => `| \`${prefix}${name}\` | ${kind(entry.json)} | ${cell(entry.fallback)} | ${entry.about} |`)].join("\n");
  const groups = [...new Set(actions.map(action => describeAction(action).group))];
  return [
    "### Style", table("", options[""]), "### Layout", table("layout.", options.layout), "### Player", table("player.", options.player), "### Lists", table("lists.", options.lists),
    "### Colours", `The names for \`colours\`: ${Object.keys(palettes.peel).map(name => `\`${name}\``).join(", ")}.`,
    "### Symbols", `The names for \`symbols\`: ${iconNames.map(name => `\`${name}\``).join(", ")}.`,
    "### Keys", ["| Action | What it does | Default keys |", "| --- | --- | --- |", ...groups.flatMap(group => actions.filter(action => describeAction(action).group === group).map(action => `| \`${action}\` | ${group}: ${describeAction(action).label.toLowerCase()} | ${defaultKeys[action].map(key => `\`${key}\``).join(", ")} |`))].join("\n"),
  ].join("\n\n");
}
