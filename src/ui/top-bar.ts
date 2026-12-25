import { BoxRenderable, InputRenderable, TextRenderable, type CliRenderer } from "@opentui/core";
import type { Model } from "../model";
import type { Keys } from "./keys";
import { border, colour, icon } from "./theme";
import { Button, fit } from "./widgets";

// The row above the content, in the same frame as the panels: the search field, and at the right
// where the music plays.
export class TopBar {
  readonly bar: BoxRenderable;
  readonly search: InputRenderable;
  readonly devicesButton: Button;
  private glass: TextRenderable;

  constructor(ctx: CliRenderer, private model: Model, private keys: Keys, onSearch: () => void, toggleDevices: () => void) {
    this.bar = new BoxRenderable(ctx, { id: "search-panel", height: 3, flexShrink: 0, flexDirection: "row", gap: 1, paddingX: 1, border: true, borderStyle: border.style, borderColor: colour.faint,
      onMouseDown: event => { if (event.button === 0) { event.stopPropagation(); this.search.focus(); } } });
    this.glass = new TextRenderable(ctx, { content: icon.search, fg: colour.muted, height: 1, width: 1, flexShrink: 0, selectable: false });
    const box = new BoxRenderable(ctx, { height: 1, flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, overflow: "hidden" });
    this.search = new InputRenderable(ctx, { id: "search", width: "100%", placeholder: "Search Apple Music", textColor: colour.text, placeholderColor: colour.muted, backgroundColor: "transparent", focusedBackgroundColor: "transparent" } as any);
    this.search.on("enter", onSearch);
    box.add(this.search);
    // Where the music plays, like Spotify Connect. A click or d opens the devices popup below it.
    this.devicesButton = new Button(ctx, "devices", "●", "", toggleDevices, colour.faint);
    this.devicesButton.flexShrink = 0;
    for (const part of [this.glass, box, this.devicesButton]) this.bar.add(part);
  }

  // The frame takes the accent colour while the field has focus, as the panels' frames do.
  focusChanged() {
    this.bar.borderColor = this.search.focused ? colour.accent : colour.faint;
    this.glass.fg = this.search.focused ? colour.accent : colour.muted;
  }

  // Narrow bars shorten where the music plays to the device's name. A long name ends in an
  // ellipsis, so the search field keeps 12 cells and the button stays whole.
  draw(width: number) {
    const model = this.model, song = model.playback.nowPlaying, narrow = width < 70;
    const playing = model.connected && model.playback.state === "playing", key = this.keys.label("devices");
    // The frame and its padding, the glass, the field, and the gaps between the parts.
    const room = width - 4 - 1 - 12 - 2;
    const named = (target: string) => narrow ? target : song ? `Playing on ${target}` : `${target}, nothing playing`;
    const end = narrow || !key ? "" : `  ${key}`;
    const full = model.target ?? model.preferences.remote;
    const target = full && fit(full, Math.max(1, room - 2 - Bun.stringWidth(end) - Bun.stringWidth(named(""))));
    const label = target ? named(target) : narrow ? "" : song ? "Playing here" : "Nothing playing here";
    this.devicesButton.showHint = !!label;
    this.devicesButton.set("●", label ? label + end : "", playing ? colour.playing : colour.faint);
    this.devicesButton.visible = room >= 1;
    const key2 = this.keys.label("search");
    this.search.placeholder = width >= 60 && key2 ? `Search Apple Music   ${key2}` : "Search Apple Music";
  }
}
