// Lyrics for the playing song: Apple Music's time-synced lyrics, then LRCLIB's, cached per song.
// Nothing here runs unless the lyrics pane is open.

// A word or a syllable with its own time. text holds the space after a word, so the words of a line
// joined together are its text.
export interface LyricWord { start: number; end: number; text: string }
// words is there when the source times every word, as Apple does for most songs.
export interface LyricLine { start: number; end: number; text: string; words?: LyricWord[] }

export interface Lyrics {
  lines: LyricLine[];
  // False when the source has words but no timing. The pane then scrolls with the song's progress.
  synced: boolean;
  instrumental?: boolean;
  source: "Apple Music" | "LRCLIB";
}

export interface LyricsSong { catalogId?: string; name: string; artist: string; album: string; duration: number }

// Apple's TTML clock values: "12.3", "1:02.345", or "1:02:03.4".
export function parseClock(value: string): number {
  const text = value.trim().replace(/s$/, "");
  if (!text) return NaN;
  const parts = text.split(":").map(Number);
  if (parts.some(part => !Number.isFinite(part))) return NaN;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name: string) =>
    name[0] === "#" ? String.fromCodePoint(name[1]?.toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1)))
    : entities[name.toLowerCase()] ?? whole);
}

// Removes background-vocal spans, which can contain their own word spans.
function withoutBackground(body: string) {
  let out = "", depth = 0, skipping = 0;
  for (const part of body.split(/(<\/?span\b[^>]*>)/)) {
    if (part.startsWith("<span")) {
      depth++;
      if (!skipping && /ttm:role="x-bg"/.test(part)) { skipping = depth; continue; }
    } else if (part.startsWith("</span")) {
      if (skipping === depth) { skipping = 0; depth--; continue; }
      depth--;
    }
    if (!skipping) out += part;
  }
  return out;
}

const clockIn = (attrs: string, name: "begin" | "end") => parseClock(attrs.match(new RegExp(`\\b${name}="([^"]+)"`))?.[1] ?? "");

// The timed words of one line. Text between two spans, such as a space, belongs to the word before
// it. Undefined when a word has no time or the words do not add up to the line.
function wordsOf(body: string, text: string): LyricWord[] | undefined {
  const words: LyricWord[] = [];
  for (const match of body.matchAll(/<span\b([^>]*)>([^<]*)<\/span>|([^<]+)|<[^>]*>/g)) {
    const start = match[1] === undefined ? NaN : clockIn(match[1], "begin"), end = match[1] === undefined ? NaN : clockIn(match[1], "end");
    let content = decode(match[2] ?? match[3] ?? (match[0].startsWith("<br") ? " " : "")).replace(/\s+/g, " ");
    const last = words.at(-1);
    if (content.startsWith(" ") && (!last || last.text.endsWith(" "))) content = content.slice(1);
    if (!content) continue;
    if (Number.isFinite(start) && Number.isFinite(end)) words.push({ start, end: Math.max(start, end), text: content });
    else if (last) last.text += content;
    else return undefined;
  }
  const last = words.at(-1);
  if (last) last.text = last.text.trimEnd();
  return words.length && words.map(word => word.text).join("") === text ? words : undefined;
}

// Apple's TTML: one <p begin end> per line, words in <span>s when timed by syllable, and
// background vocals in spans with ttm:role="x-bg", which are left out.
export function parseTtml(ttml: string): Lyrics | undefined {
  const timing = ttml.match(/itunes:timing="(\w+)"/)?.[1];
  const lines: LyricLine[] = [];
  for (const match of ttml.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
    const attrs = match[1] ?? "";
    const body = withoutBackground(match[2] ?? "");
    const text = decode(body.replace(/<br\s*\/?>/g, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!text) continue;
    const words = wordsOf(body, text);
    lines.push({ start: clockIn(attrs, "begin"), end: clockIn(attrs, "end"), text, ...words ? { words } : {} });
  }
  if (!lines.length) return undefined;
  const synced = timing !== "None" && lines.every(line => Number.isFinite(line.start));
  return { lines: synced ? finish(lines) : lines.map(({ text }) => ({ text, start: NaN, end: NaN })), synced, source: "Apple Music" };
}

// LRC: "[mm:ss.xx]text", possibly several timestamps per line, and an [offset:±ms] tag.
export function parseLrc(lrc: string): LyricLine[] {
  const offset = Number(lrc.match(/^\[offset:\s*([+-]?\d+)\]/m)?.[1] ?? 0) / 1000;
  const lines: LyricLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, "").trim();
    for (const stamp of stamps) lines.push({ start: Math.max(0, Number(stamp[1]) * 60 + Number(stamp[2]) - offset), end: NaN, text });
  }
  // Empty timestamped lines mark breaks: they end the line before them, then are dropped.
  return finish(lines).filter(line => line.text);
}

