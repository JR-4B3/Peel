import { BoxRenderable, InputRenderable, StyledText, TextRenderable, fg, bold, type CliRenderer, type MouseEvent, type TextChunk } from "@opentui/core";
import { Wheel } from "./mouse";
import { border, colour, icon } from "./theme";
import { ClearBox, clearRows, fit } from "./widgets";

// Windows that float over the interface. They never leave the terminal's window: each one takes
// its size from what it shows, stops at the window's edge, and scrolls what does not fit.
export interface Choice {
  id: string; label: string; lead?: string; leadColour?: string;
  // Words after the label, and text at the right edge.
  detail?: string; right?: string;
  // A line above this choice. A heading cannot be chosen.
  group?: boolean; heading?: boolean; active?: boolean; more?: boolean;
  run?: () => void;
  // Right-click or the ⋯ at the right.
  menu?: (at: Anchor) => void;
}
export interface Anchor { x: number; y: number; width?: number; height?: number }
interface PopupOptions {
  id: string; title?: string;
  // Opens below this place, or above it where there is more room. In the middle without one.
  anchor?: () => Anchor | undefined;
  // The least and the most cells it takes.
  width?: number; most?: number;
  // Takes the keys and closes with a click outside. Lists under a text field leave both to it.
  modal?: boolean;
  // The keys that work in it, on its lower line.
  foot?: string;
  closed?: () => void;
}

const width = (text: string) => Bun.stringWidth(text);

export class Popup {
  readonly view: ClearBox;
  private backdrop?: BoxRenderable;
  private levels: { title?: string; choices: Choice[]; index: number }[] = [];
  private offset = 0;
  private wheel = new Wheel();
  private shown: { box: BoxRenderable; index: number }[] = [];
  private isOpen = true;

  constructor(private renderer: CliRenderer, private options: PopupOptions, choices: Choice[], index = 0) {
    if (options.modal) {
      this.backdrop = new BoxRenderable(renderer, { id: `${options.id}-backdrop`, position: "absolute", left: 0, top: 0, width: "100%", height: "100%", zIndex: 118,
        onMouseDown: event => { event.stopPropagation(); event.preventDefault(); this.close(); }, onMouseScroll: event => event.stopPropagation() });
      renderer.root.add(this.backdrop);
    }
    this.view = new ClearBox(renderer, { id: options.id, position: "absolute", zIndex: 120, border: true, borderStyle: border.style, borderColor: options.modal ? colour.accent : colour.faint, titleColor: colour.text, overflow: "hidden",
      onMouseDown: event => { event.stopPropagation(); event.preventDefault(); },
      onMouseScroll: event => { event.stopPropagation(); this.wheel.turn(event, to => this.scroll(to)); } });
    renderer.root.add(this.view);
    this.levels = [{ title: options.title, choices, index: -1 }];
    this.level.index = index < 0 ? -1 : this.choosable(index, 1);
    this.draw();
  }

  private get level() { return this.levels.at(-1)!; }
  get choices() { return this.level.choices; }
  get index() { return this.level.index; }
  get open() { return this.isOpen; }
  get chosen(): Choice | undefined { return this.level.choices[this.level.index]; }

  // New choices for the same list, such as the results for one more letter. The chosen one stays
  // chosen while it is still there.
  setChoices(choices: Choice[], title = this.level.title) {
    const id = this.chosen?.id;
    this.level.choices = choices; this.level.title = title;
    this.level.index = id === undefined ? -1 : choices.findIndex(choice => choice.id === id);
    if (this.options.modal && this.level.index < 0) this.level.index = this.choosable(0, 1);
    this.draw();
  }

  // A second level replaces the first. Back returns to it.
  push(title: string, choices: Choice[]) { this.levels.push({ title, choices, index: -1 }); this.level.index = this.choosable(0, 1); this.offset = 0; this.draw(); }
  back() { if (this.levels.length < 2) return false; this.levels.pop(); this.offset = 0; this.draw(); return true; }

  private choosable(index: number, direction: number) {
    const choices = this.level.choices;
    for (let at = index; at >= 0 && at < choices.length; at += direction) if (!choices[at]!.heading) return at;
    for (let at = index; at >= 0 && at < choices.length; at -= direction) if (!choices[at]!.heading) return at;
    return -1;
  }
  // Under a text field, moving up from the first choice goes back to the field.
  move(delta: number) {
    const last = this.level.choices.length - 1;
    if (last < 0) return;
    const next = this.level.index + delta;
    if (!this.options.modal && next < 0) this.level.index = -1;
    // One step past an end goes on at the other one, as in a menu bar.
    else this.level.index = Math.abs(delta) === 1 && this.options.modal && (next < 0 || next > last) ? this.choosable(next < 0 ? last : 0, delta > 0 ? 1 : -1) : this.choosable(Math.max(0, Math.min(last, next)), delta < 0 ? -1 : 1);
    this.draw();
  }
  private scroll(delta: number) { this.offset += delta; this.draw(false); }
  choose() { this.chosen?.run?.(); }

