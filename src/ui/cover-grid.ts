import { BoxRenderable, TextRenderable, t, fg, bold, type CliRenderer } from "@opentui/core";
import type { Look } from "./look";
import { Wheel } from "./mouse";
import { border, colour, icon } from "./theme";
import type { Media } from "../types";
import { Button, cellPixels, clearRows, Cover, fit, glyph, type Shelf, type Tile } from "./widgets";

// Covers laid out as shelves that scroll sideways (artist pages, search), or as a wrapping grid (Albums, Home).
export class CoverGrid extends BoxRenderable {
  shelves: Shelf[] = [];
  wrap = false;
  shelf = 0;
  tile = 0;
  private starts = new Map<string, number>();
  private scrollTop = 0;
  private wheel = new Wheel();
  onActivate?: (media: Media) => void;
  onSelection?: () => void;
  // Opens a cover's menu, from a right-click or from the ⋯ on the chosen cover's frame.
  onMenu?: (media: Media, at: { x: number; y: number }) => void;
  onNearEnd?: () => void;
  // Home's shelves have a menu, from the ⋯ beside their name or a right-click on it.
  shelfMenus = false;
  onShelfMenu?: (id: string, at: { x: number; y: number }) => void;

  constructor(renderer: CliRenderer, id: string, private size: Look["lists"]["covers"] = "auto") {
    super(renderer, { id, flexGrow: 1, minHeight: 0, width: "100%", overflow: "hidden", focusable: true,
      onMouseScroll: event => { event.stopPropagation(); this.wheel.turn(event, (to, _, sideways) => sideways ? this.move(to, 0) : this.move(0, to)); },
    });
    // The chosen cover's frame takes the accent colour only while the grid has focus.
    // OpenTUI reports focus changes as events, not through methods on the renderable.
    this.on("focused", () => this.draw());
    this.on("blurred", () => this.draw());
  }

