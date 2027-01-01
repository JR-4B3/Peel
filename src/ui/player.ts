import { BoxRenderable, NativeImage, StyledText, TextRenderable, bold, fg, resolveImageRenderProtocol, type CliRenderer, type MouseEvent } from "@opentui/core";
import type { Model } from "../model";
import { duration } from "../types";
import { Control, drawShape, type Size } from "./controls";
import type { ControlName, Look } from "./look";
import { Wheel } from "./mouse";
import { colour, icon, joined } from "./theme";
import { Button, cellPixels, Cover, fit, tag } from "./widgets";

// What the player's buttons open elsewhere in the interface.
export interface PlayerActions {
  showCover(art: string | undefined, name: string, detail: string): void;
  toggleLyrics(): void;
  openArtist(): void;
  openAlbum(): void;
  openMenu(at: { x: number; y: number }): void;
}

const width = (text: string) => Bun.stringWidth(text);

// The player: cover, song, playback buttons, sound and progress. It has three arrangements:
//   wide     the song at the left, tall buttons in the middle of the window, the sound at the right
//   stacked  tall buttons on rows of their own, for tall windows that are not wide enough
//   small    everything on one row each
// Every part gets its place in whole cells from what the others leave, so none can overlap.
type Arrangement = "wide" | "stacked" | "small";
export class PlayerPanel {
  readonly panel: BoxRenderable;
  readonly cover: Cover;
  readonly lyricsButton: Button;
  readonly controls: Control[] = [];
  // The buttons besides the playback ones, for the check that none is cut off.
  readonly buttons: Button[] = [];
  arrangement: Arrangement = "small";
  private size: Size = "small";
  private title: TextRenderable;
  private artist: TextRenderable;
  private album: TextRenderable;
  private quality: TextRenderable;
  private heart: Button;
  private quieter: Button;
  private louder: Button;
  private level: TextRenderable;
  private volume: TextRenderable;
  private progress: TextRenderable;
  private columns = 0;
  private rows = 4;
  private coverWidth = 0;
  // Narrow rows show the artist after the song, or the album after the artist. The cell each starts at.
  private artistFrom = Infinity;
  private albumFrom = Infinity;
  private wheel = new Wheel();
  private seek = { start: 0, cells: 1 };

