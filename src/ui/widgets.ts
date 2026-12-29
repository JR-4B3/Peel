import { BoxRenderable, TextRenderable, ImageRenderable, RGBA, StyledText, t, fg, bg, type MouseEvent, type OptimizedBuffer, type Renderable, type RenderContext } from "@opentui/core";
import { cover } from "./artwork";
import { colour, icon, paper } from "./theme";
import type { Media } from "../types";

// Small parts the screens share: rows, covers, buttons, and text helpers.
export interface Row {
  id: string; heading?: boolean; key?: string; lead?: string; leadColour?: string; name: string; loved?: boolean;
  // Whether the list keeps a column for hearts, so they line up.
  hearts?: boolean;  faint?: boolean; active?: boolean;
  // The second line of a two-line row, and the text at its right end. In a table, right is the time.
  description?: string; right?: string;
  // The other columns of a table.
  artist?: string; album?: string; genre?: string; year?: string; added?: string; songs?: string;
  // The item behind the row, for its menu.
  media?: Media;
  activate: () => void;
}
// The pixels of one cell, or undefined while the terminal never told. After the window changes, the
// size of the window is unknown until the terminal answers again. The cells keep theirs, so the
// last one counts until then, and nothing drawn in pixels changes its look for a moment.
const cells = new WeakMap<RenderContext, { width: number; height: number }>();
export function cellPixels(terminal: RenderContext) {
  const { resolution, terminalWidth: columns, terminalHeight: rows } = terminal;
  if (resolution && columns && rows) cells.set(terminal, { width: resolution.width / columns, height: resolution.height / rows });
  return cells.get(terminal);
}
// Takes a list's old rows out before it draws new ones. The terminal shows the old rows until the
// next frame, and a click goes to what it shows, so they still answer until then. Without this, a
// click that comes just after a list changed would do nothing.
const leaving = new WeakSet<Renderable>();
export function clearRows(list: Renderable) {
  const rows = list.getChildren();
  // Rows drawn since the last frame were never on the screen.
  if (leaving.has(list)) { for (const row of rows) { list.remove(row); row.destroyRecursively(); } return; }
  if (!rows.length) return;
  leaving.add(list);
  for (const row of rows) { list.remove(row); row.onMouseScroll = event => { if (!list.isDestroyed) list.processMouseEvent(event); }; }
  list.ctx.once("frame", () => { leaving.delete(list); for (const row of rows) row.destroyRecursively(); });
}
export interface Tile { media: Media; caption: string; detail: string; note?: string; noteColour?: string }
export interface Shelf { id: string; title: string; tiles: Tile[]; empty: string }

export const glyph = (item: Media) => item.type.includes("artist") ? icon.artist : item.type.includes("playlist") ? icon.playlist : item.type === "stations" ? icon.station : icon.album;
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// Album art, with an album glyph until the image arrives or when there is none.
export class Cover extends BoxRenderable {
  private art?: string;
  private image?: ImageRenderable;
  private glyph: TextRenderable;
  // Drawn in pixels in place of the glyph, which can only stand in the middle of a whole cell.
  private drawing?: ImageRenderable;

  // fit "cover" fills the box and may crop the edges; "fit" shows the whole image.
  private fit: "cover" | "fit";

  constructor(ctx: RenderContext, options: { id?: string; width: number; height: number; art?: string; glyph?: string; fit?: "cover" | "fit" }) {
    super(ctx, { id: options.id, width: options.width, height: options.height, flexShrink: 0, backgroundColor: colour.surface, alignItems: "center", justifyContent: "center" });
    this.glyph = new TextRenderable(ctx, { content: options.glyph ?? icon.album, fg: colour.faint, height: 1, width: options.width % 2 ? 1 : 2, selectable: false });
    this.add(this.glyph);
    this.fit = options.fit ?? "cover";
    this.setArt(options.art);
  }

  setArt(art?: string) {
    if (art === this.art) return;
    this.art = art;
    if (this.image) { this.remove(this.image); this.image.destroyRecursively(); this.image = undefined; }
    this.showGlyph(true);
    void cover(art)?.then(image => {
      if (this.art !== art || this.isDestroyed) return;
      // The next setArt with this cover tries it again.
      if (!image) { this.art = undefined; return; }
      this.image = new ImageRenderable(this.ctx, { position: "absolute", left: 0, top: 0, width: this.width, height: this.height, source: image, fit: this.fit });
      this.add(this.image); this.showGlyph(false);
    });
  }

  private showGlyph(shown: boolean) { this.glyph.visible = shown && !this.drawing; if (this.drawing) this.drawing.visible = shown; }
  // A picture for the cover while there is no art, or undefined for the glyph.
  setDrawing(picture?: ImageRenderable["source"]) {
    if (this.drawing) { this.remove(this.drawing); this.drawing.destroyRecursively(); this.drawing = undefined; }
    if (picture) { this.drawing = new ImageRenderable(this.ctx, { position: "absolute", left: 0, top: 0, width: this.width, height: this.height, fit: "fill", source: picture }); this.add(this.drawing); }
    this.showGlyph(!this.image);
  }

  setGlyph(glyph: string) { this.glyph.content = glyph; }

  setSize(width: number, height: number) {
    this.width = width; this.height = height; this.glyph.width = width % 2 ? 1 : 2;
    if (this.drawing) { this.drawing.width = width; this.drawing.height = height; }
    if (this.image) { this.image.width = width; this.image.height = height; }
  }
}

