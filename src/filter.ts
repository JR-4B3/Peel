import type { Media } from "./types";

// The filter's language, shared by every list. Text holds plain words, which match the title,
// artist, or album, and fields: "year 2017-2020", "artist kanye west", "genre jazz", "length <3:00".
// A field reads until the next field starts. Quotes keep words together: artist "Frank Ocean".
export type Field = "title" | "artist" | "album" | "genre" | "year" | "added" | "length" | "songs" | "favourite";
type TextField = "title" | "artist" | "album" | "genre";

interface FieldInfo { names: string[]; kind: "text" | "range" | "flag"; example: string }
export const fields: Record<Field, FieldInfo> = {
  artist: { names: ["artist"], kind: "text", example: "artist kanye west" },
  album: { names: ["album"], kind: "text", example: "album graduation" },
  title: { names: ["title"], kind: "text", example: "title intro" },
  genre: { names: ["genre"], kind: "text", example: "genre jazz" },
  year: { names: ["year"], kind: "range", example: "year 2017-2020, 90s, >2018" },
  added: { names: ["added"], kind: "range", example: "added 2024" },
  length: { names: ["length"], kind: "range", example: "length <3:00" },
  songs: { names: ["songs"], kind: "range", example: "songs >10" },
  favourite: { names: ["favourites", "favourite"], kind: "flag", example: "only favourites" },
};
const byName = new Map(Object.entries(fields).flatMap(([field, info]) => info.names.map(name => [name, field as Field] as const)));

export type Condition =
  | { kind: "text"; field?: TextField; text: string }
  // Both ends count. A year, a number of songs, or seconds.
  | { kind: "range"; field: "year" | "added" | "length" | "songs"; from: number; to: number }
  // A bare number such as 1999: the release year, or part of a name.
  | { kind: "either"; year: number }
  | { kind: "favourite" };

// pending is a field that was named and has no value yet. The filter waits for one.
export interface Parsed { conditions: Condition[]; pending?: Field }

// Case and accents do not matter: "beyonce" finds "Beyoncé".
export const fold = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

const open = 1e9;
interface Token { text: string; quoted: boolean; start: number; end: number }
function tokens(text: string): Token[] {
  const found: Token[] = [];
  for (const match of text.matchAll(/"([^"]*)"?|[^\s"]+/g)) {
    const quoted = match[0].startsWith('"'), start = match.index, end = start + match[0].length;
    // "year:2017" is the same as "year 2017".
    const colon = quoted ? undefined : match[0].match(/^([a-z]+):(.*)$/i);
    if (colon && byName.has(colon[1]!.toLowerCase())) {
      found.push({ text: colon[1]!, quoted: false, start, end: start + colon[1]!.length + 1 });
      if (colon[2]) found.push({ text: colon[2], quoted: false, start: start + colon[1]!.length + 1, end });
    } else found.push({ text: quoted ? match[1]! : match[0], quoted, start, end });
  }
  return found;
}

// Years: 2017, 2017-2020, 2017-20, -2020, >2018, <=2020, 2018+, 90s, 1990s. A range still being
// typed ("2017-", "2017-2") starts at its first year. bare is a single year without a sign.
function years(text: string): { from: number; to: number; bare?: boolean } | undefined {
  let match: RegExpMatchArray | null;
  if (/^\d{4}$/.test(text)) return { from: +text, to: +text, bare: true };
  if ((match = text.match(/^(\d{4})-(\d{0,4})$/))) {
    const from = +match[1]!, end = match[2]!;
    const to = end.length === 4 ? +end : end.length === 2 && +end >= from % 100 ? Math.floor(from / 100) * 100 + +end : open;
    return { from: Math.min(from, to), to: Math.max(from, to) };
  }
  if ((match = text.match(/^-(\d{4})$/))) return { from: 1, to: +match[1]! };
  if ((match = text.match(/^>(=?)(\d{4})$/))) return { from: +match[2]! + (match[1] ? 0 : 1), to: open };
  if ((match = text.match(/^<(=?)(\d{4})$/))) return { from: 1, to: +match[2]! - (match[1] ? 0 : 1) };
  if ((match = text.match(/^(\d{4})\+$/))) return { from: +match[1]!, to: open };
  if ((match = text.match(/^(\d{2}|\d{4})s$/i))) {
    const start = match[1]!.length === 4 ? +match[1]! : (+match[1]! < 30 ? 2000 : 1900) + +match[1]!;
    return { from: start, to: start + 9 };
  }
}