// Sorts by start time and fills in missing end times with the next line's start.
function finish(lines: LyricLine[]): LyricLine[] {
  lines.sort((a, b) => a.start - b.start);
  return lines.map((line, index) => {
    const next = lines[index + 1]?.start ?? Infinity;
    return { ...line, end: Number.isFinite(line.end) && line.end > line.start ? Math.min(line.end, next) : next };
  });
}

// The line sung at `time`, or -1 before the first line and in gaps between lines.
export function lineAt(lines: LyricLine[], time: number): number {
  let low = 0, high = lines.length - 1, found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lines[mid]!.start <= time) { found = mid; low = mid + 1; } else high = mid - 1;
  }
  return found >= 0 && time < lines[found]!.end ? found : -1;
}

// The time at which lineAt's answer next changes, for scheduling one timer.
export function nextChange(lines: LyricLine[], time: number): number {
  const index = lineAt(lines, time);
  if (index >= 0) return lines[index]!.end;
  for (const line of lines) if (line.start > time) return line.start;
  return Infinity;
}

// How many characters of a line are sung at time, counting a word's letters evenly over its length.
// 3.5 means three letters and half of the fourth. A line without word times counts as a whole.
export function sungLength(line: LyricLine, time: number): number {
  if (!line.words) return time >= line.start ? line.text.length : 0;
  let length = 0;
  for (const word of line.words) {
    if (time < word.start) return length;
    const letters = word.text.trimEnd().length;
    if (time < word.end) return length + letters * (time - word.start) / (word.end - word.start);
    length += word.text.length;
  }
  return line.text.length;
}

// The next moment sungLength changes after time: time itself while a word is being sung, then the
// next word's start. Infinity after the last word, or without word times.
export function nextSung(line: LyricLine, time: number): number {
  for (const word of line.words ?? []) {
    if (time < word.start) return word.start;
    if (time < word.end) return time;
  }
  return Infinity;
}

// Where the song is, from the player's reports about once a second. Lyrics that colour single
// letters show errors of a tenth of a second, and a report can be late or in whole seconds. So the
// song's own steady progress carries the clock, and each report only narrows it down.
export class SongClock {
  // The song started between these two moments, in the clock's seconds.
  private from = 0;
  private to = 0;
  private at = 0;
  playing = false;
  duration = 0;
  constructor(private now: () => number) {}

  position() {
    const time = this.playing ? this.now() / 1000 - (this.from + this.to) / 2 : this.at;
    return Math.max(0, this.duration > 0 ? Math.min(time, this.duration) : time);
  }

  // Goes to a position known exactly, as after choosing a line.
  set(position: number) { this.at = position; this.from = this.to = this.now() / 1000 - position; }

  report(position: number, playing: boolean, duration: number) {
    this.duration = duration;
    const now = this.now() / 1000, whole = playing && position > 0 && Number.isInteger(position);
    // A whole second can be any moment up to the next one.
    const from = now - position - (whole ? 0.999 : 0), to = now - position;
    if (!playing || !this.playing) { this.playing = playing; this.at = position; this.from = whole ? from : to; this.to = to; return; }
    if (whole) {
      const left = Math.max(from, this.from), right = Math.min(to, this.to);
      if (left <= right) { this.from = left; this.to = right; return; }
      // Just outside: the report came a little late. Further away, the song has moved.
      if (left - right < 0.25) { const middle = (left + right) / 2; this.from = this.to = middle; return; }
      this.from = from; this.to = to; return;
    }
    const estimate = (this.from + this.to) / 2, difference = to - estimate;
    // Reports come late by a few hundredths. Following each one a little keeps the letters smooth.
    const next = Math.abs(difference) < 0.3 ? estimate + difference * 0.3 : to;
    this.from = this.to = next;
  }
}

const confirmedAbsence = 6 * 60 * 60 * 1000;
const cacheSize = 64;

