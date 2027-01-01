import type { CliRenderer, MouseEvent } from "@opentui/core";

// The thumb buttons of a mouse. Terminals report them as buttons 128 and 129. OpenTUI reads only
// the two lowest bits of that number, which makes them a left and a middle click. This takes them
// out before OpenTUI acts on them, and names each press as a key.
export function thumbButtons(renderer: CliRenderer, press: (key: "mouse-back" | "mouse-forward") => void): () => void {
  const target = renderer as unknown as { handleStdinEvent?: (event: { type: string; raw?: string }) => void };
  const handle = target.handleStdinEvent;
  if (!handle) return () => {};
  const mine = (event: { type: string; raw?: string }) => {
    const [, code, end] = event.type === "mouse" ? event.raw?.match(/^\x1b\[<(\d+);\d+;\d+([Mm])$/) ?? [] : [];
    if (!code || Number(code) < 128) return handle.call(renderer, event);
    // Shift, Alt and Ctrl add 4, 8 and 16, and moving with the button held adds 32.
    const button = Number(code) & ~28;
    if (end === "M" && (button === 128 || button === 129)) press(button === 128 ? "mouse-back" : "mouse-forward");
  };
  target.handleStdinEvent = mine;
  return () => { if (target.handleStdinEvent === mine) target.handleStdinEvent = handle; };
}

// Turns the mouse wheel into steps. Terminals report one click of the wheel once or three times in
// a row, and either is one step. A list takes three rows a click while the wheel turns quickly,
// and three for every report while it spins, which is how a long list goes by fast.
export class Wheel {
  private direction?: string;
  private began = -Infinity;
  private ended = -Infinity;
  private spinning = false;

  // step gets the direction, -1 for up and left, and how many rows a list moves.
  turn(event: MouseEvent, step: (direction: -1 | 1, rows: number, sideways: boolean) => void) {
    const direction = event.scroll?.direction, now = performance.now();
    if (!direction) return;
    const turning = direction === this.direction, repeated = turning && now - this.ended < 4;
    let rows = 0;
    if (repeated) rows = this.spinning ? 3 : 0;
    else {
      const since = turning ? now - this.began : Infinity;
      this.spinning = since < 30; rows = since < 60 ? 3 : 1;
      this.direction = direction; this.began = now;
    }
    if (rows) step(direction === "up" || direction === "left" ? -1 : 1, rows, direction === "left" || direction === "right");
    // Drawing takes a while, and the next report of the same click may have waited for it.
    this.ended = performance.now();
  }
}