// A box over other content that blanks what is under it without painting a background, so the
// terminal's own background and translucency show through, as everywhere else in Peel.
const unpainted = RGBA.fromValues(0, 0, 0, 0);
export class ClearBox extends BoxRenderable {
  protected renderSelf(buffer: OptimizedBuffer) {
    const ink = RGBA.fromHex(colour.text), ground = paper.fill ? RGBA.fromHex(paper.fill) : unpainted;
    for (let y = Math.max(0, this.y); y < Math.min(buffer.height, this.y + this.height); y++)
      for (let x = Math.max(0, this.x); x < Math.min(buffer.width, this.x + this.width); x++) buffer.setCell(x, y, " ", ink, ground);
    super.renderSelf(buffer);
  }
}

// A clickable icon. The key hint is shown when the terminal has room for it.
export class Button extends TextRenderable {
  private hovered = false;
  showHint = true;
  // The hints a narrow row can switch to, longest first. The last is the glyph alone.
  hints?: string[];

  constructor(ctx: RenderContext, id: string, private glyph: string, private hint: string, action: (event: MouseEvent) => void, private tint = colour.accent) {
    super(ctx, {
      id, height: 1, selectable: false,
      onMouseDown: event => { if (event.button === 0) { event.stopPropagation(); action(event); } },
      onMouseOver: () => { this.hovered = true; this.paint(); }, onMouseOut: () => { this.hovered = false; this.paint(); },
    });
    this.paint();
  }

  set(glyph: string, hint = this.hint, tint = this.tint) {
    if (glyph === this.glyph && hint === this.hint && tint === this.tint) return;
    this.glyph = glyph; this.hint = hint; this.tint = tint; this.paint();
  }

  setHint(hint: string) { this.set(this.glyph, hint); }

  // The cells this button takes with the given hint.
  widthWith(hint: string) { return Bun.stringWidth(this.glyph) + (hint ? 1 + Bun.stringWidth(hint) : 0); }

  paint() {
    const label = this.hovered ? colour.text : this.tint;
    this.content = this.showHint && this.hint ? t`${fg(label)(this.glyph)} ${fg(this.hovered ? colour.text : colour.faint)(this.hint)}` : t`${fg(label)(this.glyph)}`;
  }
}

// Shortened names end in an ellipsis, so a cut-off name does not read as a complete one.
export function fit(text: string, width: number) {
  if (Bun.stringWidth(text) <= width) return text;
  let result = "";
  for (const char of text) {
    if (Bun.stringWidth(result + char) > width - 1) break;
    result += char;
  }
  return result.trimEnd() + "…";
}

// A short label on a filled field with rounded ends, such as the stream's quality.
export function tag(text: string, tint: string, fill = colour.field) {
  return new StyledText([fg(fill)(icon.capLeft), bg(fill)(fg(tint)(text)), fg(fill)(icon.capRight)]);
}

// A bordered panel that can also show a note at the right of its top border, such as how many
// songs a list has, opposite its title. A page opened from another one starts its title with the
// way back, which answers a click.
export class Panel extends BoxRenderable {
  note = "";
  noteColour = colour.muted;
  onBack?: () => void;
  private trail = "";
  private hovered = false;

  // The title, with the name of the page before it when there is one. It leaves room for the note.
  setTitle(name: string, before?: string, cells = this.width) {
    const room = cells - 6 - Bun.stringWidth(name) - (this.note ? Bun.stringWidth(this.note) + 4 : 0) - Bun.stringWidth(icon.back) - 4;
    this.trail = before === undefined ? "" : room >= 6 ? ` ${icon.back} ${fit(before, Math.min(28, room))} ` : ` ${icon.back} `;
    this.title = this.trail ? `${this.trail}${room >= 6 ? "› " : ""}${name} ` : ` ${name} `;
  }
  private onTrail(event: MouseEvent) { return !!this.trail && event.y === this.y && event.x >= this.x + 2 && event.x < this.x + 2 + Bun.stringWidth(this.trail); }
  protected onMouseEvent(event: MouseEvent) {
    const over = event.type !== "out" && this.onTrail(event);
    if (over !== this.hovered) { this.hovered = over; this.requestRender(); }
    if (event.type === "down" && event.button === 0 && over) { event.stopPropagation(); this.hovered = false; this.onBack?.(); }
  }

  protected renderSelf(buffer: OptimizedBuffer) {
    super.renderSelf(buffer);
    const ground = paper.fill ? RGBA.fromHex(paper.fill) : unpainted;
    if (this.trail && Bun.stringWidth(this.title ?? "") + 4 <= this.width) {
      const ink = RGBA.fromHex(this.hovered ? colour.text : colour.accent);
      let x = this.x + 2;
      for (const char of this.trail) { buffer.setCell(x, this.y, char, ink, ground); x += Bun.stringWidth(char); }
    }
    const note = this.note ? ` ${this.note} ` : "";
    const width = Bun.stringWidth(note), title = Bun.stringWidth(this.title ?? "") + 4;
    if (!note || width + title > this.width - 2) return;
    // Each cell is set, spaces too, so the border line does not show between the words.
    const ink = RGBA.fromHex(this.noteColour);
    let x = this.x + this.width - 2 - width;
    for (const char of note) { buffer.setCell(x, this.y, char, ink, ground); x += Bun.stringWidth(char); }
  }
}

