import { TextRenderable, type CliRenderer } from "@opentui/core";
import { border, colour } from "./theme";
import { ClearBox } from "./widgets";

export interface Space { x: number; y: number; width: number; height: number }

// A message in a small window above the player that leaves by itself, such as "Added to the queue".
export class Toast {
  private view: ClearBox;
  private text: TextRenderable;
  private timer?: ReturnType<typeof setTimeout>;
  private message = "";

  // spaces returns the areas a message may stand in, the best one first.
  constructor(private renderer: CliRenderer, private spaces: () => Space[]) {
    this.view = new ClearBox(renderer, { id: "toast", position: "absolute", zIndex: 115, visible: false, paddingX: 1, border: true, borderStyle: border.style, borderColor: colour.faint, overflow: "hidden",
      onMouseDown: event => { event.stopPropagation(); event.preventDefault(); this.hide(); } });
    this.text = new TextRenderable(renderer, { id: "toast-text", content: "", fg: colour.text, width: "100%", height: "100%", wrapMode: "word", selectable: false });
    this.view.add(this.text);
    renderer.root.add(this.view);
  }

  show(message: string) {
    this.message = message.trim();
    if (!this.message) return this.hide();
    this.draw();
    clearTimeout(this.timer);
    // Long messages stay longer.
    this.timer = setTimeout(() => this.hide(), Math.min(12000, 3500 + this.message.length * 45));
  }

  // Runs again after the window changed. Long messages wrap. The message takes the first space that
  // holds it whole, and is cut off in the last one if none does.
  draw() {
    if (!this.message || this.view.isDestroyed) return;
    const spaces = this.spaces().filter(space => space.width >= 8 && space.height >= 3);
    const space = spaces.find(space => this.size(space).height <= space.height) ?? spaces.at(-1);
    this.view.visible = !!space;
    if (!space) return;
    const { width, height } = this.size(space), rows = Math.min(height, space.height);
    this.view.width = width; this.view.height = rows;
    this.view.left = space.x + Math.floor((space.width - width) / 2); this.view.top = space.y + space.height - rows;
    this.text.content = this.message;
  }

  private size(space: Space) {
    const most = Math.min(76, space.width) - 4;
    let lines = 1, used = 0;
    for (const word of this.message.split(/\s+/)) {
      const cells = Bun.stringWidth(word);
      if (used && used + 1 + cells > most) { lines++; used = 0; }
      lines += Math.max(0, Math.ceil(cells / most) - 1); used += (used ? 1 : 0) + Math.min(cells, most);
    }
    return { width: (lines > 1 ? most : Math.min(most, Bun.stringWidth(this.message))) + 4, height: lines + 2 };
  }

  hide() { clearTimeout(this.timer); this.message = ""; if (!this.view.isDestroyed) this.view.visible = false; }
  dispose() { this.hide(); this.view.destroyRecursively(); }
}
