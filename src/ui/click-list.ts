import { BoxRenderable, StyledText, TextRenderable, TextAttributes, type CliRenderer, type MouseEvent } from "@opentui/core";
import type { Sort } from "../model";
import type { Column } from "./look";
import { Wheel } from "./mouse";
import { colour, icon } from "./theme";
import { clearRows, fit, type Row } from "./widgets";

// A table's columns: their names, the least cells they need, and the order a click on them gives.
// Names of artists, albums and genres share the room that is left.
const table: Record<Column, { name: string; least: number; share?: number; sort?: Sort }> = {
  artist: { name: "Artist", least: 16, share: 3, sort: "artist" }, album: { name: "Album", least: 16, share: 3, sort: "album" }, genre: { name: "Genre", least: 12, share: 2 },
  year: { name: "Year", least: 4, sort: "year" }, added: { name: "Added", least: 11, sort: "added" }, songs: { name: "Songs", least: 5 }, time: { name: "Time", least: 5, sort: "length" },
};
const titleLeast = 22, gap = 2;
// Names give up some of their cells before a column the listener asked for has to leave.
const tightTitle = 16, tightName = 10;
const padStart = (text: string, cells: number) => " ".repeat(Math.max(0, cells - Bun.stringWidth(text))) + text;

// The columns that fit in some cells, in their order. The last ones leave first. The artist and
// then those in keep stay longer, and the time stays longest.
export function fitColumns(columns: readonly Column[], cells: number, keep: readonly Column[] = []): Column[] {
  let shown = [...columns];
  const needed = (tight: boolean) => 2 + 3 + 1 + gap + (tight ? tightTitle : titleLeast) + gap + shown.reduce((total, column) => total + (tight && table[column].share ? tightName : table[column].least) + gap, 0);
  const spare = (column: Column) => column !== "time" && column !== "artist" && !keep.includes(column);
  while (shown.length && needed(!shown.some(spare) && shown.some(column => keep.includes(column))) > cells) {
    const drop = shown.findLast(spare) ?? (shown.includes("artist") && !keep.includes("artist") ? "artist" : shown.findLast(column => column !== "time") ?? "time");
    shown = shown.filter(column => column !== drop);
  }
  return shown;
}

// A list of rows to click or move through with the keys: the sidebar, songs, settings and devices.
export class ClickList extends BoxRenderable {
  rows: Row[] = [];
  index = 0;
  offset = 0;
  private wheel = new Wheel();
  // Wide song lists are tables: one line per song, with these columns after the title.
  columns?: Column[];
  // The columns that stay longest in a narrow list.
  keep: Column[] = [];
  // How the names share the room, where the listener wants other shares than the usual ones.
  widths: Partial<Record<Column | "title", number>> = {};
  // The order the table is in, which its header shows, and the orders a click can give.
  sorted?: { sort: Sort; descending: boolean };
  sortable: Sort[] = [];
  onSort?: (sort: Sort) => void;
  // Opens a row's menu, from a right-click or from the ⋯ at the end of the chosen row.
  onMenu?: (row: Row, at: { x: number; y: number }) => void;
  // Narrow windows show the sidebar as one row of tabs.
  horizontal = false;
  onSelection?: (row: Row) => void;
  onNearEnd?: () => void;

  constructor(renderer: CliRenderer, id: string, public rowHeight = 2) {
    super(renderer, { id, flexGrow: 1, minHeight: 0, width: "100%", overflow: "hidden", focusable: true,
      onMouseScroll: event => { event.stopPropagation(); this.wheel.turn(event, (to, rows, sideways) => { if (this.horizontal) this.move(to); else if (!sideways) this.move(to * rows); }); },
    });
    // Tabs mark the chosen one only while they have the focus.
    for (const event of ["focused", "blurred"]) this.on(event, () => { if (this.horizontal) this.drawRows(); });
  }

  // The rows that fit on screen, for Page Up and Page Down.
  get page() { return Math.max(1, this.columns ? this.height - 2 : Math.floor(this.height / this.rowHeight) - 1); }