  // The room for lines, and the line each choice is on. Lines between groups take one each.
  private measure() {
    const lines: (number | "line")[] = [];
    this.level.choices.forEach((choice, index) => { if (choice.group && index) lines.push("line"); lines.push(index); });
    const { terminalWidth: columns, terminalHeight: rows } = this.renderer;
    const wide = Math.max(this.options.width ?? 0, width(this.level.title ?? "") + 6, width(this.options.foot ?? "") + 8, ...this.level.choices.map(choice =>
      2 + (choice.lead ? width(choice.lead) + 2 : 0) + width(choice.label) + (choice.detail ? width(choice.detail) + 2 : 0) + (choice.right ? width(choice.right) + 3 : 0) + (choice.more ? 3 : 0) + (choice.menu ? 3 : 0) + 2));
    const w = Math.max(4, Math.min(wide, this.options.most ?? 64, columns - 2));
    const anchor = this.options.anchor?.();
    const wanted = lines.length + 2;
    if (!anchor) { const h = Math.max(3, Math.min(wanted, rows - 2)); return { lines, w, h, x: Math.max(0, Math.floor((columns - w) / 2)), y: Math.max(0, Math.floor((rows - h) / 2)) }; }
    // The window can have become lower than the place the popup opened at.
    const under = Math.min(rows, anchor.y + (anchor.height ?? 1)), below = rows - under, above = Math.min(rows, anchor.y);
    const down = wanted <= below || below >= above;
    const h = Math.max(3, Math.min(wanted, down ? below : above));
    return { lines, w, h, x: Math.max(0, Math.min(anchor.x, columns - w)), y: Math.max(0, Math.min(down ? under : above - h, rows - h)) };
  }

  // Runs again after the window changed.
  draw(follow = true) {
    if (!this.isOpen) return;
    const { lines, w, h, x, y } = this.measure(), room = h - 2, level = this.level;
    const at = lines.indexOf(level.index);
    if (follow && at >= 0) { if (at < this.offset) this.offset = at; if (at >= this.offset + room) this.offset = at - room + 1; if (at === 1 && this.offset === 1) this.offset = 0; }
    this.offset = Math.max(0, Math.min(this.offset, lines.length - room));
    const view = this.view, inner = w - 2;
    view.left = x; view.top = y; view.width = w; view.height = h;
    view.title = level.title ? ` ${fit(this.levels.length > 1 ? `${icon.left} ${level.title}` : level.title, Math.max(1, w - 6))} ` : undefined;
    view.visible = level.choices.length > 0;
    clearRows(view);
    this.shown = [];
    lines.slice(this.offset, this.offset + room).forEach((line, row) => {
      if (line === "line") { view.add(new TextRenderable(this.renderer, { content: "─".repeat(Math.max(1, inner - 2)), fg: colour.line, position: "absolute", left: 1, top: row, width: Math.max(1, inner - 2), height: 1, selectable: false })); return; }
      const choice = level.choices[line]!;
      const box = new BoxRenderable(this.renderer, { id: `${this.options.id}:${choice.id}`, position: "absolute", left: 0, top: row, width: inner, height: 1,
        onMouseMove: () => { if (!choice.heading && level.index !== line) { level.index = line; this.paint(); } },
        onMouseDown: event => {
          event.stopPropagation(); event.preventDefault();
          if (choice.heading) return;
          level.index = line; this.paint();
          if (choice.menu && (event.button === 2 || event.button === 0 && event.x >= box.x + inner - 3)) choice.menu({ x: event.x, y: event.y });
          else if (event.button === 0) choice.run?.();
        } });
      const text = (content: string | StyledText, left: number, cells: number) => { if (cells > 0) box.add(new TextRenderable(this.renderer, { content, position: "absolute", left, top: 0, width: cells, height: 1, truncate: true, wrapMode: "none", selectable: false })); };
      const lead = choice.lead ? width(choice.lead) + 2 : 0;
      const end = choice.menu ? 3 : choice.more ? 3 : 0, right = choice.right ? Math.min(width(choice.right), Math.max(0, inner - lead - end - 8)) : 0;
      const room = inner - 2 - lead - end - (right ? right + 2 : 0);
      if (choice.lead) text(new StyledText([fg(choice.leadColour ?? colour.muted)(choice.lead)]), 1, lead - 2);
      const label = fit(choice.label, Math.max(1, room)), rest = room - width(label) - 2;
      const chunks: TextChunk[] = [choice.heading ? fg(colour.faint)(label) : choice.active ? fg(colour.accent)(label) : fg(colour.text)(label)];
      if (choice.detail && rest >= 4) chunks.push(fg(colour.faint)(`  ${fit(choice.detail, rest)}`));
      text(new StyledText(chunks), 1 + lead, room);
      if (right) text(new StyledText([fg(colour.muted)(fit(choice.right!, right))]), inner - 1 - end - right, right);
      if (end) text(new StyledText([fg(colour.faint)(choice.menu ? icon.more : icon.right)]), inner - 2, 1);
      view.add(box); this.shown.push({ box, index: line });
    });
    // More choices above or below show as a mark on the border's line.
    const foot = this.options.foot, below = this.offset + room < lines.length;
    view.bottomTitle = foot && width(foot) + 8 <= w ? ` ${foot}${below ? "  ↓" : ""} ` : below ? " ↓ " : undefined; view.bottomTitleAlignment = "right";
    this.paint();
  }
  private paint() { for (const { box, index } of this.shown) box.backgroundColor = index === this.level.index ? colour.selected : "transparent"; }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.view.destroyRecursively(); this.backdrop?.destroyRecursively();
    this.options.closed?.();
  }
}