  private get headings() { return this.shelves.some(shelf => shelf.title) && this.height >= 9; }
  // The places of the covers. Only whole rows are shown, so the size is the one whose rows and
  // columns leave the least of the panel empty, and shelves show at least two at once where they
  // fit. Keep three columns where they fit, so narrow windows still show a choice. A listener who
  // chose a size gets it, or the largest one below it that fits. What is still left goes between
  // the covers, between the rows, and evenly to both sides.
  private placed?: { key: string; width: number; tall: number; columns: number; gap: number; left: number; rowGap: number };
  private get places() {
    const count = this.wrap ? Infinity : this.shelves.length, heading = this.headings ? 1 : 0, notes = this.notes ? 1 : 0;
    const cell = cellPixels(this.ctx), shape = cell ? cell.height / cell.width : 2;
    const key = [this.width, this.height, this.wrap, count, heading, notes, shape].join();
    if (this.placed?.key === key) return this.placed;
    // A wrapped row follows the previous one directly. A shelf adds its heading and a blank line.
    const block = (tall: number) => tall + 4 + notes + (this.wrap ? 0 : heading + 1);
    // Rows that wrap share one heading. The last shelf needs no blank line after it.
    const room = this.height - (this.wrap ? heading : -1), inside = Math.max(1, this.width - 2);
    const minimum = Math.max(1, Math.min(3, Math.floor((this.width - 1) / 13)));
    const place = (width: number, tall: number) => {
      const columns = Math.max(1, Math.floor((inside + 1) / (width + 3))), rows = Math.min(count, Math.floor(room / block(tall))), across = inside - columns * (width + 2);
      const gap = columns > 1 ? Math.min(4, Math.max(1, Math.floor(across / (columns - 1)))) : 1, rest = Math.max(0, across - gap * (columns - 1));
      return { key, width, tall, columns, gap, left: 1 + Math.floor(rest / 2), rest, rows, rowGap: rows > 1 ? Math.max(0, Math.min(this.wrap ? 1 : 2, Math.floor((room - rows * block(tall)) / (rows - 1)))) : 0 };
    };
    if (this.size !== "auto") {
      let tall = { small: 5, medium: 8, large: 12 }[this.size];
      while (tall > 2 && (block(tall) > room || Math.round(tall * shape) + 3 > this.width)) tall--;
      return this.placed = place(Math.max(1, Math.round(tall * shape)), tall);
    }
    // Rows from five to ten tall, so more music fits before covers get larger, and the widths that show a square picture with at most a sixteenth of it cut off.
    const sizes = Array.from({ length: 6 }, (_, index) => index + 5).flatMap(tall => [...new Set([Math.floor(tall * shape), Math.ceil(tall * shape)])].filter(width => Math.abs(width / (tall * shape) - 1) <= 0.0625).map(width => place(width, tall)));
    let best: ReturnType<typeof place> | undefined, score = 0;
    for (const least of [Math.min(count, 2), 1]) {
      for (const next of sizes) {
        // Most of Apple's shelves have twelve covers, so more columns would stay empty.
        const columns = Math.min(next.columns, this.wrap ? Infinity : 12);
        const used = columns * (next.width + 2) * next.rows * block(next.tall) / (this.width * this.height) + (this.wrap ? 0 : Math.min(next.rows, 3) * 0.12) - next.rest * 0.008;
        if (next.columns >= minimum && next.rows >= least && used > score - 0.02) { best = next; score = Math.max(score, used); }
      }
      if (best) return this.placed = best;
    }
    let tall = 5;
    while (tall > 2 && block(tall) > room) tall--;
    return this.placed = place(Math.max(1, Math.round(tall * shape)), tall);
  }
  private get coverWidth() { return this.places.width; }
  private get coverHeight() { return this.places.tall; }
  // The cells left of the first cover, for what stands above the covers.
  get edge() { return this.places.left + 1; }
  // The rows that this many shelves fill in a panel this wide, with the largest covers that fit in
  // most rows. Nothing when even the smallest do not fit.
  static rowsFor(count: number, panel: number, most: number, size: Look["lists"]["covers"]) {
    const minimum = Math.max(1, Math.min(3, Math.floor((panel - 1) / 13)));
    for (let width = size === "auto" ? 24 : { small: 10, medium: 16, large: 24 }[size]; width >= 10; width -= 2) {
      const rows = count * (width / 2 + 6) - 1;
      if (rows <= most && Math.floor((panel - 1) / (width + 3)) >= minimum) return rows;
    }
    return 0;
  }
  private get tileWidth() { return this.coverWidth + 2; }
  private get notes() { return this.shelves.some(shelf => shelf.tiles.some(tile => tile.note)); }
  private get tileHeight() { return this.coverHeight + 4 + (this.notes ? 1 : 0); }
  get columns() { return this.places.columns; }

  setShelves(shelves: Shelf[], wrap: boolean) {
    // On shelves the first cover stays the chosen one until the listener moves, so a shelf that
    // arrives later at the top is not scrolled out of sight.
    const id = wrap || this.shelf || this.tile ? this.selected()?.media.id : undefined;
    this.shelves = shelves; this.wrap = wrap;
    if (id) this.select(id, false);
    this.clamp(); this.draw();
  }
  selected(): Tile | undefined { return this.shelves[this.shelf]?.tiles[this.tile]; }
  select(id: string, draw = true) {
    this.shelves.forEach((shelf, shelfIndex) => {
      const index = shelf.tiles.findIndex(tile => tile.media.id === id);
      if (index >= 0) { this.shelf = shelfIndex; this.tile = index; }
    });
    if (draw) this.draw();
  }
  // Where the chosen cover is on screen, for a menu opened with a key.
  selectedAt() {
    const shelf = this.shelves[this.shelf], tile = this.getChildren().find(child => child.id === `${this.id}:tile:${shelf?.id}:${this.tile}`);
    return tile ? { x: tile.x + 2, y: tile.y + this.coverHeight + 1 } : { x: this.x + 1, y: this.y };
  }
  activate() { const tile = this.selected(); if (tile) this.onActivate?.(tile.media); }
  atTop() { return this.shelf <= this.shelves.findIndex(shelf => shelf.tiles.length) && (!this.wrap || this.tile < this.columns); }