  setRows(rows: Row[]) {
    const id = this.rows[this.index]?.id;
    this.rows = rows;
    this.index = this.choosable(Math.max(0, id ? rows.findIndex(row => row.id === id) : 0), 1);
    this.drawRows();
  }
  // Headings are not chosen. The nearest row in the direction of travel is, or the one before it.
  private choosable(index: number, direction: number) {
    for (let at = index; at >= 0 && at < this.rows.length; at += direction) if (!this.rows[at]!.heading) return at;
    for (let at = index; at >= 0 && at < this.rows.length; at -= direction) if (!this.rows[at]!.heading) return at;
    return index;
  }
  selectKey(key: string) {
    const index = this.rows.findIndex(row => row.key === key);
    if (index >= 0) { this.index = index; this.drawRows(); }
  }
  move(delta: number) { this.index = this.choosable(Math.min(Math.max(0, this.rows.length - 1), Math.max(0, this.index + delta)), delta < 0 ? -1 : 1); this.drawRows(); this.onSelection?.(this.rows[this.index]!); }
  activate() { this.rows[this.index]?.activate(); }
  selected(): Row | undefined { return this.rows[this.index]; }
  selectedId() { return this.rows[this.index]?.id; }
  // Where the chosen row is on screen, for a menu opened with a key.
  selectedAt() {
    const row = this.getChildren().find(child => child.id === `${this.id}:row:${this.selectedId()}`) ?? this;
    return { x: row.x + (this.horizontal ? 0 : Math.min(4, Math.max(0, row.width - 1))), y: row.y };
  }
  atEnd() { return this.index >= this.rows.length - 1; }
  protected onResize() { if (this.rows) this.drawRows(); }

  // The pressed row can be one from before the list changed, so it is looked up in the list of now.
  private press(event: MouseEvent, pressed: Row) {
    if (event.button !== 0 && event.button !== 2) return;
    event.stopPropagation();
    const same = this.rows.findIndex(row => row.id === pressed.id && row.key === pressed.key);
    const index = same >= 0 || pressed.key === undefined ? same : this.rows.findIndex(row => row.key === pressed.key), row = this.rows[index];
    if (!row) return;
    this.focus(); this.index = index; this.drawRows(); this.onSelection?.(row);
    if (event.button === 0) row.activate(); else this.onMenu?.(row, { x: event.x, y: event.y });
  }
  // The ⋯ of the chosen row. The other rows keep its cells free, so nothing moves with the choice.
  private menuMark(row: Row, index: number) {
    return new TextRenderable(this.ctx, { id: `${this.id}:menu:${row.id}`, content: index === this.index && row.media ? icon.more : " ", fg: colour.muted, width: 1, height: 1, flexShrink: 0, selectable: false,
      onMouseDown: event => { if (event.button === 0 && index === this.index && row.media) { event.stopPropagation(); this.focus(); this.onMenu?.(row, { x: event.x, y: event.y }); } } });
  }

  drawRows() {
    if (!this.rows || !this.rowHeight) return;
    // The next page loads while the last screen of rows is still ahead.
    if (this.rows.length && this.index >= this.rows.length - 1 - this.page) this.onNearEnd?.();
    clearRows(this);
    if (this.columns) return this.drawTable(this.columns);
    if (this.horizontal) return this.drawTabs();
    const visible = Math.max(1, Math.floor(this.height / this.rowHeight));
    this.keepInView(visible);
    const hearts = this.hearts, leads = this.leads;
    this.rows.slice(this.offset, this.offset + visible).forEach((row, position) => {
      const index = this.offset + position;
      if (row.heading) {
        // A heading stands directly above its rows.
        this.add(new TextRenderable(this.ctx, { id: `${this.id}:heading:${row.id}`, content: fit(row.name, Math.max(1, this.width - 2)), fg: colour.faint, position: "absolute", top: (position + 1) * this.rowHeight - 1, left: 1, width: "100%", height: 1, truncate: true, selectable: false }));
        return;
      }
      const box = new BoxRenderable(this.ctx, {
        id: `${this.id}:row:${row.id}`, position: "absolute", top: position * this.rowHeight, width: "100%", height: this.rowHeight,
        paddingX: 1, flexDirection: "column", backgroundColor: index === this.index ? colour.selected : "transparent",
        onMouseDown: event => this.press(event, row),
      });
      const menu = this.onMenu && row.media ? 2 : 0;
      const inner = Math.max(1, this.width - 2 - menu);
      const indent = (row.lead === undefined ? 0 : leads + 1) + (hearts ? 2 : 0);
      const right = row.right ? fit(row.right, Math.max(1, Math.floor((inner - indent) / 2))) : "", rightWidth = Bun.stringWidth(right);
      const nameRoom = Math.max(1, inner - indent - (right ? rightWidth + 1 : 0));
      const titleText = this.width > 0 ? fit(row.name, nameRoom) : row.name;
      const line = new BoxRenderable(this.ctx, { flexDirection: "row", height: 1, width: "100%", gap: 1 });
      if (row.lead !== undefined) line.add(new TextRenderable(this.ctx, { content: padStart(row.lead, leads), fg: row.leadColour ?? colour.faint, height: 1, flexShrink: 0, selectable: false }));
      if (hearts) line.add(this.heart(row));
      line.add(new TextRenderable(this.ctx, { content: titleText, fg: row.active ? colour.accent : row.faint ? colour.faint : colour.text, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, height: 1, truncate: true, wrapMode: "none", selectable: false }));
      if (right) line.add(new TextRenderable(this.ctx, { content: right, fg: colour.muted, height: 1, flexShrink: 0, selectable: false }));
      if (menu) line.add(this.menuMark(row, index));
      box.add(line);
      if (this.rowHeight > 1) {
        const desc = row.description ?? "";
        const descText = this.width > 0 ? fit(desc, Math.max(1, inner - indent)) : desc;
        box.add(new TextRenderable(this.ctx, { content: descText, fg: colour.muted, flexShrink: 1, minWidth: 0, height: 1, truncate: true, wrapMode: "none", selectable: false, marginLeft: indent }));
      }
      this.add(box);
    });
  }