// A window of text in columns, such as every shortcut or a song's credits. Blocks stay whole: each
// goes to the column that is shortest so far, and the window scrolls when they do not fit.
export interface Block { title: string; lines: { left: string; right?: string }[] }
export class TextWindow {
  private view: ClearBox;
  private backdrop: BoxRenderable;
  private offset = 0;
  private wheel = new Wheel();
  private isOpen = true;

  constructor(private renderer: CliRenderer, private options: { id: string; title: string; blocks: Block[]; column: number; columns: number; closed?: () => void }) {
    this.backdrop = new BoxRenderable(renderer, { id: `${options.id}-backdrop`, position: "absolute", left: 0, top: 0, width: "100%", height: "100%", zIndex: 118,
      onMouseDown: event => { event.stopPropagation(); event.preventDefault(); this.close(); }, onMouseScroll: event => event.stopPropagation() });
    this.view = new ClearBox(renderer, { id: options.id, position: "absolute", zIndex: 120, border: true, borderStyle: border.style, borderColor: colour.accent, title: ` ${options.title} `, titleColor: colour.text, overflow: "hidden",
      onMouseDown: (event: MouseEvent) => { event.stopPropagation(); event.preventDefault(); },
      onMouseScroll: event => { event.stopPropagation(); this.wheel.turn(event, (to, rows) => this.move(to * rows)); } });
    renderer.root.add(this.backdrop); renderer.root.add(this.view);
    this.draw();
  }
  get open() { return this.isOpen; }
  get page() { return Math.max(1, this.view.height - 4); }
  move(delta: number) { this.offset += delta; this.draw(); }

  draw() {
    if (!this.isOpen) return;
    const { terminalWidth: across, terminalHeight: down } = this.renderer, { blocks, column } = this.options, gap = 4;
    const most = Math.max(1, Math.min(this.options.columns, blocks.length, Math.floor((across - 6 + gap) / (column + gap))));
    const cells = Math.max(6, Math.min(column, across - 8));
    // Few columns that still fit the height read better than many short ones.
    let columns: Block[][] = [], tall = 0;
    for (let count = 1; count <= most; count++) {
      columns = Array.from({ length: count }, () => []);
      const heights = columns.map(() => 0);
      for (const block of blocks) { const at = heights.indexOf(Math.min(...heights)); columns[at]!.push(block); heights[at]! += block.lines.length + 2; }
      tall = Math.max(...heights) - 1;
      if (tall <= down - 6) break;
    }
    const w = Math.min(across, columns.length * (cells + gap) - gap + 6), h = Math.max(3, Math.min(down, tall + 4)), room = Math.max(1, h - 4);
    this.offset = Math.max(0, Math.min(this.offset, tall - room));
    const view = this.view;
    view.width = w; view.height = h; view.left = Math.max(0, Math.floor((across - w) / 2)); view.top = Math.max(0, Math.floor((down - h) / 2));
    clearRows(view);
    columns.forEach((list, index) => {
      const lines: StyledText[] = [];
      for (const block of list) {
        if (lines.length) lines.push(new StyledText([fg(colour.text)(" ")]));
        lines.push(new StyledText([bold(fg(colour.accent)(fit(block.title, cells)))]));
        for (const { left, right } of block.lines) {
          const end = right ? fit(right, Math.floor(cells * 0.6)) : "", name = fit(left, cells - (end ? width(end) + 2 : 0));
          lines.push(new StyledText([fg(colour.muted)(name), fg(colour.text)(" ".repeat(Math.max(0, cells - width(name) - width(end))) + end)]));
        }
      }
      lines.slice(this.offset, this.offset + room).forEach((content, row) => view.add(new TextRenderable(this.renderer, { content, position: "absolute", left: 2 + index * (cells + gap), top: 1 + row, width: cells, height: 1, truncate: true, wrapMode: "none", selectable: false })));
    });
    view.bottomTitle = this.offset + room < tall ? " ↓ more " : " Esc closes "; view.bottomTitleAlignment = "right";
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.view.destroyRecursively(); this.backdrop.destroyRecursively();
    this.options.closed?.();
  }
}