// Numbers with the same signs. A length counts in minutes: 3 is 3:00 to 3:59, and 3:30 is itself.
function amounts(text: string, length: boolean): { from: number; to: number } | undefined {
  const one = (value: string) => {
    const match = value.match(length ? /^(\d{1,3})(?::([0-5]\d))?$/ : /^(\d{1,4})$/);
    if (!match) return undefined;
    if (!length) return { from: +match[1]!, to: +match[1]! };
    const seconds = +match[1]! * 60 + +(match[2] ?? 0);
    return { from: seconds, to: match[2] ? seconds : seconds + 59 };
  };
  let match: RegExpMatchArray | null, at: ReturnType<typeof one>;
  if ((at = one(text))) return at;
  if ((match = text.match(/^([\d:]+)-([\d:]*)$/)) && (at = one(match[1]!))) return { from: at.from, to: match[2] ? one(match[2])?.to ?? open : open };
  if ((match = text.match(/^([\d:]+)\+$/)) && (at = one(match[1]!))) return { from: at.from, to: open };
  if ((match = text.match(/^([<>])(=?)([\d:]+)$/)) && (at = one(match[3]!))) {
    return match[1] === ">" ? { from: match[2] ? at.from : length ? at.from + 1 : at.to + 1, to: open } : { from: 0, to: match[2] ? at.to : at.from - 1 };
  }
}

const joinRanges = (text: string) => text.replace(/(\d)\s*(?:–|\.\.)\s*(?=\d)/g, "$1-").replace(/(^|\s)(\d{4})\s+-\s*(?=\d{2,4}(?:\s|$))/g, "$1$2-").replace(/(^|\s)(\d{4})-\s+(?=\d{4}(?:\s|$))/g, "$1$2-");

export function parseFilter(text: string): Parsed {
  const conditions: Condition[] = [];
  let field: Field | undefined, value: string[] = [], pending: Field | undefined;
  const close = () => {
    if (field && fields[field].kind === "text" && value.length) conditions.push({ kind: "text", field: field as TextField, text: value.join(" ") });
    field = undefined; value = [];
  };
  const list = tokens(joinRanges(text));
  list.forEach((token, index) => {
    const named = token.quoted ? undefined : byName.get(token.text.toLowerCase());
    const next = list[index + 1];
    pending = undefined;
    if (named) {
      const kind = fields[named].kind;
      if (kind === "flag") { close(); conditions.push({ kind: "favourite" }); return; }
      // "year" counts as a field before a year, or at the end while its value is still to come.
      // "a good year for" stays plain text.
      if (kind === "range" && next && !(named === "year" || named === "added" ? years(next.text) : amounts(next.text, named === "length"))) {
        if (!/^[<>-]?=?[\d:]*-?[\d:]*$/.test(next.text)) { plain(token); return; }
      }
      close(); field = named;
      if (!next) pending = named;
      return;
    }
    if (field && fields[field].kind === "range") {
      const at = field as "year" | "added" | "length" | "songs";
      const range = at === "year" || at === "added" ? years(token.text) : amounts(token.text, at === "length");
      field = undefined;
      if (range) conditions.push({ kind: "range", field: at, from: range.from, to: range.to });
      // The start of a year, such as "20", waits for the rest.
      else pending = at;
      return;
    }
    const range = token.quoted ? undefined : years(token.text);
    if (range && !range.bare) { close(); conditions.push({ kind: "range", field: "year", from: range.from, to: range.to }); return; }
    plain(token);
  });
  function plain(token: Token) {
    if (!token.text) return;
    if (field) value.push(token.text);
    else if (!token.quoted && /^\d{4}$/.test(token.text)) conditions.push({ kind: "either", year: +token.text });
    else conditions.push({ kind: "text", text: token.text });
  }
  close();
  return pending ? { conditions, pending } : { conditions };
}

// The fields a filter names, also one whose value is still to come, so a list can show them. A bare
// year such as 2017 names the year.
export function filterFields(text: string): Field[] {
  const { conditions, pending } = parseFilter(text);
  const named = conditions.map(condition => condition.kind === "either" ? "year" : condition.kind === "favourite" ? "favourite" : condition.field);
  return [...new Set([...named, pending].filter((field): field is Field => !!field))];
}

const yearOf = (date?: string) => Number(date?.slice(0, 4)) || 0;
// An album's own name answers "album", and an artist's own name answers "artist".
function textOf(item: Media, field: TextField): string {
  if (field === "genre") return item.genres?.join(" ") ?? item.genre ?? "";
  if (field === "album") return item.type.includes("albums") ? item.name : item.album;
  if (field === "artist") return item.type.includes("artists") ? item.name : item.artist;
  return item.name;
}

function matches(item: Media, condition: Condition, whole: string): boolean {
  if (condition.kind === "favourite") return !!item.loved;
  if (condition.kind === "either") return yearOf(item.releaseDate) === condition.year || whole.includes(String(condition.year));
  if (condition.kind === "text") {
    const text = condition.field ? fold(textOf(item, condition.field)) : whole;
    return fold(condition.text).split(/\s+/).every(word => text.includes(word));
  }
  const value = condition.field === "year" ? yearOf(item.releaseDate) : condition.field === "added" ? yearOf(item.added) : condition.field === "length" ? Math.floor(item.duration) : item.trackCount ?? 0;
  return value > 0 && value >= condition.from && value <= condition.to;
}

