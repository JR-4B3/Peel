import { BoxRenderable, InputRenderable, StyledText, TextRenderable, fg, type CliRenderer } from "@opentui/core";
import { sorts, type Model } from "../model";
import type { Suggestion } from "../filter";
import type { Keys } from "./keys";
import { colour, icon } from "./theme";
import { Button, clearRows, fit } from "./widgets";

const separator = 3;

// The values a field can take, such as the years after "year". They stand in the row under the
// filter, which is blank otherwise, so they never cover the list or move it.
class Values {
  readonly row: BoxRenderable;
  index = -1;
  private found: Suggestion[] = [];
  private first = 0;
  private dismissed = false;
  constructor(private ctx: CliRenderer, private input: InputRenderable, private find: () => Suggestion[], private take: (value: Suggestion) => void) {
    // The values start under the filter's text.
    this.row = new BoxRenderable(ctx, { id: "filter-values", height: 1, width: "100%", flexShrink: 0, overflow: "hidden", onSizeChange: () => this.draw() });
  }

  get open() { return this.found.length > 0; }
  // Runs after each change of the text, the focus or the list.
  update() {
    if (!this.input.focused) this.dismissed = false;
    const chosen = this.found[this.index]?.text;
    this.found = this.input.focused && !this.dismissed ? this.find() : [];
    this.index = chosen === undefined ? -1 : this.found.findIndex(value => value.text === chosen);
    this.draw();
  }
  // Moving left from the first value goes back to the text.
  move(delta: number) { this.index = Math.max(-1, Math.min(this.found.length - 1, this.index + delta)); this.draw(); }
  // Takes the chosen value. False when there is none, so Enter ends the typing.
  choose() { const value = this.found[this.index]; if (value) this.take(value); return !!value; }
  dismiss() { this.dismissed = true; this.index = -1; this.update(); }
  typed() { this.dismissed = false; this.index = -1; }

  private draw() {
    clearRows(this.row);
    const left = 4, room = this.row.width - left - 1;
    if (!this.found.length || room < 4) return;
    const cells = (value: Suggestion) => Math.min(room, Bun.stringWidth(value.label) + 1 + String(value.count).length);
    // The chosen value is always one of those on screen.
    const at = Math.max(0, this.index);
    this.first = Math.min(this.first, at);
    const span = () => this.found.slice(this.first, at + 1).reduce((total, value) => total + cells(value) + separator, -separator);
    while (this.first < at && span() > room) this.first++;
    let x = left;
    for (let index = this.first; index < this.found.length; index++) {
      const value = this.found[index]!, wide = cells(value);
      if (x + wide > left + room) break;
      const count = ` ${value.count}`, chosen = index === this.index;
      this.row.add(new TextRenderable(this.ctx, { id: `filter-value:${value.label}`, position: "absolute", left: x, top: 0, width: wide, height: 1, wrapMode: "none", selectable: false, bg: chosen ? colour.selected : "transparent",
        content: new StyledText([fg(chosen ? colour.accent : colour.text)(fit(value.label, Math.max(1, wide - count.length))), fg(colour.faint)(count)]),
        onMouseDown: event => { if (event.button === 0) { event.stopPropagation(); event.preventDefault(); this.take(value); } } }));
      x += wide + separator;
    }
  }
}

// The row above a list that narrows it: the filter's text, the order, favourites only, and covers
// or a list. Buttons drop their keys, then their words, in narrow rows.
export class FilterBar {
  readonly area: BoxRenderable;
  readonly bar: BoxRenderable;
  readonly input: InputRenderable;
  readonly buttons: Button[];
  readonly values: Values;
  private sort: Button;
  private direction: Button;
  private loved: Button;
  private view: Button;
  // The buttons the open list has use for. A row too narrow for them drops them in this order.
  private wanted: Button[] = [];