// Asks for one line of text, such as a new playlist's name.
export class Prompt {
  readonly input: InputRenderable;
  private view: ClearBox;
  private backdrop: BoxRenderable;
  private isOpen = true;
  constructor(private renderer: CliRenderer, title: string, placeholder: string, private done: (text: string) => void, private closed: () => void) {
    this.backdrop = new BoxRenderable(renderer, { id: "prompt-backdrop", position: "absolute", left: 0, top: 0, width: "100%", height: "100%", zIndex: 118, onMouseDown: event => { event.stopPropagation(); event.preventDefault(); this.close(); } });
    this.view = new ClearBox(renderer, { id: "prompt", position: "absolute", zIndex: 120, height: 3, paddingX: 1, border: true, borderStyle: border.style, borderColor: colour.accent, title: ` ${title} `, titleColor: colour.text, bottomTitle: " ⏎ create  Esc cancel ", bottomTitleAlignment: "right", overflow: "hidden", onMouseDown: event => event.stopPropagation() });
    this.input = new InputRenderable(renderer, { id: "prompt-input", width: "100%", placeholder, textColor: colour.text, placeholderColor: colour.faint, backgroundColor: "transparent", focusedBackgroundColor: "transparent", maxLength: 100 } as any);
    this.view.add(this.input);
    renderer.root.add(this.backdrop); renderer.root.add(this.view);
    this.draw(); this.input.focus();
  }
  get open() { return this.isOpen; }
  draw() {
    const { terminalWidth: columns, terminalHeight: rows } = this.renderer, w = Math.min(50, columns);
    this.view.width = w; this.view.left = Math.floor((columns - w) / 2); this.view.top = Math.max(0, Math.floor(rows / 2) - 2);
  }
  submit() { const text = this.input.value.trim(); if (!text) return; this.close(); this.done(text); }
  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.view.destroyRecursively(); this.backdrop.destroyRecursively();
    this.closed();
  }
}

// The list under a text field while it is typed in: live results under the search field, and what
// a filter can become under the filter. The field keeps the keys. Up and down choose, and Enter
// takes the chosen line, or the field's own text when none is chosen.
export class FieldList {
  private popup?: Popup;
  private dismissed = false;
  constructor(private renderer: CliRenderer, private id: string, private input: InputRenderable, private anchor: () => Anchor & { width: number }, private choices: () => { title?: string; choices: Choice[] }) {}

  get open() { return !!this.popup?.open; }
  // Runs after each change of the text, the focus or the results.
  update() {
    if (!this.input.focused) this.dismissed = false;
    const { title, choices } = this.input.focused && this.input.width > 1 && !this.dismissed ? this.choices() : { choices: [], title: undefined };
    if (!choices.length) { this.popup?.close(); this.popup = undefined; return; }
    if (this.popup) this.popup.setChoices(choices, title ?? "");
    else this.popup = new Popup(this.renderer, { id: this.id, title, anchor: this.anchor, width: Math.min(64, this.anchor().width), most: this.anchor().width }, choices, -1);
  }
  // A field that was hidden has its place only after the next frame. The row it is in calls this then.
  placed() { process.nextTick(() => { if (!this.input.isDestroyed) this.resize(); }); }
  resize() { this.popup?.close(); this.popup = undefined; this.update(); }
  move(delta: number) { this.popup?.move(delta); }
  // Runs the chosen line. False when there is none, so the field's own text counts.
  choose() { if (!this.popup?.chosen) return false; this.popup.choose(); return true; }
  dismiss() { this.dismissed = true; this.update(); }
  typed() { this.dismissed = false; }
  close() { this.popup?.close(); this.popup = undefined; }
}
