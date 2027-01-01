import type { CliRenderer } from "@opentui/core";
import { isDeepStrictEqual } from "node:util";
import type { LyricsSource } from "../lyrics";
import type { Model } from "../model";
import { PeelUI, type InterfaceState } from "./index";
import { createLookFile, loadLook, lookFile, saveLook, watchLook, type Look, type LookChange } from "./look";
import { applyStyle, paper } from "./theme";

// Opens the terminal interface with the listener's interface.json, and builds it again whenever
// the file changes, so a saved change shows at once. The music and the model stay as they are.
export async function openInterface(renderer: CliRenderer, model: Model, quit: () => void, options: { lyrics?: LyricsSource; dir?: string; onError?: (error: unknown) => void } = {}) {
  let { look, problems: found } = await loadLook(options.dir);
  // The settings page keeps this list, so its entries are replaced, not the list.
  const problems = [...found];
  let ui: PeelUI, disposed = false;

  const say = (text: string) => { model.status = text; model.changed(); };
  const changeLook = (change: LookChange) => void saveLook(change, options.dir).then(reload, error => model.fail(error));
  const openFile = () => void createLookFile(options.dir).then(() => {
    const file = lookFile(options.dir);
    say(renderer.copyToClipboardOSC52(file) ? `Copied ${file}` : file);
  }, error => model.fail(error));

  const style = () => { applyStyle(look, renderer.themeMode); renderer.setBackgroundColor(paper.fill ?? "transparent"); };
  const build = (before?: InterfaceState) => {
    style();
    ui = new PeelUI(renderer, model, quit, options.lyrics, { look, changeLook, file: lookFile(options.dir), problems, openFile, onError: options.onError }, before);
  };
  const rebuild = (next: Look) => { const state = ui.state(); look = next; ui.dispose(); build(state); };

  // Reads one change at a time, so an older read never replaces a newer one.
  let reading = Promise.resolve();
  function reload() {
    reading = reading.then(async () => {
      const loaded = await loadLook(options.dir);
      if (disposed) return;
      const news = loaded.problems.filter(problem => !problems.includes(problem));
      problems.splice(0, problems.length, ...loaded.problems);
      // A file with a typing mistake keeps the interface as it was until it can be read again.
      if (!loaded.broken && !isDeepStrictEqual(loaded.look, look)) rebuild(loaded.look);
      if (news.length) say(news[0]!.startsWith("interface.json") ? news[0]! : `interface.json: ${news[0]}`);
      else model.changed();
    }).catch(error => { if (!disposed) model.fail(error); });
    return reading;
  }

  // Terminals answer later whether they are dark or light, and some change it by the hour.
  const themeMode = () => { const fill = paper.fill; applyStyle(look, renderer.themeMode); if (paper.fill !== fill && !disposed) rebuild(look); };
  renderer.on("theme_mode", themeMode);
  build();
  if (problems.length) say(problems[0]!.startsWith("interface.json") ? problems[0]! : `interface.json: ${problems[0]}`);
  // A system that cannot watch files still has the look it started with.
  const unwatch = await watchLook(() => void reload(), options.dir).catch(() => () => {});

  return {
    get ui() { return ui; }, get look() { return look; }, reload,
    dispose() { if (disposed) return; disposed = true; unwatch(); renderer.off("theme_mode", themeMode); ui.dispose(); },
  };
}
