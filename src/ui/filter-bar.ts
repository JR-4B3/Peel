import { BoxRenderable, InputRenderable, TextRenderable, type CliRenderer } from "@opentui/core";
import { sorts, type Model } from "../model";
import { fields } from "../filter";
import type { Keys } from "./keys";
import { FieldList } from "./popup";
import { colour, icon } from "./theme";
import { Button } from "./widgets";

// The row above a list that narrows it: the filter's text with suggestions under it, the order,
// favourites only, and covers or a list. Buttons drop their keys, then their words, in narrow rows.
export class FilterBar {
  readonly bar: BoxRenderable;
  readonly input: InputRenderable;
  readonly buttons: Button[];
  readonly list: FieldList;
  private sort: Button;
  private direction: Button;
  private loved: Button;
  private view: Button;
  // The buttons the open list has use for. A row too narrow for them drops them in this order.
  private wanted: Button[] = [];

  constructor(ctx: CliRenderer, private model: Model, private keys: Keys, ui: { toList(): void; openSort(): void; toggleView(): void }) {
    this.bar = new BoxRenderable(ctx, { id: "filter-bar", height: 1, flexDirection: "row", gap: 2, paddingX: 1, flexShrink: 0, marginBottom: 1, overflow: "hidden", onSizeChange: () => { this.fit(); this.list?.placed(); } });
    this.bar.add(new TextRenderable(ctx, { content: icon.filter, fg: colour.muted, width: 1, height: 1, flexShrink: 0, selectable: false }));
    this.input = new InputRenderable(ctx, { id: "filter", flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 8, placeholder: "Filter", textColor: colour.text, placeholderColor: colour.faint, backgroundColor: "transparent", focusedBackgroundColor: "transparent" } as any);
    this.input.on("input", (value: string) => { this.list.typed(); void model.setFilter({ text: value }); });
    this.input.on("enter", () => ui.toList());
    this.bar.add(this.input);
    const button = (id: string, action: () => void, tint: string) => { const made = new Button(ctx, id, " ", "", action, tint); made.flexShrink = 0; this.bar.add(made); return made; };
    this.sort = button("sort", ui.openSort, colour.faint);
    this.direction = button("sort-direction", () => void model.setFilter({ descending: !model.filter.descending }), colour.faint);
    this.loved = button("loved-only", () => void model.setFilter({ loved: !model.filter.loved }), colour.faint);
    this.view = button("toggle-view", ui.toggleView, colour.faint);
    this.buttons = [this.sort, this.direction, this.loved, this.view];
    this.list = new FieldList(ctx, "filter-list", this.input, () => ({ x: this.input.x - 2, y: this.input.y, width: Math.max(44, this.input.width + 2) }), () => ({ title: this.model.filter.text.trim() ? undefined : "Filter by", choices: this.suggestions() }));
  }

  private suggestions() {
    const glyphs = { artist: icon.artist, album: icon.album, title: icon.songs, genre: icon.quality, year: icon.update, added: icon.done, length: icon.play, songs: icon.queue, favourite: icon.heart };
    const typed = this.model.filter.text.trim();
    return this.model.filterSuggestions(8).map(found => ({
      id: found.text, lead: glyphs[found.field], label: found.label, // "Rock" may be an artist or a genre. After "year" every line is a year.
      detail: found.detail ?? (typed.toLowerCase().includes(fields[found.field].names[0]!) ? undefined : found.field),
      right: found.count === undefined ? undefined : String(found.count),
      run: () => {
        this.input.value = found.text; this.input.cursorOffset = found.text.length;
        this.list.typed();
        void this.model.setFilter({ text: found.text });
        // A finished value needs no more suggestions until the next key.
        if (found.count !== undefined || found.field === "favourite") this.list.dismiss();
      },
    }));
  }

  get asCovers() { return this.model.view === "albums" || this.model.view === "artists"; }

  update() {
    const model = this.model, { filter } = model, sortable = model.sortable, key = (action: Parameters<Keys["label"]>[0]) => { const label = this.keys.label(action); return label ? `  ${label}` : ""; };
    if (this.input.value !== filter.text && !this.input.focused) this.input.value = filter.text;
    const order = sorts[filter.sort], covers = model.display === "grid";
        this.sort.hints = [`${order}${key("sort")}`, order, ""];
    this.sort.set(icon.sort, undefined, filter.sort === "playlist" ? colour.faint : colour.accent);
    this.direction.hints = [this.keys.label("reverse"), "", ""];
    this.direction.set(filter.descending ? "↓" : "↑", undefined, filter.descending ? colour.accent : colour.faint);
    this.loved.hints = [`Favourites${key("favourites-only")}`, "Favourites", ""];
    this.loved.set(filter.loved ? icon.heart : icon.heartOutline, undefined, filter.loved ? colour.heart : colour.faint);
    this.view.hints = [`${covers ? "List" : "Covers"}${key("toggle-view")}`, covers ? "List" : "Covers", ""];
    this.view.set(covers ? icon.list : icon.covers, undefined, colour.faint);
    // A shuffled order has no direction, and only songs are favourites here.
    const orders = sortable.length > 0;
    this.wanted = [...orders && filter.sort !== "shuffled" ? [this.direction] : [], ...sortable.includes("length") && model.view !== "favourites" ? [this.loved] : [], ...orders ? [this.sort] : [], ...this.asCovers ? [this.view] : []];
    this.fit();
    this.list.update();
  }

  private fit() {
    const width = this.bar.width, end = this.keys.label("filter");
    if (!width) { for (const button of this.buttons) button.visible = this.wanted.includes(button); return; }
    const texts = ["Filter by artist, year 2017-2020, genre, length <3:00...", "Filter by artist, year, genre...", "Filter"].map(text => end ? `${text}   ${end}` : text);
    let drop = 0;
    // The padding, the filter glyph with its gap, eight cells of text, and three for each glyph.
    while (drop < this.wanted.length && 2 + 3 + 8 + (this.wanted.length - drop) * 3 > width) drop++;
    const buttons = this.wanted.slice(drop);
    for (const button of this.buttons) button.visible = buttons.includes(button);
    const hint = (button: Button, level: number) => button.hints ? button.hints[Math.min(level, button.hints.length - 1)]! : "";
    for (let level = 0; level < 3; level++) {
      // The padding, the filter glyph, and a gap of two after each part.
      const room = width - 2 - 1 - 2 - buttons.reduce((total, button) => total + button.widthWith(hint(button, level)) + 2, 0);
      const text = texts.find(text => Bun.stringWidth(text) <= room);
      if (!text && level < 2) continue;
      for (const button of buttons) button.setHint(hint(button, level));
      const placeholder = text ?? "Filter";
      if (this.input.placeholder !== placeholder) this.input.placeholder = placeholder;
      return;
    }
  }
}