  private clamp() {
    if (this.shelf >= this.shelves.length) this.shelf = Math.max(0, this.shelves.length - 1);
    if (!this.shelves[this.shelf]?.tiles.length) {
      const next = this.shelves.findIndex(shelf => shelf.tiles.length);
      if (next >= 0) this.shelf = next;
    }
    this.tile = Math.min(this.tile, Math.max(0, (this.shelves[this.shelf]?.tiles.length ?? 1) - 1));
  }

  move(dx: number, dy: number) {
    const shelf = this.shelves[this.shelf];
    if (!shelf) return;
    const columns = this.columns;
    // Several rows at once stop at the first or the last one.
    if (this.wrap && Math.abs(dy) > 1) { const row = Math.floor(this.tile / columns), last = Math.floor((shelf.tiles.length - 1) / columns); dy = Math.max(-row, Math.min(last - row, dy)); }
    if (dx) this.tile = Math.min(shelf.tiles.length - 1, Math.max(0, this.tile + dx));
    if (dy && this.wrap && this.tile + dy * columns >= 0 && this.tile + dy * columns < shelf.tiles.length) this.tile += dy * columns;
    else if (dy && this.wrap && dy > 0 && Math.floor(this.tile / columns) < Math.floor((shelf.tiles.length - 1) / columns)) this.tile = shelf.tiles.length - 1;
    else if (dy) {
      dy = Math.sign(dy);
      let target = this.shelf + dy;
      while (target >= 0 && target < this.shelves.length && !this.shelves[target].tiles.length) target += dy;
      if (target >= 0 && target < this.shelves.length) {
        const column = this.wrap ? this.tile % columns : this.tile - (this.starts.get(shelf.id) ?? 0);
        const next = this.shelves[target];
        const base = this.wrap ? (dy > 0 ? 0 : Math.floor((next.tiles.length - 1) / columns) * columns) : this.starts.get(next.id) ?? 0;
        this.shelf = target; this.tile = Math.min(next.tiles.length - 1, base + column);
      }
    }
    this.draw(); this.onSelection?.();
    if (this.wrap && Math.floor(this.tile / columns) >= Math.floor((shelf.tiles.length - 1) / columns) - 1) this.onNearEnd?.();
  }

  // The rows of covers on screen, for Page Up and Page Down.
  get rows() { return Math.max(1, Math.floor(this.height / (this.tileHeight + (this.wrap ? 0 : 2)))); }
  // Goes to the first or the last cover.
  end(direction: -1 | 1) {
    const filled = this.shelves.map((shelf, index) => shelf.tiles.length ? index : -1).filter(index => index >= 0);
    if (!filled.length) return;
    this.shelf = direction < 0 ? filled[0]! : filled.at(-1)!; this.tile = direction < 0 ? 0 : this.shelves[this.shelf]!.tiles.length - 1;
    this.draw(); this.onSelection?.();
    if (direction > 0) this.onNearEnd?.();
  }

  page(shelfId: string, direction: number) {
    const index = this.shelves.findIndex(shelf => shelf.id === shelfId);
    const shelf = this.shelves[index];
    if (!shelf) return;
    const start = Math.min(Math.max(0, shelf.tiles.length - this.columns), Math.max(0, (this.starts.get(shelf.id) ?? 0) + direction * this.columns));
    this.starts.set(shelf.id, start);
    if (index === this.shelf) this.tile = Math.min(Math.max(this.tile, start), start + this.columns - 1);
    this.draw();
  }

  protected onResize() { if (this.shelves) this.draw(); }