  constructor(private ctx: CliRenderer, private model: Model, private look: Look["player"], ui: PlayerActions) {
    // The mouse wheel anywhere over the player changes the volume in 5% steps. Lists scroll as before.
    this.panel = new BoxRenderable(ctx, { id: "player-panel", height: 5, flexShrink: 0, border: ["top"], borderStyle: "single", borderColor: colour.line,
      onMouseScroll: event => {
        const direction = event.scroll?.direction;
        if (direction !== "up" && direction !== "down") return;
        event.stopPropagation();
        this.wheel.turn(event, to => void model.volume(to * -0.05));
      },
      onMouseDown: event => { if (event.button === 2) { event.stopPropagation(); ui.openMenu(event); } } });
    // The whole cover shows. Its width follows the terminal's cell shape, so it is about square.
    this.cover = new Cover(ctx, { id: "player-cover", width: 8, height: 4, glyph: icon.songs, fit: "fit" });
    this.cover.onMouseDown = event => { const song = model.playback.nowPlaying; if (event.button === 0 && song) { event.stopPropagation(); ui.showCover(song.artwork?.url, song.albumName ?? song.name ?? "", song.artistName ?? ""); } };
    const text = (id: string, clicked?: (event: MouseEvent) => void) => new TextRenderable(ctx, { id, height: 1, truncate: true, wrapMode: "none", selectable: false,
      onMouseDown: event => { if (event.button === 0 && clicked) { event.stopPropagation(); clicked(event); } } });
    this.title = text("now-playing", event => { if (model.playing) (event.x - this.title.x >= this.artistFrom ? ui.openArtist : ui.openAlbum)(); });
    this.artist = text("now-playing-artist", event => { if (model.playing) (event.x - this.artist.x >= this.albumFrom ? ui.openAlbum : ui.openArtist)(); });
    this.album = text("now-playing-album", () => { if (model.playing) ui.openAlbum(); });
    this.quality = text("quality");
    this.level = text("volume-level", event => void model.volume((event.x - this.level.x + 1) / this.level.width - model.playback.volume));
    this.volume = text("volume");
    this.progress = text("seek", event => this.seekClick(event));
    const button = (id: string, glyph: string, action: (event: MouseEvent) => void, tint: string) => { const made = new Button(ctx, id, glyph, "", action, tint); made.showHint = false; this.buttons.push(made); return made; };
    this.heart = button("favourite", icon.heartOutline, () => void model.toggleFavourite(), colour.faint);
    this.lyricsButton = button("lyrics-toggle", icon.lyrics, () => ui.toggleLyrics(), colour.faint);
    this.quieter = button("volume-down", icon.volumeDown, () => void model.volume(-0.05), colour.muted);
    this.louder = button("volume-up", icon.volumeUp, () => void model.volume(0.05), colour.muted);
    const actions: Record<ControlName, [string, () => void]> = {
      shuffle: ["shuffle", () => void model.act("/playback/shuffle/toggle")], previous: ["previous", () => void model.skip(-1)], rewind: ["rewind", () => void model.seek(-10)],
      play: ["play-pause", () => void model.act("/playback/toggle")], forward: ["forward", () => void model.seek(10)], next: ["next", () => void model.skip(1)], repeat: ["repeat", () => void model.act("/playback/repeat/toggle")],
    };
    for (const name of look.controls) this.controls.push(new Control(ctx, actions[name][0], name, actions[name][1]));
    for (const part of [this.cover, this.title, this.heart, this.artist, this.album, this.quality, this.lyricsButton, this.quieter, this.level, this.louder, this.volume, ...this.controls, this.progress]) {
      part.position = "absolute"; this.panel.add(part);
    }
    this.panel.onSizeChange = () => process.nextTick(() => { if (!this.panel.isDestroyed) for (const control of this.controls) control.paint(); });
  }

  // The buttons that fit in some cells. Shuffle and repeat leave first, then the 10-second ones.
  private fitting(room: number, size: Size, gap: number) {
    let shown = this.controls;
    const cells = () => shown.reduce((total, control) => total + Control.cells(control.name, size) + gap, -gap);
    for (const names of [["rewind", "forward"], ["shuffle", "repeat"], ["previous"], ["next"]]) { if (cells() <= room) break; shown = shown.filter(control => !names.includes(control.name)); }
    return { shown, cells: Math.max(0, cells()) };
  }

  // Chooses the arrangement for the window and returns the rows the player takes.
  layout(columns: number, height: number) {
    this.columns = columns;
    const wants = this.look.buttons, tall: Size = wants === "large" ? "large" : "medium";
    const room = columns - 4, own = this.fitting(1000, tall, tall === "large" ? 2 : 1).cells, always = wants === "large" || wants === "medium";
    const shape = this.cellShape();
    const side = (rows: number) => this.look.cover ? Math.max(2, Math.round(rows * shape)) + 2 : 0;
    this.arrangement = wants === "small" ? "small"
      : this.look.song !== "row" && columns >= 84 && room - side(5) - own >= 36 && height >= (always ? 18 : 28) ? "wide"
      : room >= own && height >= (always ? 20 : 32) ? "stacked" : "small";
    this.rows = this.arrangement === "wide" ? 5 : this.arrangement === "stacked" ? 6 : columns < 76 ? 3 : 4;
    // A stacked player in a narrow window gives the cover's cells to the song.
    this.coverWidth = this.look.cover && columns >= (this.arrangement === "stacked" ? 60 : 48) ? side(this.rows) - 2 : 0;
    this.panel.height = this.rows + 1;
    this.cover.setSize(Math.max(1, this.coverWidth), this.rows);
    for (const control of this.controls) control.size(this.size = this.arrangement === "small" ? "small" : tall);
    this.draw();
    return this.rows + 1;
  }

