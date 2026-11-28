import { BoxRenderable, TextRenderable, TextAttributes, type CliRenderer, type MouseEvent } from "@opentui/core";
import { colour } from "../theme";
import { fit, titled, type Column, type Row } from "./widgets";

// A list of rows to click or move through with the keys: the sidebar, songs, settings and devices.
export class ClickList extends BoxRenderable {
  rows: Row[] = [];
  index = 0;
  offset = 0;
  // Wide song lists are tables: one line per song, with these columns between title and time.
  columns?: Column[];
  // Narrow windows show the sidebar as one row of tabs.
  horizontal = false;
  onSelection?: (row: Row) => void;
  onNearEnd?: () => void;

  constructor(renderer: CliRenderer, id: string, public rowHeight = 2) {
    super(renderer, { id, flexGrow: 1, minHeight: 0, width: "100%", overflow: "hidden", focusable: true,
      onMouseScroll: event => { event.stopPropagation(); this.move(event.scroll?.direction === "up" ? -3 : 3); },
    });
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
  move(delta: number) { this.index = this.choosable(Math.min(Math.max(0, this.rows.length - 1), Math.max(0, this.index + delta)), delta < 0 ? -1 : 1); this.drawRows(); this.onSelection?.(this.rows[this.index]); }
  activate() { this.rows[this.index]?.activate(); }
  selectedId() { return this.rows[this.index]?.id; }
  atEnd() { return this.index >= this.rows.length - 1; }
  protected onResize() { if (this.rows) this.drawRows(); }
  protected onFocus() { if (this.horizontal) this.drawRows(); }
  protected onBlur() { if (this.horizontal) this.drawRows(); }
  drawRows() {
    if (!this.rows || !this.rowHeight) return;
    // The next page loads while the last screen of rows is still ahead.
    if (this.rows.length && this.index >= this.rows.length - 1 - this.page) this.onNearEnd?.();
    for (const child of this.getChildren()) { this.remove(child); child.destroyRecursively(); }
    if (this.columns) return this.drawTable(this.columns);
    if (this.horizontal) return this.drawTabs();
    const visible = Math.max(1, Math.floor(this.height / this.rowHeight));
    if (this.index < this.offset) this.offset = this.index;
    if (this.index >= this.offset + visible) this.offset = this.index - visible + 1;
    this.offset = Math.min(this.offset, Math.max(0, this.rows.length - visible));
    this.rows.slice(this.offset, this.offset + visible).forEach((row, position) => {
      const index = this.offset + position;
      if (row.heading) {
        this.add(new TextRenderable(this.ctx, { id: `${this.id}:heading:${row.id}`, content: row.name, fg: colour.faint, position: "absolute", top: position * this.rowHeight, left: 1, width: "100%", height: 1, truncate: true, selectable: false }));
        return;
      }
      const box = new BoxRenderable(this.ctx, {
        id: `${this.id}:row:${row.id}`, position: "absolute", top: position * this.rowHeight, width: "100%", height: this.rowHeight,
        paddingX: 1, flexDirection: "column", backgroundColor: index === this.index ? colour.selected : "transparent",
        onMouseDown: event => {
          if (event.button !== 0) return;
          event.stopPropagation(); this.focus(); this.index = index; this.drawRows(); row.activate();
        },
      });
      const inner = Math.max(1, this.width - 2);
      const leadWidth = row.lead === undefined ? 0 : Bun.stringWidth(row.lead);
      const indent = row.lead === undefined ? 0 : leadWidth + 1;
      const rightWidth = row.right ? Bun.stringWidth(row.right) : 0;
      const nameRoom = Math.max(1, inner - indent - (row.right ? rightWidth + 1 : 0));
      const titleText = this.width > 0 ? fit(row.name, Math.max(1, nameRoom - (row.loved ? 2 : 0))) : row.name;
      const line = new BoxRenderable(this.ctx, { flexDirection: "row", height: 1, width: "100%", gap: 1 });
      if (row.lead !== undefined) line.add(new TextRenderable(this.ctx, { content: row.lead, fg: row.leadColour ?? colour.faint, height: 1, flexShrink: 0, selectable: false }));
      line.add(new TextRenderable(this.ctx, { content: titled(titleText, row.loved, row.active ? colour.accent : row.faint ? colour.faint : colour.text), flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, height: 1, truncate: true, wrapMode: "none", selectable: false }));
      if (row.right) line.add(new TextRenderable(this.ctx, { content: row.right, fg: colour.muted, height: 1, flexShrink: 0, selectable: false }));
      box.add(line);
      if (this.rowHeight > 1) {
        const desc = row.description ?? "";
        const descText = this.width > 0 ? fit(desc, Math.max(1, inner - indent)) : desc;
        box.add(new TextRenderable(this.ctx, { content: descText, fg: colour.muted, flexShrink: 1, minWidth: 0, height: 1, truncate: true, wrapMode: "none", selectable: false, marginLeft: indent }));
      }
      this.add(box);
    });
  }

  // One line of names, scrolled so the chosen one shows. The open view is underlined. A name
  // wider than the line is cut to fit, so the chosen tab always shows and can be clicked.
  private drawTabs() {
    const tabs = this.rows.map((row, index) => {
      const lead = row.lead ? Bun.stringWidth(row.lead) + 1 : 0;
      const name = fit(row.name, Math.max(1, this.width - lead - 2));
      return { row, index, name, width: Bun.stringWidth(name) + lead + 2 };
    }).filter(tab => !tab.row.heading);
    const at = tabs.findIndex(tab => tab.index === this.index);
    let first = Math.min(this.offset, Math.max(0, at));
    const fits = (from: number) => tabs.slice(from, at + 1).reduce((sum, tab) => sum + tab.width + 1, 0) <= this.width;
    while (first < at && !fits(first)) first++;
    this.offset = first;
    let left = 0;
    for (const tab of tabs.slice(first)) {
      if (left > 0 && left + tab.width > this.width) break;
      const { row, index } = tab;
      const box = new BoxRenderable(this.ctx, { id: `${this.id}:row:${row.id}`, position: "absolute", top: 0, left, width: tab.width, height: 1, paddingX: 1, flexDirection: "row", gap: 1,
        backgroundColor: index === this.index && this.focused ? colour.selected : "transparent",
        onMouseDown: event => { if (event.button !== 0) return; event.stopPropagation(); this.focus(); this.index = index; this.drawRows(); row.activate(); } });
      if (row.lead) box.add(new TextRenderable(this.ctx, { content: row.lead, fg: row.leadColour ?? colour.faint, height: 1, flexShrink: 0, selectable: false }));
      box.add(new TextRenderable(this.ctx, { content: tab.name, fg: row.active ? colour.accent : row.faint ? colour.faint : colour.muted, attributes: row.active ? TextAttributes.UNDERLINE : 0, height: 1, flexShrink: 0, selectable: false }));
      this.add(box);
      left += tab.width + 1;
    }
  }

  // A header line names the columns. Title, artist, and album share the width 4:3:3. The year
  // takes four cells and the time at least five (more for hour-long tracks).
  private drawTable(columns: Column[]) {
    const lead = this.rows.reduce((max, row) => Math.max(max, Bun.stringWidth(row.lead ?? "")), 1);
    const timeWidth = this.rows.reduce((max, row) => Math.max(max, Bun.stringWidth(row.right ?? "")), 5);
    const shared = columns.filter(column => column !== "year") as ("artist" | "album")[];
    const gap = 2, fixed = columns.includes("year") ? 4 : 0;
    const free = Math.max(shared.length + 1, this.width - 2 - lead - timeWidth - fixed - gap * (columns.length + 2));
    const share = Math.floor(free * 3 / (4 + 3 * shared.length));
    const widths = { name: free - share * shared.length, artist: share, album: share, year: 4 };
    const line = (top: number, cells: { lead: string; leadColour?: string; name: string; loved?: boolean; nameColour: string; artist?: string; album?: string; year?: string; right: string; tint: string }, options: Record<string, unknown> = {}) => {
      const box = new BoxRenderable(this.ctx, { position: "absolute", top, width: "100%", height: 1, paddingX: 1, flexDirection: "row", gap, ...options });
      box.add(new TextRenderable(this.ctx, { content: cells.lead.padStart(lead), fg: cells.leadColour ?? colour.faint, width: lead, height: 1, flexShrink: 0, selectable: false }));
      box.add(new TextRenderable(this.ctx, { content: titled(fit(cells.name, Math.max(1, widths.name - (cells.loved ? 2 : 0))), cells.loved, cells.nameColour), width: widths.name, height: 1, flexShrink: 0, selectable: false }));
      for (const column of columns) box.add(new TextRenderable(this.ctx, { content: column === "year" ? (cells.year ?? "").padStart(4) : fit(cells[column] ?? "", widths[column]), fg: cells.tint, width: widths[column], height: 1, flexShrink: 0, selectable: false }));
      box.add(new TextRenderable(this.ctx, { content: cells.right.padStart(timeWidth), fg: cells.tint, width: timeWidth, height: 1, flexShrink: 0, selectable: false }));
      this.add(box);
      return box;
    };
    line(0, { lead: "#", name: "Title", nameColour: colour.faint, artist: "Artist", album: "Album", year: "Year", right: "Time", tint: colour.faint });
    const visible = Math.max(1, this.height - 1);
    if (this.index < this.offset) this.offset = this.index;
    if (this.index >= this.offset + visible) this.offset = this.index - visible + 1;
    this.offset = Math.min(this.offset, Math.max(0, this.rows.length - visible));
    this.rows.slice(this.offset, this.offset + visible).forEach((row, position) => {
      const index = this.offset + position;
      line(position + 1, {
        lead: row.lead ?? "", leadColour: row.leadColour, name: row.name, loved: row.loved, nameColour: row.active ? colour.accent : colour.text,
        artist: row.artist, album: row.album, year: row.year, right: row.right ?? "", tint: colour.muted,
      }, {
        id: `${this.id}:row:${row.id}`, backgroundColor: index === this.index ? colour.selected : "transparent",
        onMouseDown: (event: MouseEvent) => {
          if (event.button !== 0) return;
          event.stopPropagation(); this.focus(); this.index = index; this.drawRows(); row.activate();
        },
      });
    });
  }
}
