import { BoxRenderable, ImageRenderable, NativeImage, StyledText, TextRenderable, bg, fg, resolveImageRenderProtocol, type CliRenderer } from "@opentui/core";
import { colour, icon, paper, type IconName } from "./theme";
import { cellPixels } from "./widgets";

// The playback buttons. Large ones are three rows tall, and medium ones are drawn two rows tall in
// the middle of the same three rows, which all answer a click. Terminals that show images get them drawn
// at the screen's own pixels. The others get the same shapes from quarter blocks, which every
// monospaced font has. Small ones are one row and three cells wide, so they are easy to hit.
export type Shape = "play" | "pause" | "previous" | "next" | "rewind" | "forward" | "shuffle" | "repeat" | "repeatOne" | "note";

export type Size = "large" | "medium" | "small";
// How much of the three rows the drawing fills, as an image and in quarter blocks. The blocks have
// no circle around them and lose their shape when they are too small.
const scales = { large: { image: 1, blocks: 1.75 }, medium: { image: 0.7, blocks: 1.4 } };

type Point = readonly [number, number];
// Shapes are drawn around 0,0 and reach from -1 to 1 down the button's three rows.
const bar = (x: number, y: number, left: number, right: number, half: number) => x >= left && x <= right && Math.abs(y) <= half;
// A triangle that points right from left to tip.
const arrow = (x: number, y: number, left: number, tip: number, half: number) => x >= left && x <= tip && Math.abs(y) <= half * (tip - x) / (tip - left);
function stroke(x: number, y: number, points: readonly Point[], half: number) {
  for (let index = 1; index < points.length; index++) {
    const [ax, ay] = points[index - 1]!, [bx, by] = points[index]!, dx = bx - ax, dy = by - ay;
    const along = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    if (Math.hypot(x - ax - along * dx, y - ay - along * dy) <= half) return true;
  }
  return false;
}
const shapes: Record<Shape, (x: number, y: number) => boolean> = {
  play: (x, y) => arrow(x, y, -0.27, 0.47, 0.44),
  pause: (x, y) => bar(x, y, -0.34, -0.11, 0.4) || bar(x, y, 0.11, 0.34, 0.4),
  next: (x, y) => arrow(x, y, -0.5, 0.26, 0.44) || bar(x, y, 0.3, 0.46, 0.44),
  previous: (x, y) => shapes.next(-x, y),
  forward: (x, y) => arrow(x, y, -0.6, 0.02, 0.42) || arrow(x, y, 0.02, 0.64, 0.42),
  rewind: (x, y) => shapes.forward(-x, y),
  shuffle: (x, y) => [1, -1].some(side => stroke(x, y * side, [[-0.52, -0.26], [-0.28, -0.26], [0.12, 0.26], [0.34, 0.26]], 0.065) || arrow(x, y * side - 0.26, 0.3, 0.58, 0.19)),
  repeat: (x, y) => [1, -1].some(side => stroke(x * side, y * side, [[-0.5, 0.04], [-0.5, -0.14], [-0.36, -0.3], [0.22, -0.3]], 0.065) || arrow(x * side, y * side + 0.3, 0.2, 0.48, 0.19)),
  // Two quavers under one beam, with the same width at both sides of the middle.
  note: (x, y) => [-0.25, 0.25].some(head => Math.hypot((x - head) / 1.3, y - 0.31) <= 0.13 || bar(x, y + 0.07, head + 0.09, head + 0.17, 0.38)) || bar(x, y + 0.36, -0.16, 0.42, 0.09),
  repeatOne: (x, y) => shapes.repeat(x, y) || bar(x, y, -0.01, 0.09, 0.15) || stroke(x, y, [[-0.08, -0.08], [0.02, -0.13]], 0.045),
};

const channels = (hex: string) => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];

// Play and pause sit on a filled circle. Everything else is the shape alone, with a dot under
// shuffle and repeat while they are on. ground fills what is left. Without it the terminal shows.
export function drawShape(shape: Shape, width: number, height: number, tint: string, options: { ink?: string; dot?: boolean; ground?: string; scale?: number } = {}) {
  const pixels = new Uint8Array(width * height * 4), fill = channels(tint), ink = channels(options.ink ?? tint), inside = shapes[shape];
  const ground = options.ground ? channels(options.ground) : undefined;
  const middle = height / 2, unit = middle * (options.scale ?? 1), samples = 4;
  for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) {
    let filled = 0, drawn = 0;
    for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
      const x = (px + (sx + 0.5) / samples - width / 2) / unit, y = (py + (sy + 0.5) / samples - middle) / unit;
      if (inside(x, y)) drawn++;
      else if (options.ink ? Math.hypot(x, y) <= 0.96 : options.dot && Math.hypot(x, y - 0.68) <= 0.075) filled++;
    }
    const total = filled + drawn;
    if (!total && !ground) continue;
    const at = (py * width + px) * 4, all = samples * samples, weight = ground ? all : total;
    for (let channel = 0; channel < 3; channel++) pixels[at + channel] = Math.round((fill[channel]! * filled + ink[channel]! * drawn + (ground ? ground[channel]! * (all - total) : 0)) / weight);
    pixels[at + 3] = Math.round(weight / all * 255);
  }
  return pixels;
}