  // A cell is about twice as tall as wide. The terminal's pixel size, when it reports one, says
  // exactly how much, so the cover is as close to square as whole cells allow.
  private cellShape() {
    const cell = cellPixels(this.ctx);
    return cell ? cell.height / cell.width : 2;
  }

  // What the player streams: Apple's lossless ALAC through the hi-res player, at the song's own
  // rate, or AAC at the quality chosen in Settings. Apple calls rates above 48 kHz Hi-Res Lossless.
  // When Android sends the song at another rate than its own, the tag says it is resampled. Later
  // labels are shorter ones for narrow rows.
  private qualityLabels(): string[] {
    const { sampleRate: rate, outputRate: output } = this.model.playback;
    if (this.model.player.lossless) {
      const hires = !!rate && rate > 48000;
      const name = hires ? "Hi-Res Lossless" : "Lossless";
      const kHz = (hz: number) => `${Number((hz / 1000).toFixed(1))} kHz`;
      if (rate && output && output !== rate) return [`${name} · ${kHz(rate)} resampled to ${kHz(output)}`, `${kHz(rate)} resampled to ${kHz(output)}`, "Resampled"];
      return [rate ? `${name} · ${kHz(rate)}` : name, hires ? "Hi-Res" : "Lossless"];
    }
    return [this.model.preferences.quality === "standard" ? "AAC · 64 kbps" : "AAC · 256 kbps", "AAC"];
  }

  // A resampled song shows its tag in the muted colour, like AAC, since it is not bit-perfect.
  private resampled() {
    const { sampleRate: rate, outputRate: output } = this.model.playback;
    return this.model.player.lossless && !!rate && !!output && output !== rate;
  }

  // Puts a part at a column and row of the player. No cells hides it.
  private place(part: BoxRenderable | TextRenderable, x: number, y: number, cells: number, content?: StyledText) {
    part.visible = cells > 0;
    if (cells <= 0) return;
    part.left = x; part.top = y;
    if (part instanceof TextRenderable && !(part instanceof Button)) part.width = cells;
    if (content && part instanceof TextRenderable) part.content = content;
  }

