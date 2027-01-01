import { afterEach, describe, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { ClickList } from "../src/ui/click-list";
import { icon } from "../src/ui/theme";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

async function mountList(width: number, height: number, rowHeight = 1) {
  const setup = await createTestRenderer({ width, height });
  cleanup.push(() => setup.renderer.destroy());
  const list = new ClickList(setup.renderer, "tracks", rowHeight);
  setup.renderer.root.add(list);
  return { ...setup, list };
}

describe("ClickList truncation and alignment", () => {
  const longTitle = "Angels (From Better Man: Original Motion Picture Soundtrack) [feat. Adam Tucker]";

  test.each([48, 56, 70])("long titles truncate with an ellipsis and keep the full duration aligned at %i columns", async width => {
    const { list, flush, captureCharFrame } = await mountList(width, 10, 1);
    list.setRows([
      { id: "0", lead: " 8", name: "Angels", right: "4:25", activate: () => {} },
      { id: "1", lead: " 9", name: longTitle, right: "5:25", activate: () => {} },
      { id: "2", lead: "10", name: longTitle, loved: true, right: "3:33", activate: () => {} },
    ]);
    await flush();
    const lines = captureCharFrame().split("\n");
    const shortLine = lines[0]!;
    const longLine = lines[1]!;
    const lovedLine = lines[2]!;

    const col = (line: string, needle: string) => Bun.stringWidth(line.slice(0, line.indexOf(needle)));

    expect(longLine).toContain("…");
    expect(longLine).toContain("5:25");
    expect(col(longLine, "5:25")).toBe(col(shortLine, "4:25"));

    expect(lovedLine).toContain("…");
    expect(lovedLine).toContain(icon.heart);
    expect(lovedLine).toContain("3:33");
    expect(col(lovedLine, "3:33")).toBe(col(shortLine, "4:25"));
  });

  test("two-line rows align descriptions using display width for Nerd Font icons and truncate long descriptions", async () => {
    const { list, flush, captureCharFrame } = await mountList(50, 10, 2);
    list.setRows([
      {
        id: "0",
        lead: icon.quality,
        name: "Streaming quality",
        right: "High",
        description: "A very long description explaining streaming quality options that must truncate cleanly",
        activate: () => {},
      },
    ]);
    await flush();
    const lines = captureCharFrame().split("\n");
    const titleLine = lines[0]!;
    const descLine = lines[1]!;

    expect(titleLine).toContain("Streaming quality");
    expect(titleLine).toContain("High");
    // Description must start in the same visual column as the title, not shifted by UTF-16 surrogate length.
    expect(Bun.stringWidth(descLine.slice(0, descLine.indexOf("A very long")))).toBe(
      Bun.stringWidth(titleLine.slice(0, titleLine.indexOf("Streaming quality"))),
    );
    expect(descLine).toContain("…");
  });

  test("table mode keeps hour-long durations intact without clipping", async () => {
    const { list, flush, captureCharFrame } = await mountList(100, 10, 1);
    list.columns = ["artist", "album", "time"];
    list.setRows([
      { id: "0", lead: "1", name: "Short Song", artist: "Artist", album: "Album", right: "3:42", activate: () => {} },
      { id: "1", lead: "2", name: longTitle, artist: "Symphony Orchestra", album: "Live Concert", right: "1:02:30", activate: () => {} },
    ]);
    await flush();
    const lines = captureCharFrame().split("\n");
    expect(lines[1]).toContain("3:42");
    expect(lines[2]).toContain("1:02:30");
    expect(lines[2]).toContain("…");
  });
});

test("tabs mark the chosen one only while they have the focus", async () => {
  const { list, flush } = await mountList(60, 1);
  list.horizontal = true; list.setRows(["Home", "Songs"].map(name => ({ id: name, name, activate: () => {} }))); await flush();
  const marked = () => (list.getChildren().find(child => child.id === "tracks:row:Home") as any).backgroundColor.a > 0;
  expect(marked()).toBe(false); list.focus(); expect(marked()).toBe(true); list.blur(); expect(marked()).toBe(false);
});
