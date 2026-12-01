import { EditBuffer, OptimizedBuffer, StyledText, TextBuffer } from "@opentui/core";

// OpenTUI writes control characters to the terminal unchanged. Text on screen comes from other
// devices, nearby Peels that are not paired, Apple and lyrics websites, so a device name such as
// "\x1b]52;c;…\x07" would set the clipboard and "\x1b]0;…\x07" the window title. Every string
// OpenTUI draws loses its control characters here, except tabs and line breaks.
const controls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const hasControls = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

export function printable(text: string) {
  return hasControls.test(text) ? text.replace(controls, "") : text;
}

function cleanStyled(styled: StyledText) {
  if (!styled?.chunks?.some(chunk => hasControls.test(chunk.text) || chunk.link && hasControls.test(chunk.link.url))) return styled;
  return new StyledText(styled.chunks.map(chunk => ({ ...chunk, text: printable(chunk.text), ...chunk.link ? { link: { ...chunk.link, url: printable(chunk.link.url) } } : {} })));
}

function wrap<T extends object>(prototype: T, name: string, clean: (args: any[]) => any[]) {
  const original = (prototype as any)[name];
  if (typeof original !== "function" || original.printable) return;
  const wrapped = function (this: unknown, ...args: any[]) { return original.apply(this, clean(args)); };
  wrapped.printable = true;
  (prototype as any)[name] = wrapped;
}

const first = (args: any[]) => typeof args[0] === "string" ? [printable(args[0]), ...args.slice(1)] : args;
const third = (args: any[]) => typeof args[2] === "string" ? [args[0], args[1], printable(args[2]) || " ", ...args.slice(3)] : args;

wrap(TextBuffer.prototype, "setText", first);
wrap(TextBuffer.prototype, "append", first);
wrap(TextBuffer.prototype, "setStyledText", args => [cleanStyled(args[0]), ...args.slice(1)]);
for (const name of ["setText", "setTextOwned", "replaceText", "replaceTextOwned", "insertText"]) wrap(EditBuffer.prototype, name, first);
wrap(OptimizedBuffer.prototype, "drawText", first);
wrap(OptimizedBuffer.prototype, "setCell", third);
wrap(OptimizedBuffer.prototype, "setCellWithAlphaBlending", third);
wrap(OptimizedBuffer.prototype, "drawChar", args => typeof args[0] === "number" && (args[0] < 32 || args[0] >= 127 && args[0] < 160) ? [32, ...args.slice(1)] : args);
wrap(OptimizedBuffer.prototype, "drawBox", args => typeof args[0]?.title === "string" ? [{ ...args[0], title: printable(args[0].title) }, ...args.slice(1)] : args);