  draw() {
    if (!this.columns) return;
    const model = this.model, state = model.playback, song = state.nowPlaying;
    const target = model.target ?? model.preferences.remote;
    // The device that plays may be out of reach, for example asleep or on another network. Saying so
    // explains why this computer shows nothing.
    const away = !song && !target ? model.devices.find(device => device.output && !device.self && device.paired && !device.online) : undefined;
    const idle = away ? [`${away.name} is out of reach`, "It still has the music.", "Devices are at the top."] : model.starting ? ["Starting the player..."] : [];
    this.cover.setArt(song?.artwork?.url);
    this.drawNote();
    const favourite = model.favourite;
    this.heart.set(favourite ? icon.heart : icon.heartOutline, "", favourite ? colour.heart : colour.faint);
    const playing = model.connected && state.state === "playing";
    for (const control of this.controls) {
      if (control.name === "play-pause") control.set(playing ? "pause" : "play");
      else if (control.name === "shuffle") control.set("shuffle", state.shuffleMode);
      else if (control.name === "repeat") control.set(state.repeatMode === "one" ? "repeatOne" : "repeat", state.repeatMode !== "none");
      // Terminals report their pixel size some time after the start.
      else control.paint();
    }

    // The window's padding is one cell, and the player's another. left and right are the cells the
    // rows beside the cover use, right not included.
    const left = 1 + (this.coverWidth ? this.coverWidth + 2 : 0), right = this.columns - 3, room = Math.max(0, right - left);
    this.place(this.cover, 1, 0, this.coverWidth);
    const wide = this.arrangement === "wide", narrow = this.arrangement === "small" && this.columns < 76;
    const gap = narrow || this.size === "medium" ? 1 : 2, name = song ? song.name ?? "Untitled" : idle[0] ?? "Nothing playing";
    const { shown, cells } = this.fitting(room, this.size, gap);
    for (const control of this.controls) if (!shown.includes(control)) control.visible = false;
    // The middle of the window, unless that leaves too little for the song at the left.
    const middle = Math.floor((this.columns - cells) / 2) - 1;
    const centred = wide && middle - left >= 20 && right - middle - cells >= 16 ? middle : left + Math.max(0, Math.floor((room - cells) / 2));
    // With song set to wide, the volume and the quality keep a quarter of what the buttons leave, and 13 to 28 cells.
    // With a number, the song has that share, as far as the parts that show leave room.
    const wants = this.look.song, last = right - cells - 3, least = this.look.volume || this.look.quality ? 13 : 1;
    const start = !wide || wants === "auto" ? centred : typeof wants === "number" ? Math.max(left + 13, Math.min(last - least, left + 3 + Math.floor(room * wants / 100)))
      : Math.max(centred, last - (least > 1 ? Math.max(least, Math.min(28, Math.floor((room - cells) / 4))) : least));
    const controlRow = wide ? 0 : this.arrangement === "stacked" ? 2 : narrow ? 1 : 2;
    let x = start;
    for (const control of shown) { const own = Control.cells(control.name, this.size); this.place(control, x, controlRow, own); x += own + gap; }

    // The song's side and the sound's side. Beside tall buttons each has its own columns, and
    // otherwise they share the row.
    const songEnd = wide ? start - 3 : right, soundStart = wide ? start + cells + 3 : left;

    // The quality tag shortens before the song and its artist are cut, up to 24 cells of them. It
    // goes only where the song would have less than 12.
    const line = narrow && song?.artistName ? `${name}  ${song.artistName}` : name;
    const marks = song ? 3 : 0;
    // A chosen song shows at once, with a spinner in place of its quality until its sound starts.
    const spinner = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[Math.floor(Date.now() / 100) % 10]!;
    const labels = song && model.choosing ? [`${spinner} Loading`, spinner] : this.look.quality && song && model.connected ? this.qualityLabels() : [];
    const fits = (cells: number) => labels.find(label => width(label) + 2 <= (wide ? right - soundStart : room - marks - Math.min(cells, width(line)) - 2));
    const quality = fits(24) ?? fits(12), tagged = quality ? width(quality) + 2 : 0;
    this.place(this.quality, right - tagged, 0, tagged, quality ? tag(quality, !model.choosing && model.player.lossless && !this.resampled() ? colour.accent : colour.muted) : undefined);
    const titleRoom = Math.max(1, (wide ? songEnd - left : room - (tagged ? tagged + 2 : 0)) - marks);
    const title = fit(name, titleRoom), rest = narrow && song?.artistName && title === name ? titleRoom - width(name) - 2 : 0;
    const artist = rest >= 4 ? fit(song!.artistName!, rest) : "";
    this.artistFrom = artist ? width(title) + 1 : Infinity;
    const titleCells = Math.min(titleRoom, width(title) + (artist ? width(artist) + 2 : 0));
    // Without a song the one line stands beside the middle of the buttons.
    this.place(this.title, left, wide && !song && idle.length < 2 ? 1 : 0, titleCells, new StyledText([bold(fg(song ? colour.text : colour.muted)(title)), ...artist ? [fg(colour.muted)(`  ${artist}`)] : []]));
    this.place(this.heart, left + titleCells + 1, 0, song && room >= 8 ? 1 : 0);

    // The sound: lyrics, quieter, a bar to click where there is room, louder, and the number.
    const soundRoom = narrow ? right - x : wide ? right - soundStart : room - 14;
    const bar = soundRoom >= 20 ? 8 : 0, sound = bar ? 17 : 8, volume = this.look.volume && soundRoom >= sound;
    const lyrics = !narrow && soundRoom >= (volume ? sound + 3 : 1), first = right - sound, loud = Math.round(state.volume * bar);
    this.place(this.lyricsButton, volume ? first - 3 : right - 1, 1, lyrics ? 1 : 0);
    this.place(this.quieter, first, 1, volume ? 1 : 0);
    this.place(this.level, first + 2, 1, volume ? bar : 0, new StyledText([fg(colour.muted)(icon.bar.repeat(loud)), fg(colour.line)(icon.barRest.repeat(bar - loud))]));
    this.place(this.louder, bar ? first + 11 : right - 1, 1, volume ? 1 : 0);
    this.place(this.volume, bar ? right - 4 : first + 2, 1, volume ? 4 : 0, new StyledText([fg(colour.muted)(`${Math.round(state.volume * 100)}%`.padStart(4))]));

    // The artist and the album. Beside tall buttons each has a row.
    const soundCells = (volume ? sound + 2 : 0) + (lyrics ? 3 : 0), aboutRoom = Math.max(1, wide ? songEnd - left : room - soundCells);
    const second = narrow ? "" : song ? wide ? song.artistName ?? "" : joined(song.artistName, song.albumName) : wide ? idle[1] ?? "" : idle.slice(1).join(" ");
    this.albumFrom = song && !wide && !narrow && song.albumName ? song.artistName ? width(joined(song.artistName, " ")) - 1 : 0 : Infinity;
    const third = !wide ? "" : song ? song.albumName ?? "" : idle[2] ?? "";
    this.place(this.artist, left, 1, Math.min(aboutRoom, width(second)), new StyledText([fg(colour.muted)(fit(second, aboutRoom))]));
    this.place(this.album, left, 2, Math.min(aboutRoom, width(third)), new StyledText([fg(colour.faint)(fit(third, aboutRoom))]));

    const now = duration(state.time.currentTime), whole = duration(state.time.duration);
    const track = Math.max(1, room - now.length - whole.length - 2);
    const ratio = state.time.duration > 0 ? Math.min(1, Math.max(0, state.time.currentTime / state.time.duration)) : 0;
    const filled = Math.floor(ratio * track);
    this.seek = { start: now.length + 1, cells: track };
    this.place(this.progress, left, this.rows - 1, room, new StyledText([fg(colour.muted)(`${now} `), fg(colour.accent)(icon.bar.repeat(filled)), fg(colour.line)(icon.barRest.repeat(track - filled)), fg(colour.muted)(` ${whole}`)]));
  }

  // The note on the empty cover, in pixels where the terminal shows images, so it is in the middle
  // for any width of the cover.
  private noteKey = "";
  private drawNote() {
    const cell = cellPixels(this.ctx), drawn = !!cell && this.coverWidth > 0 && resolveImageRenderProtocol("auto", this.ctx.capabilities, true) === "kitty";
    const w = drawn ? Math.round(this.coverWidth * cell!.width) : 0, h = drawn ? Math.round(this.rows * cell!.height) : 0, key = `${w}x${h}`;
    if (key === this.noteKey) return;
    this.noteKey = key;
    const note = w && h && w * h < 4e6 ? NativeImage.fromRgba(drawShape("note", w, h, colour.faint, { ground: colour.surface, scale: 0.5 }), w, h) : undefined;
    this.cover.setDrawing(note);
    // The cover keeps its own reference.
    note?.dispose();
  }

  private seekClick(event: MouseEvent) {
    const maximum = this.model.playback.time.duration;
    if (!(maximum > 0)) return;
    const ratio = Math.max(0, Math.min(1, (event.x - this.progress.x - this.seek.start) / Math.max(1, this.seek.cells - 1)));
    void this.model.act("/playback/seek", { position: maximum * ratio });
  }
}