const quarters = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";
// The shape in quarter blocks.
export function blockShape(shape: Shape, width: number, rows: number, scale: number) {
  const inside = shapes[shape], unit = rows / 2;
  const covered = (left: number, top: number) => {
    let hits = 0;
    for (let sy = 0; sy < 6; sy++) for (let sx = 0; sx < 6; sx++) {
      // A cell is half as wide as it is tall, so a quarter is a quarter of a row wide and half a row tall.
      const x = (left + (sx + 0.5) / 6 * 0.25 - width / 4) / unit / scale, y = (top + (sy + 0.5) / 6 * 0.5 - unit) / unit / scale;
      if (inside(x, y)) hits++;
    }
    return hits >= 18;
  };
  return Array.from({ length: rows }, (_, row) => Array.from({ length: width }, (_, column) => {
    let bits = 0;
    for (let quarter = 0; quarter < 4; quarter++) if (covered(column / 2 + (quarter & 1) * 0.25, row + (quarter >> 1) * 0.5)) bits |= 1 << quarter;
    return quarters[bits];
  }).join("").trimEnd());
}

const glyphs: Record<Exclude<Shape, "note">, IconName> = { play: "play", pause: "pause", previous: "previous", next: "next", rewind: "rewind", forward: "forward", shuffle: "shuffle", repeat: "repeat", repeatOne: "repeatOne" };

export class Control extends BoxRenderable {
  private shown: Size = "small";
  private hovered = false;
  private shape: Exclude<Shape, "note">;
  private lit = false;
  private image?: ImageRenderable;
  private lines: TextRenderable[] = [];
  private painted = "";

  constructor(private terminal: CliRenderer, readonly name: string, shape: Exclude<Shape, "note">, action: () => void) {
    super(terminal, { id: name, position: "absolute", height: 1, width: 3,
      onMouseDown: event => { if (event.button === 0) { event.stopPropagation(); action(); } },
      onMouseOver: () => { this.hovered = true; this.paint(); }, onMouseOut: () => { this.hovered = false; this.paint(); } });
    this.shape = shape;
  }

  private get main() { return this.name === "play-pause"; }
  private get toggle() { return this.name === "shuffle" || this.name === "repeat"; }
  private get large() { return this.shown !== "small"; }
  // The cells the button takes. Play has a circle, which is as wide as it is tall.
  static cells(name: string, size: Size) { return size === "small" ? 3 : size === "large" && name === "play-pause" ? 7 : 5; }

  set(shape: Exclude<Shape, "note">, on = false) { this.shape = shape; this.lit = on; this.paint(); }
  size(size: Size) { this.shown = size; this.width = Control.cells(this.name, size); this.height = this.large ? 3 : 1; this.paint(); }

  // Runs again when the terminal says what it can show or its cells change size.
  paint() {
    if (this.isDestroyed) return;
    const tint = this.main ? colour.accent : this.hovered ? colour.text : this.toggle && this.lit ? colour.accent : colour.muted;
    const terminal = this.terminal, cell = cellPixels(terminal), cells = Control.cells(this.name, this.shown), scale = this.shown === "medium" ? scales.medium : scales.large;
    const drawn = this.large && !!cell && resolveImageRenderProtocol("auto", terminal.capabilities, true) === "kitty";
    const w = drawn ? Math.max(1, Math.round(cells * cell!.width)) : 0, h = drawn ? Math.max(1, Math.round(3 * cell!.height)) : 0;
    const key = [this.shape, this.lit, tint, this.shown, w, h, this.main && this.hovered].join();
    if (key === this.painted) return;
    this.painted = key;
    if (drawn && w * h < 4e6) {
      this.clear("lines");
      const pixels = drawShape(this.shape, w, h, this.main && this.hovered ? colour.text : tint, { ...this.main ? { ink: colour.ink } : { dot: this.lit }, ground: paper.fill, scale: scale.image });
      const picture = NativeImage.fromRgba(pixels, w, h);
      if (!this.image) { this.image = new ImageRenderable(terminal, { position: "absolute", left: 0, top: 0, width: cells, height: 3, fit: "fill", source: picture }); this.add(this.image); }
      else this.image.source = picture;
      // The image keeps its own reference, and frees the picture before this one.
      picture.dispose();
      return;
    }
    this.clear("image");
    const rows = this.large && !this.toggle ? blockShape(this.shape, cells, 3, scale.blocks) : undefined;
    const glyph = icon[this.toggle && !this.lit ? this.shape === "shuffle" ? "shuffleOff" : "repeatOff" : glyphs[this.shape]];
    // The small play button is a filled tag, so it stands out as the large one does.
    const content = rows ? rows.map(row => new StyledText([fg(this.main && this.hovered ? colour.text : tint)(row || " ")]))
      : this.large ? [new StyledText([fg(tint)(" ")]), new StyledText([fg(tint)(`  ${glyph}`)]), new StyledText([fg(tint)(" ")])]
      : this.main ? [new StyledText([fg(tint)(icon.capLeft), bg(tint)(fg(colour.ink)(glyph)), fg(tint)(icon.capRight)])]
      : [new StyledText([fg(tint)(` ${glyph} `)])];
    while (this.lines.length > content.length) { const line = this.lines.pop()!; this.remove(line); line.destroy(); }
    content.forEach((text, row) => {
      if (!this.lines[row]) { this.lines[row] = new TextRenderable(terminal, { position: "absolute", left: 0, top: row, width: cells, height: 1, wrapMode: "none", selectable: false }); this.add(this.lines[row]); }
      this.lines[row].width = cells; this.lines[row].content = text;
    });
  }
  private clear(what: "image" | "lines") {
    if (what === "image" && this.image) { this.remove(this.image); this.image.destroyRecursively(); this.image = undefined; }
    if (what === "lines") for (const line of this.lines.splice(0)) { this.remove(line); line.destroy(); }
  }
}