export function filterItems(items: Media[], text: string): Media[] {
  if (!text.trim()) return items;
  const run = (conditions: Condition[]) => items.filter(item => {
    const whole = fold(`${item.name} ${item.artist} ${item.album}`);
    return conditions.every(condition => matches(item, condition, whole));
  });
  const { conditions, pending } = parseFilter(text);
  const words = () => run(tokens(text).map(token => ({ kind: "text", text: token.text })));
  // Names can hold a field's word, as in "Album of the Year". A field without a value yet is a word
  // as long as a name has it, and when fields find nothing the words are looked up as they stand.
  if (pending) { const plain = words(); return plain.length ? plain : run(conditions); }
  const shown = run(conditions);
  return shown.length || !tokens(text).some(token => !token.quoted && byName.has(token.text.toLowerCase())) ? shown : words();
}

// One line of the list under the filter: what choosing it adds, and how many items that shows.
export interface Suggestion { field: Field; label: string; detail?: string; count?: number; text: string }

const quote = (value: string) => /\s/.test(value) || byName.has(value.toLowerCase()) || /\d/.test(value) ? `"${value.replaceAll('"', "")}"` : value;

// What the listener may mean by the end of the text. Fields come first while nothing is typed,
// then values from the list itself, so every suggestion shows at least one item.
export function suggestFilters(items: Media[], text: string, limit = 8): Suggestion[] {
  const kinds = { songs: items.some(item => /songs/.test(item.type)), albums: items.some(item => item.type.includes("albums")) };
  const usable = (Object.keys(fields) as Field[]).filter(field => field === "title" || field === "genre" ? items.some(item => textOf(item, field))
    : field === "artist" ? kinds.songs || kinds.albums : field === "album" ? kinds.songs : field === "year" ? items.some(item => yearOf(item.releaseDate))
    : field === "added" ? items.some(item => item.added) : field === "songs" ? items.some(item => item.trackCount) : field === "length" ? items.some(item => item.duration) : items.some(item => item.loved));
  const list = tokens(text), last = list.at(-1), typing = !!last && !/\s$/.test(text);
  const named = (token?: Token) => token && !token.quoted ? byName.get(token.text.toLowerCase()) : undefined;
  // The field the end of the text belongs to, and what is typed of its value.
  let at = list.length - 1;
  while (at >= 0 && !named(list[at])) at--;
  const field = named(list[at]);
  const value = at >= 0 ? text.slice(list[at]!.end).trimStart() : "";
  const hint = (name: Field, before: string): Suggestion => ({ field: name, label: fields[name].names[0]!, detail: fields[name].example, text: `${before}${fields[name].names[0]} ` });
  const values = (name: TextField, word: string, before: string, most: number): Suggestion[] => {
    const base = before.trim() ? filterItems(items, before) : items, needle = fold(word).replaceAll('"', "").trim(), counts = new Map<string, number>();
    for (const item of base) {
      const found = name === "genre" ? item.genres ?? (item.genre ? [item.genre] : []) : [textOf(item, name)];
      for (const entry of found) if (entry && fold(entry).includes(needle)) counts.set(entry, (counts.get(entry) ?? 0) + 1);
    }
    // Names that start with the typed word come before names that only contain it.
    const rank = (entry: string) => fold(entry).startsWith(needle) ? 0 : 1;
    return [...counts].sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, most)
      .map(([entry, count]) => ({ field: name, label: entry, count, text: `${before}${fields[name].names[0]} ${quote(entry)} ` }));
  };

  // A name that is still being typed can also be a longer field name's start, and a finished
  // number or a quoted value ends its field.
  if (field && fields[field].kind === "text" && !/"\s*$/.test(value.slice(1)) && (/\s$/.test(text) || value)) return values(field as TextField, value, text.slice(0, list[at]!.start), limit);
  if (field && (field === "year" || field === "added") && /^\d{0,3}$/.test(value) && (/\s$/.test(text) || value)) {
    const before = text.slice(0, list[at]!.start), counts = new Map<number, number>();
    for (const item of before.trim() ? filterItems(items, before) : items) {
      const year = yearOf(field === "year" ? item.releaseDate : item.added);
      if (year && String(year).startsWith(value)) counts.set(year, (counts.get(year) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => b[0] - a[0]).slice(0, limit).map(([year, count]) => ({ field, label: String(year), count, text: `${before}${fields[field].names[0]} ${year}` }));
  }
  if (!typing) return usable.filter(name => name !== field).map(name => hint(name, text)).slice(0, Math.max(limit, 9));
  if (field && value) return [];
  // Plain words: a field name in the making, then the artists, albums and genres they name.
  const word = last!.text.toLowerCase(), before = text.slice(0, last!.start);
  if (last!.quoted || /^[\d<>-]/.test(word)) return [];
  const starts = usable.filter(name => fields[name].names.some(entry => entry.startsWith(word))).map(name => hint(name, before));
  // The whole run of words first, as in "frank oc", then the last word alone.
  const seek = (phrase: string, lead: string) => (["artist", "album", "genre"] as TextField[]).filter(name => usable.includes(name)).flatMap(name => values(name, phrase, lead, 3));
  const whole = seek(text, "");
  return [...starts, ...whole.length || !before.trim() ? whole : seek(word, before)].slice(0, limit);
}
