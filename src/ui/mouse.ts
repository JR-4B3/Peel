import type { CliRenderer } from "@opentui/core";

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