  draw() {
    if (!this.shelves || this.width <= 0) return;
    clearRows(this);
    // A panel that has just appeared is one cell wide until the next frame.
    if (this.width < 4) return;
    const columns = this.columns, tileWidth = this.tileWidth, tileHeight = this.tileHeight, { gap, left, rowGap } = this.places;
    // Lay out every block first, then scroll so the selected tile row is whole.
    type Block = { y: number; height: number; draw: (top: number) => void; shelf: number; tiles?: number[] };
    const blocks: Block[] = [];
    let y = 0;
    this.shelves.forEach((shelf, shelfIndex) => {
      if (!this.wrap) {
        let start = this.starts.get(shelf.id) ?? 0;
        if (shelfIndex === this.shelf) {
          if (this.tile < start) start = this.tile;
          if (this.tile >= start + columns) start = this.tile - columns + 1;
        }
        start = Math.min(start, Math.max(0, shelf.tiles.length - columns));
        this.starts.set(shelf.id, start);
      }
      // A heading is drawn with the shelf's first row, so it never appears without covers.
      const heading = shelf.title && this.headings ? 1 : 0;
      const title = (top: number) => { if (heading) this.drawHeading(shelf, top); };
      if (!shelf.tiles.length) {
        blocks.push({ y, height: heading + 1, shelf: shelfIndex, draw: top => { title(top); this.add(new TextRenderable(this.ctx, { content: shelf.empty, fg: colour.muted, position: "absolute", top: top + heading, left: 2, height: 1, width: this.width - 2, truncate: true })); } });
        y += heading + 3;
        return;
      }
      const rows = this.wrap
        ? Array.from({ length: Math.ceil(shelf.tiles.length / columns) }, (_, row) => shelf.tiles.slice(row * columns, row * columns + columns).map((_, column) => row * columns + column))
        : [Array.from({ length: Math.min(columns, shelf.tiles.length) }, (_, column) => (this.starts.get(shelf.id) ?? 0) + column)];
      rows.forEach((indexes, row) => {
        const lead = row ? 0 : heading;
        blocks.push({ y, height: lead + tileHeight, shelf: shelfIndex, tiles: indexes, draw: top => {
          if (lead) title(top);
          indexes.forEach((index, column) => this.drawTile(shelf, shelfIndex, index, left + column * (tileWidth + gap), top + lead));
        } });
        y += lead + tileHeight + (this.wrap ? rowGap : 0);
      });
      y += this.wrap ? 1 - rowGap : 1 + rowGap;
    });
    const current = blocks.find(block => block.shelf === this.shelf && block.tiles?.includes(this.tile));
    if (current) {
      const top = current.y;
      if (top < this.scrollTop) this.scrollTop = top;
      if (current.y + current.height > this.scrollTop + this.height) this.scrollTop = current.y + current.height - this.height;
    }
    this.scrollTop = Math.max(0, Math.min(this.scrollTop, Math.max(0, y - 1 - (this.wrap ? 0 : rowGap) - this.height)));
    // Start at a whole row. A partly hidden row would leave a blank band at the top.
    this.scrollTop = blocks.find(block => block.y >= this.scrollTop)?.y ?? this.scrollTop;
    for (const block of blocks) {
      if (block.y >= this.scrollTop && block.y + block.height <= this.scrollTop + this.height) block.draw(block.y - this.scrollTop);
    }
  }

  private drawHeading(shelf: Shelf, top: number) {
    const row = new BoxRenderable(this.ctx, { position: "absolute", top, left: 0, width: this.width, height: 1, flexDirection: "row", paddingLeft: this.places.left + 1, paddingRight: this.places.left + 1,
      onMouseDown: event => { if (event.button === 2 && this.shelfMenus) { event.stopPropagation(); this.onShelfMenu?.(shelf.id, { x: event.x, y: event.y }); } } });
    row.add(new TextRenderable(this.ctx, { content: t`${bold(fg(colour.text)(shelf.title))}`, flexShrink: 1, minWidth: 0, height: 1, truncate: true, selectable: false }));
    // The name comes first. The menu's button and the count give way in a narrow panel.
    const start = this.starts.get(shelf.id) ?? 0, columns = this.columns, paged = !this.wrap && shelf.tiles.length > columns;
    const room = this.width - 2 * this.edge, name = Bun.stringWidth(shelf.title), place = ` ${start + 1}–${Math.min(shelf.tiles.length, start + columns)} of ${shelf.tiles.length} `;
    const count = paged && room - Bun.stringWidth(place) - 2 >= Math.min(name, 12), pager = paged ? 2 + (count ? Bun.stringWidth(place) : 1) : 0;
    if (this.shelfMenus && shelf.title && name + 4 + pager <= room) row.add(new Button(this.ctx, `${this.id}:${shelf.id}:menu`, ` ${icon.more} `, "", event => this.onShelfMenu?.(shelf.id, { x: event.x, y: event.y }), colour.faint));
    row.add(new BoxRenderable(this.ctx, { flexGrow: 1, flexShrink: 1, height: 1 }));
    if (paged) {
      const arrow = (id: string, glyph: string, direction: number, on: boolean) => { const button = new Button(this.ctx, `${this.id}:${shelf.id}:${id}`, glyph, "", () => this.page(shelf.id, direction), on ? colour.accent : colour.faint); button.flexShrink = 0; row.add(button); };
      arrow("previous", icon.left, -1, start > 0);
      row.add(new TextRenderable(this.ctx, { content: count ? place : " ", fg: colour.muted, height: 1, flexShrink: 0, selectable: false }));
      arrow("next", icon.right, 1, start + columns < shelf.tiles.length);
    }
    this.add(row);
  }