  constructor(ctx: CliRenderer, private model: Model, private keys: Keys, ui: { toList(): void; openSort(): void; toggleView(): void }) {
    this.bar = new BoxRenderable(ctx, { id: "filter-row", height: 1, width: "100%", flexDirection: "row", gap: 2, paddingX: 1, flexShrink: 0, overflow: "hidden", onSizeChange: () => this.fit() });
    this.bar.add(new TextRenderable(ctx, { content: icon.filter, fg: colour.muted, width: 1, height: 1, flexShrink: 0, selectable: false }));
    this.input = new InputRenderable(ctx, { id: "filter", flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 8, placeholder: "Filter", textColor: colour.text, placeholderColor: colour.faint, backgroundColor: "transparent", focusedBackgroundColor: "transparent" } as any);
    this.input.on("input", (value: string) => { this.values.typed(); void model.setFilter({ text: value }); });
    this.input.on("enter", () => ui.toList());
    // The renderer tells of a new focus before the field has it.
    for (const event of ["focused", "blurred"]) this.input.on(event, () => { this.fit(); this.values.update(); });
    this.bar.add(this.input);
    const button = (id: string, action: () => void, tint: string) => { const made = new Button(ctx, id, " ", "", action, tint); made.flexShrink = 0; this.bar.add(made); return made; };
    this.sort = button("sort", ui.openSort, colour.faint);
    this.direction = button("sort-direction", () => void model.setFilter({ descending: !model.filter.descending }), colour.faint);
    this.loved = button("loved-only", () => void model.setFilter({ loved: !model.filter.loved }), colour.faint);
    this.view = button("toggle-view", ui.toggleView, colour.faint);
    this.buttons = [this.sort, this.direction, this.loved, this.view];
    this.values = new Values(ctx, this.input, () => model.filterSuggestions(12), value => {
      this.input.value = value.text; this.input.cursorOffset = value.text.length;
      void model.setFilter({ text: value.text });
      // A finished value needs no more suggestions until the next key.
      this.values.dismiss();
    });
    this.area = new BoxRenderable(ctx, { id: "filter-bar", flexDirection: "column", height: 2, width: "100%", flexShrink: 0, overflow: "hidden" });
    this.area.add(this.bar); this.area.add(this.values.row);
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
    // A shuffled order has no direction, and only songs and artists have favourites here.
    const orders = sortable.length > 0;
    this.wanted = [...orders && filter.sort !== "shuffled" ? [this.direction] : [], ...model.canShowFavourites ? [this.loved] : [], ...orders ? [this.sort] : [], ...this.asCovers ? [this.view] : []];
    this.fit();
    this.values.update();
  }

  private fit() {
    const width = this.bar.width, end = this.keys.label("filter");
    if (!width) { for (const button of this.buttons) button.visible = this.wanted.includes(button); return; }
    const placeholder = end ? `Filter   ${end}` : "Filter";
    let drop = 0;
    // The padding, the filter glyph with its gap, eight cells of text, and three for each glyph.
    while (drop < this.wanted.length && 2 + 3 + 8 + (this.wanted.length - drop) * 3 > width) drop++;
    const buttons = this.wanted.slice(drop);
    for (const button of this.buttons) button.visible = buttons.includes(button);
    const hint = (button: Button, level: number) => button.hints ? button.hints[Math.min(level, button.hints.length - 1)]! : "";
    for (let level = 0; level < 3; level++) {
      // The padding, the filter glyph, and a gap of two after each part.
      const room = width - 2 - 1 - 2 - buttons.reduce((total, button) => total + button.widthWith(hint(button, level)) + 2, 0);
      if (level < 2 && room < Bun.stringWidth(placeholder)) continue;
      for (const button of buttons) button.setHint(hint(button, level));
      // While it has the cursor, an empty filter shows what it takes.
      const example = this.model.view === "artists" ? "Filter by words, or genre jazz" : "Filter by words, or year 2017";
      const shown = this.input.focused && room > example.length ? example : placeholder;
      if (this.input.placeholder !== shown) this.input.placeholder = shown;
      return;
    }
  }
}