export interface LyricsOptions {
  // Apple Music's TTML for a catalog song, or undefined when Apple has none.
  apple?: (catalogId: string) => Promise<string | undefined>;
  lrclib?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

// Resolves lyrics: Apple first, LRCLIB second. A song with no lyrics anywhere is remembered for a
// few hours; network failures are not remembered, so the next look tries again.
export class LyricsSource {
  private cache = new Map<string, { value: Lyrics | null; at: number }>();
  private pending = new Map<string, Promise<Lyrics | null>>();
  private lrclib: string;
  private fetch: typeof fetch;
  private now: () => number;

  constructor(private options: LyricsOptions = {}) {
    this.lrclib = (options.lrclib ?? process.env.LRCLIB_BASE ?? "https://lrclib.net").replace(/\/$/, "");
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  static key(song: LyricsSong) { return song.catalogId && /^\d+$/.test(song.catalogId) ? song.catalogId : `${song.artist}\n${song.name}\n${song.album}`; }

  // The cached answer, if there is one, without looking anything up.
  peek(song: LyricsSong): Lyrics | null | undefined {
    const hit = this.cache.get(LyricsSource.key(song));
    if (!hit) return undefined;
    if (hit.value === null && this.now() - hit.at > confirmedAbsence) return undefined;
    return hit.value;
  }

  get(song: LyricsSong): Promise<Lyrics | null> {
    const key = LyricsSource.key(song);
    const cached = this.peek(song);
    if (cached !== undefined) return Promise.resolve(cached);
    let request = this.pending.get(key);
    if (!request) {
      request = this.resolve(song).then(value => {
        this.cache.delete(key); this.cache.set(key, { value, at: this.now() });
        while (this.cache.size > cacheSize) this.cache.delete(this.cache.keys().next().value!);
        return value;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, request);
    }
    return request;
  }

  private async resolve(song: LyricsSong): Promise<Lyrics | null> {
    // Apple's untimed lyrics give way only to timed ones from LRCLIB.
    let apple: Lyrics | undefined, appleFailure: unknown;
    if (this.options.apple && song.catalogId && /^\d+$/.test(song.catalogId)) {
      try {
        const ttml = await this.options.apple(song.catalogId);
        apple = ttml ? parseTtml(ttml) : undefined;
        if (apple?.synced) return apple;
      } catch (error) { appleFailure = error; }
    }
    let other: Lyrics | null;
    try { other = await this.fromLrclib(song); }
    catch (error) { if (apple) return apple; throw appleFailure ?? error; }
    if (other?.synced) return other;
    if (apple || other) return apple ?? other;
    // "No lyrics" is only certain when Apple answered too.
    if (appleFailure) throw appleFailure;
    return null;
  }

  private async request(path: string): Promise<any> {
    const response = await this.fetch(`${this.lrclib}${path}`, {
      headers: { "Lrclib-Client": "Peel (https://github.com/JR-4B3/Peel)", "User-Agent": "Peel (https://github.com/JR-4B3/Peel)" },
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`LRCLIB returned HTTP ${response.status}.`);
    return response.json();
  }

  private async fromLrclib(song: LyricsSong): Promise<Lyrics | null> {
    if (!song.name || !song.artist) return null;
    const query = (fields: Record<string, string | number>) => new URLSearchParams(Object.entries(fields).map(([k, v]) => [k, String(v)])).toString();
    let record = song.duration > 0
      ? await this.request(`/api/get?${query({ track_name: song.name, artist_name: song.artist, album_name: song.album, duration: Math.round(song.duration) })}`)
      : undefined;
    if (!record) {
      // The exact lookup needs the album and duration to match. A search tolerates differences.
      const results: any[] = await this.request(`/api/search?${query({ track_name: song.name, artist_name: song.artist })}`) ?? [];
      const close = (item: any) => !(song.duration > 0) || Math.abs((item.duration ?? 0) - song.duration) <= 3;
      record = results.find(item => item.syncedLyrics && close(item)) ?? results.find(item => (item.plainLyrics || item.instrumental) && close(item));
    }
    if (!record) return null;
    if (record.instrumental) return { lines: [], synced: false, instrumental: true, source: "LRCLIB" };
    const synced = typeof record.syncedLyrics === "string" ? parseLrc(record.syncedLyrics) : [];
    if (synced.length) return { lines: synced, synced: true, source: "LRCLIB" };
    const plain = typeof record.plainLyrics === "string" ? record.plainLyrics.split(/\r?\n/).map((text: string) => text.trim()).filter(Boolean) : [];
    return plain.length ? { lines: plain.map((text: string) => ({ start: NaN, end: NaN, text })), synced: false, source: "LRCLIB" } : null;
  }
}