  private drawTile(shelf: Shelf, shelfIndex: number, index: number, left: number, top: number) {
    const tile = shelf.tiles[index];
    if (!tile) return;
    const selected = shelfIndex === this.shelf && index === this.tile;
    const box = new BoxRenderable(this.ctx, {
      id: `${this.id}:tile:${shelf.id}:${index}`, position: "absolute", left, top, width: this.tileWidth, height: this.tileHeight,
      flexDirection: "column",
      onMouseDown: event => {
        if (event.button !== 0 && event.button !== 2) return;
        event.stopPropagation(); this.focus();
        // The covers can have changed since this one was drawn.
        if (this.shelves[shelfIndex]?.tiles[index]?.media.id === tile.media.id) { this.shelf = shelfIndex; this.tile = index; }
        this.draw(); this.onSelection?.();
        if (event.button === 0) this.onActivate?.(tile.media); else this.onMenu?.(tile.media, { x: event.x, y: event.y });
      },
    });
    // The chosen cover has a rounded frame around the cover alone, and its captions stay below it.
    // Other covers keep a blank cell on each side in place of the frame, so nothing moves when the
    // choice changes. OpenTUI enables a border whenever a border style is set.
    const frame = new BoxRenderable(this.ctx, {
      id: `${this.id}:frame:${shelf.id}:${index}`, width: this.tileWidth, height: this.coverHeight + 2, flexShrink: 0,
      ...(selected ? { border: true, borderStyle: border.style, borderColor: this.focused ? colour.accent : colour.faint } : { padding: 1 }),
    });
    frame.add(new Cover(this.ctx, { width: this.coverWidth, height: this.coverHeight, art: tile.media.artwork, glyph: glyph(tile.media) }));
    // The menu's mark sits in the frame's lower line, so the cover and its captions keep their place.
    if (selected && this.onMenu) frame.add(new TextRenderable(this.ctx, { id: `${this.id}:menu`, content: ` ${icon.more} `, fg: colour.text, position: "absolute", left: this.tileWidth - 6, top: this.coverHeight, width: 3, height: 1, zIndex: 5, selectable: false,
      onMouseDown: event => { if (event.button === 0) { event.stopPropagation(); this.focus(); this.onMenu!(tile.media, { x: event.x, y: event.y }); } } }));
    box.add(frame);
    const line = { height: 1, width: this.coverWidth, marginLeft: 1, truncate: true, selectable: false };
    box.add(new TextRenderable(this.ctx, { ...line, content: fit(tile.caption, this.coverWidth), fg: selected ? colour.accent : colour.text, attributes: selected ? 1 : 0 }));
    box.add(new TextRenderable(this.ctx, { ...line, content: fit(tile.detail, this.coverWidth), fg: colour.muted }));
    if (tile.note) box.add(new TextRenderable(this.ctx, { ...line, content: tile.note, fg: tile.noteColour ?? colour.faint }));
    this.add(box);
  }

}