  private keepInView(visible: number) {
    if (this.index < this.offset) this.offset = this.index;
    if (this.index >= this.offset + visible) this.offset = this.index - visible + 1;
    this.offset = Math.max(0, Math.min(this.offset, this.rows.length - visible));
    // The first row shows with the heading above it.
    if (this.offset === 1 && this.rows[0]?.heading && this.index < visible) this.offset = 0;
  }

  // The heart of a favourite, in cells of its own in front of the names, so hearts line up.
  private heart(row: Row) { return new TextRenderable(this.ctx, { content: row.loved ? icon.heart : " ", fg: colour.heart, width: 1, height: 1, flexShrink: 0, selectable: false }); }
  // The cells of the widest number or icon in front of the rows, so every name starts at the same place.
  private get leads() { return this.rows.reduce((most, row) => Math.max(most, Bun.stringWidth(row.lead ?? "")), 1); }
  private get hearts() { return this.rows.some(row => row.hearts || row.loved); }

  // One line of names. When they do not all fit, it scrolls to show the chosen one, and arrows at
  // the ends lead to the rest. The open view is underlined. A name wider than the line is cut to
  // fit, so the chosen tab always shows and can be clicked.
  private drawTabs() {
    // The first drawing comes before the line has its width.
    if (this.width <= 0) return;
    const measure = (room: number) => this.rows.map((row, index) => {
      const lead = row.lead ? Bun.stringWidth(row.lead) + 1 : 0;
      const name = fit(row.name, Math.max(1, room - lead - 2));
      return { row, index, name, width: Bun.stringWidth(name) + lead + 2 };
    }).filter(tab => !tab.row.heading);
    let tabs = measure(this.width), room = this.width, edge = 0;
    const cells = (from: number, to: number) => tabs.slice(from, to).reduce((sum, tab) => sum + tab.width + 1, -1);
    // Both ends keep two cells for the arrows, so the names stay in place when one appears.
    if (cells(0, tabs.length) > room && room >= 12) { edge = 2; room -= 4; tabs = measure(room); }
    const at = tabs.findIndex(tab => tab.index === this.index);
    let first = Math.min(this.offset, Math.max(0, at));
    while (first < at && cells(first, at + 1) > room) first++;
    // No room stays empty at the end while names are hidden at the start.
    while (first > 0 && cells(first - 1, tabs.length) <= room) first--;
    this.offset = first;
    let last = first + 1;
    while (last < tabs.length && cells(first, last + 1) <= room) last++;
    const arrow = (id: string, glyph: string, left: number, to: number, offset: number) => this.add(new TextRenderable(this.ctx, { id: `${this.id}:${id}`, content: glyph, fg: colour.accent, position: "absolute", top: 0, left, width: 1, height: 1, selectable: false,
      onMouseDown: event => { if (event.button !== 0) return; event.stopPropagation(); this.focus(); this.index = to; this.offset = offset; this.drawRows(); this.onSelection?.(this.rows[to]!); } }));
    if (edge && first > 0) arrow("before", icon.left, 0, tabs[first - 1]!.index, 0);
    if (edge && last < tabs.length) arrow("after", icon.right, this.width - 1, tabs[last]!.index, last);
    let left = edge;
    for (const tab of tabs.slice(first, last)) {
      const { row, index } = tab;
      const box = new BoxRenderable(this.ctx, { id: `${this.id}:row:${row.id}`, position: "absolute", top: 0, left, width: tab.width, height: 1, paddingX: 1, flexDirection: "row", gap: 1,
        backgroundColor: index === this.index && this.focused ? colour.selected : "transparent",
        onMouseDown: event => this.press(event, row) });
      if (row.lead) box.add(new TextRenderable(this.ctx, { content: row.lead, fg: row.leadColour ?? colour.faint, height: 1, flexShrink: 0, selectable: false }));
      box.add(new TextRenderable(this.ctx, { content: tab.name, fg: row.active ? colour.accent : row.faint ? colour.faint : colour.muted, attributes: row.active ? TextAttributes.UNDERLINE : 0, height: 1, flexShrink: 0, selectable: false }));
      this.add(box);
      left += tab.width + 1;
    }
  }

  // A header line names the columns, and a click on a name sorts by it. The title takes four parts
  // of the room that is left, an artist or album three, and a genre two, or what widths says.
  private drawTable(wanted: Column[]) {
    const most = (text: (row: Row) => string | undefined, least: number) => this.rows.reduce((max, row) => Math.max(max, Bun.stringWidth(text(row) ?? "")), least);
    const menu = this.onMenu ? 1 + gap : 0, hearts = this.hearts, lead = this.leads;
    // A window resized a moment ago can be narrower than the columns were chosen for.
    const columns = fitColumns(wanted, Math.max(this.width - menu, 0) || 200, this.keep);
    const cell = (row: Row, column: Column) => column === "time" ? row.right : row[column];
    const widths = new Map<Column, number>(columns.map(column => [column, table[column].share ? 0 : column === "time" ? most(row => row.right, table.time.least) : table[column].least]));
    const shareOf = (column: Column) => table[column].share && (this.widths[column] ?? table[column].share);
    const shares = columns.reduce((total, column) => total + (shareOf(column) ?? 0), this.widths.title ?? 4);
    const free = Math.max(1, this.width - 2 - menu - lead - gap - (hearts ? 1 + gap : 0) - columns.reduce((total, column) => total + widths.get(column)! + gap, 0));
    let title = free;
    for (const column of columns) { const share = shareOf(column); if (share) { const cells = Math.max(1, Math.floor(free * share / shares)); widths.set(column, cells); title -= cells; } }
    title = Math.max(1, title);
    const numeric = (column: Column) => !table[column].share && column !== "added";
    const text = (content: string | StyledText, width: number, tint: string, more: Record<string, unknown> = {}) => new TextRenderable(this.ctx, { content, fg: tint, width, height: 1, flexShrink: 0, truncate: true, wrapMode: "none", selectable: false, ...more });
    const row = (top: number, options: Record<string, unknown> = {}) => { const box = new BoxRenderable(this.ctx, { position: "absolute", top, width: "100%", height: 1, paddingX: 1, flexDirection: "row", gap, ...options }); this.add(box); return box; };

    const header = row(0, { id: `${this.id}:header` });
    const heading = (id: string, name: string, sort: Sort | undefined, width: number, end = false) => {
      const active = !!sort && this.sorted?.sort === sort, can = !!sort && this.sortable.includes(sort) && !!this.onSort;
      const arrow = active ? this.sorted!.descending ? "↓" : "↑" : "", label = arrow && Bun.stringWidth(name) + 2 <= width ? `${name} ${arrow}` : name;
      return text(end ? label.padStart(width) : label, width, active ? colour.accent : colour.faint, { id: `${this.id}:sort:${id}`, onMouseDown: (event: MouseEvent) => { if (event.button === 0 && can) { event.stopPropagation(); this.onSort!(sort!); } } });
    };
    header.add(text("#".padStart(lead), lead, colour.faint));
    if (hearts) header.add(text(" ", 1, colour.faint));
    header.add(heading("title", "Title", "title", title));
    for (const column of columns) header.add(heading(column, table[column].name, table[column].sort, widths.get(column)!, numeric(column)));

    const visible = Math.max(1, this.height - 1);
    this.keepInView(visible);
    this.rows.slice(this.offset, this.offset + visible).forEach((item, position) => {
      const index = this.offset + position;
      const box = row(position + 1, { id: `${this.id}:row:${item.id}`, backgroundColor: index === this.index ? colour.selected : "transparent", onMouseDown: (event: MouseEvent) => this.press(event, item) });
      box.add(text(padStart(item.lead ?? "", lead), lead, item.leadColour ?? colour.faint));
      if (hearts) box.add(this.heart(item));
      box.add(text(fit(item.name, title), title, item.active ? colour.accent : colour.text));
      for (const column of columns) {
        const width = widths.get(column)!, value = fit(cell(item, column) ?? "", width);
        box.add(text(numeric(column) ? value.padStart(width) : value, width, colour.muted));
      }
      if (menu) box.add(this.menuMark(item, index));
    });
  }
}
