import { BoxRenderable, InputRenderable, StyledText, TextRenderable, bold, fg, t, KeyEvent, type CliRenderer } from "@opentui/core";
import "./printable";
import { filterFields } from "../filter";
import { LyricsSource } from "../lyrics";
import { menuFor, type MenuItem } from "../menu";
import { playlistEntry, sorts, type Model, type Sort } from "../model";
import type { CreditGroup, Media } from "../types";
import { ClickList, fitColumns } from "./click-list";
import { CoverGrid } from "./cover-grid";
import { CoverView } from "./cover-view";
import { DevicesPopup, PairingPrompt } from "./devices";
import { FilterBar } from "./filter-bar";
import { Keys, actions, describeAction, type Action } from "./keys";
import { columnNames, defaultLook, lookFile, type Column, type Look, type LookChange } from "./look";
import { thumbButtons } from "./mouse";
import { LyricsView } from "./lyrics-view";
import { PlayerPanel } from "./player";
import { FieldList, Popup, Prompt, TextWindow, type Anchor, type Block, type Choice } from "./popup";
import { settingsRows, type SettingsContext } from "./settings";
import { shelves as shelvesFor, songRows } from "./shelves";
import { border, colour, icon, joined } from "./theme";
import { Toast } from "./toast";
import { TopBar } from "./top-bar";
import { Button, Cover, Panel, glyph, plural } from "./widgets";

// Messages that only say everything is as it should be. They are not shown.
const quiet = new Set(["", "Ready to play", "Loading your library...", "Layout saved"]);
// Windows narrower than this show the sidebar as tabs.
const narrowest = 76;

export interface InterfaceOptions {
  look?: Look;
  // Saves a change to the look and shows it. The settings page offers the look only with it.
  changeLook?: (change: LookChange) => void;
  // Where interface.json is, what is wrong in it, and what choosing its row in Settings does.
  file?: string;
  problems?: string[];
  openFile?: () => void;
  // Takes an error from drawing. Without it the error goes to whoever changed the model.
  onError?: (error: unknown) => void;
}
// What a rebuilt interface takes over from the one before it, so a new theme changes only colours.
export interface InterfaceState { focus?: string; lyrics: boolean; row: number; offset: number; tile?: string; search: string }

// The terminal interface. It draws the model and turns keys and clicks into the model's actions.
export class PeelUI {
  readonly root: BoxRenderable;
  readonly search: InputRenderable;
  readonly sidebar: ClickList;
  readonly tracks: ClickList;
  readonly grid: CoverGrid;
  readonly filterInput: InputRenderable;
  readonly look: Look;
  readonly keys: Keys;
  private body: BoxRenderable;
  private main: BoxRenderable;
  private content: BoxRenderable;
  private sidebarPanel: BoxRenderable;
  private tabs: BoxRenderable;
  private trackPanel: Panel;
  private header: BoxRenderable;
  private top: BoxRenderable;
  private songs: BoxRenderable;
  // Layout getters report the last computed size, so the sizes just set are kept here.
  private headerHeight = 10;
  private coverWidth = 16;
  private narrow = false;
  private pixels?: string;
  // The rows inside the content panel, and the cells across it.
  private contentRows = 20;
  private contentCells = 80;
  private headerCover: Cover;
  private headerName: TextRenderable;
  private headerArtist: TextRenderable;
  private headerMeta: TextRenderable;
  private section: TextRenderable;
  private filterBar: FilterBar;
  private filterWanted = false;
  private sidebarHints: TextRenderable;
  private editingSidebar = false;
  private empty: TextRenderable;
  private collectionButtons: Button[] = [];
  private favouriteButton: Button;
  private actions: BoxRenderable;
  private hints: TextRenderable;
  private lastRows = "";
  private lastView = "";
  private lastItems?: Media[];
  private lastSidebar = "";
  private lastShelves = "";
  private lastStatus: number;
  private disposed = false;
  private lyrics: LyricsView;
  private player: PlayerPanel;
  private homeDevices: TextRenderable;
  private topBar: TopBar;
  private results: FieldList;
  private toast: Toast;
  // The open menu, window or question. One at a time.
  private popup?: Popup | TextWindow | Prompt;
  // The devices popup above the player, the pairing prompt, and the large cover.
  private devices: DevicesPopup;
  private pairing: PairingPrompt;
  private coverView: CoverView;
  private settings: SettingsContext;
  // Whether the user wants lyrics. The enlarged cover hides them without changing this.
  private lyricsWanted = false;
  private focusChange = () => { if (!this.gone) this.guard(() => {
    // Editing ends when focus leaves the sidebar.
    if (this.editingSidebar && !this.sidebar.focused) this.editSidebar(false);
    if (!this.filterInput.focused && !this.model.filter.text) this.filterWanted = false;
    this.paintFocus();
    // Leaving the lyrics drops the highlighted line, so they follow the song again.
    if (!this.lyrics.panel.focused) this.lyrics.release();
    this.resizeLayout();
    this.update();
    this.results.update();
  }); };
  // A signal can destroy the renderer before this interface is disposed.
  private get gone() { return this.disposed || this.renderer.isDestroyed; }
  // One error while drawing must not stop the player or leave a page half loaded, so it is passed on
  // and the next change draws everything again.
  private guard(draw: () => void) {
    if (!this.options.onError) return draw();
    try { draw(); } catch (error) { this.lastShelves = this.lastRows = this.lastSidebar = ""; this.options.onError(error); }
  }
  private change = () => this.guard(() => this.update());
  private resize = () => this.guard(() => {
    this.resizeLayout(); this.update();
    this.popup?.draw(); this.results.resize(); this.toast.draw();
  });
  private capabilities = () => { for (const control of this.player.controls) control.paint(); };
  private releaseMouse = () => {};
  private key = (event: KeyEvent) => this.handleKey(event);

  constructor(readonly renderer: CliRenderer, readonly model: Model, private quit = () => renderer.destroy(), lyrics?: LyricsSource, private options: InterfaceOptions = {}, before?: InterfaceState) {
    const ctx = renderer, look = this.look = options.look ?? structuredClone(defaultLook), keys = this.keys = new Keys(look.keys);
    for (const view of ["albums", "artists"] as const) if (look.lists[view] === "list") model.asList.add(view); else model.asList.delete(view);
    this.lastStatus = model.statusCount;
    this.settings = {
      model, look, forgetAsked: 0, openDevices: () => this.devices.toggle(true), changeLook: options.changeLook, file: options.file, problems: options.problems ?? [],
      choose: (title, values) => this.choose(title, values), openShortcuts: () => this.openShortcuts(), arrangeHome: () => this.arrangeHome(), openFile: () => options.openFile?.(),
    };
    this.devices = new DevicesPopup(renderer, model, () => this.drawHints(), () => this.focusContent(), () => { const button = this.topBar.devicesButton; return { x: button.x, y: button.y, width: button.width }; });
    this.pairing = new PairingPrompt(renderer, model, () => this.drawHints());
    this.coverView = new CoverView(renderer, open => { this.root.visible = !open; this.layoutLyrics(); });
    const panel = { border: true, ...border.panel, borderColor: colour.faint, titleColor: colour.muted };
    this.root = new BoxRenderable(ctx, { id: "peel", width: "100%", height: "100%", flexDirection: "column", paddingX: 1, overflow: "hidden" });
    renderer.root.add(this.root);

    this.topBar = new TopBar(renderer, model, keys, () => this.runSearch(), () => this.devices.toggle());
    this.search = this.topBar.search;
    this.search.on("input", (value: string) => { this.results.typed(); model.suggest(value); this.results.update(); });
    this.results = new FieldList(renderer, "results", this.search, () => { const bar = this.topBar.bar; return { x: bar.x + 2, y: bar.y, width: bar.width - 4, height: 3 }; }, () => this.liveResults());

    this.topBar.bar.onSizeChange = () => this.results.placed();

    // The sidebar beside a column with the search field above the content.
    this.body = new BoxRenderable(ctx, { id: "body", flexDirection: "row", flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: 0, gap: 1, overflow: "hidden" });
    this.sidebarPanel = new BoxRenderable(ctx, { id: "sidebar-panel", ...panel, title: "", titleColor: colour.accent, width: look.layout.sidebarWidth, flexShrink: 0, overflow: "hidden" });
    this.sidebar = new ClickList(renderer, "sidebar", 1);
    this.sidebar.onMenu = (row, at) => this.openSidebarMenu(row.id, at);
    this.sidebarPanel.add(this.sidebar);
    this.sidebarHints = new TextRenderable(ctx, { id: "sidebar-hints", content: "", height: 2, marginX: 1, flexShrink: 0, visible: false, selectable: false });
    this.sidebarPanel.add(this.sidebarHints);
    this.main = new BoxRenderable(ctx, { id: "main", flexDirection: "column", flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, minHeight: 0, overflow: "hidden" });
    // Narrow windows move the sidebar's list into one row of tabs above the content, without a box.
    this.tabs = new BoxRenderable(ctx, { id: "tabs", height: 1, width: "100%", flexShrink: 0, visible: false });
    this.content = new BoxRenderable(ctx, { id: "content", flexDirection: "row", flexGrow: 1, flexShrink: 1, flexBasis: 0, minHeight: 0, gap: 1, overflow: "hidden" });
    this.trackPanel = new Panel(ctx, { id: "tracks-panel", ...panel, title: "Home", flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, minHeight: 0, overflow: "hidden" });

    this.trackPanel.onBack = () => this.back();

    this.header = new BoxRenderable(ctx, { id: "collection-header", flexDirection: "row", gap: 2, paddingX: 1, paddingY: 1, height: 10, flexShrink: 0 });
    this.headerCover = new Cover(ctx, { id: "collection-cover", width: 16, height: 8 });
    const info = new BoxRenderable(ctx, { flexDirection: "column", flexGrow: 1, minWidth: 0, justifyContent: "flex-end" });
    this.headerName = new TextRenderable(ctx, { fg: colour.text, attributes: 1, height: 1, truncate: true, selectable: false });
    this.headerArtist = new TextRenderable(ctx, { id: "collection-artist", fg: colour.accent, height: 1, truncate: true, selectable: false,
      onMouseDown: event => { const detail = model.detail; if (event.button === 0 && detail?.type.includes("albums")) { event.stopPropagation(); void model.openArtist(detail); } } });
    this.headerMeta = new TextRenderable(ctx, { fg: colour.muted, height: 2, truncate: true, selectable: false });
    // In a narrow header the buttons drop their words, so none is cut off. The way back is in the
    // panel's title.
    const row = this.actions = new BoxRenderable(ctx, { id: "collection-actions", flexDirection: "row", gap: 3, height: 1, onSizeChange: () => this.fitActions() });
    const button = (id: string, glyph: string, hints: string[], action: (at: Anchor) => void, tint = colour.accent) => {
      const made = new Button(renderer, id, glyph, hints[0]!, action, tint);
      made.hints = hints; made.flexShrink = 0; this.collectionButtons.push(made); row.add(made);
      return made;
    };
    button("play-collection", icon.play, ["Play", ""], () => { const first = model.shown[0]; if (first) void model.activate(first); });
    this.favouriteButton = button("favourite-album", icon.heartOutline, ["Favourite", ""], () => void model.toggleOpenFavourite(), colour.faint);
    button("collection-menu", icon.more, ["More", ""], at => { if (model.detail) this.openMenu(model.detail, at); }, colour.muted);
    for (const item of [this.headerName, this.headerArtist, this.headerMeta, row]) info.add(item);
    this.headerCover.onMouseDown = event => { const detail = model.detail; if (event.button === 0 && detail) { event.stopPropagation(); this.coverView.show(detail.artwork, detail.name, detail.artist || detail.genre || ""); } };
    this.header.add(this.headerCover); this.header.add(info);

    // The header and the song list. Album pages stack them; wide artist pages put the top songs beside the artist.
    this.top = new BoxRenderable(ctx, { id: "top", flexDirection: "column", flexGrow: 1, minHeight: 0, minWidth: 0, flexShrink: 0, overflow: "hidden" });
    this.top.add(this.header);
    this.songs = new BoxRenderable(ctx, { id: "songs", flexDirection: "column", flexGrow: 1, minHeight: 0, minWidth: 0, overflow: "hidden" });
    this.section = new TextRenderable(ctx, { id: "top-songs", content: "", height: 1, marginLeft: 1, flexShrink: 0, selectable: false });
    this.empty = new TextRenderable(ctx, { id: "empty", content: "", fg: colour.muted, height: 2, marginX: 1, flexShrink: 0 });
    // Every list can be filtered. The filter covers the whole list, not only the loaded part.
    this.filterBar = new FilterBar(ctx, model, keys, { toList: () => this.focusContent(), openSort: () => this.openSort(), toggleView: () => this.toggleView() });
    this.filterInput = this.filterBar.input;
    this.tracks = new ClickList(renderer, "tracks");
    this.tracks.onNearEnd = () => { if (model.more && !model.loading) void model.load(true); };
    this.tracks.onSort = sort => this.sortBy(sort);
    this.tracks.onMenu = (row, at) => { if (row.media) this.openMenu(row.media, at, { queued: model.view === "queue" }); };
    for (const item of [this.section, this.filterBar.area, this.empty, this.tracks]) this.songs.add(item);
    this.top.add(this.songs);
    this.trackPanel.add(this.top);
    // Home starts with what the other devices play. A click opens the devices popup to move it here.
    this.homeDevices = new TextRenderable(ctx, { id: "home-devices", height: 1, flexShrink: 0, marginX: 2, marginBottom: 1, truncate: true, wrapMode: "none", selectable: false, visible: false,
      onMouseDown: event => { if (event.button === 0) { event.stopPropagation(); this.devices.toggle(true); } } });
    this.trackPanel.add(this.homeDevices);
    this.grid = new CoverGrid(renderer, "grid", look.lists.covers);
    this.grid.onActivate = media => void model.activate(media);
    this.grid.onMenu = (media, at) => this.openMenu(media, at);
    this.grid.onShelfMenu = (id, at) => this.openShelfMenu(id, at);
    this.grid.onNearEnd = () => { if (model.more && !model.loading) void model.load(true); };
    this.trackPanel.add(this.grid);

    const library = model.library;
    this.lyrics = new LyricsView(renderer, lyrics ?? new LyricsSource({ apple: library.lyrics ? id => library.lyrics!(id) : undefined }));
    this.lyrics.onSeek = position => void model.act("/playback/seek", { position });
    for (const item of look.layout.lyrics === "left" ? [this.lyrics.panel, this.trackPanel] : [this.trackPanel, this.lyrics.panel]) this.content.add(item);

    this.player = new PlayerPanel(ctx, model, look.player, {
      showCover: (art, name, detail) => this.coverView.show(art, name, detail), toggleLyrics: () => this.toggleLyrics(),
      openArtist: () => { const song = model.playing; if (song) { void model.openArtist(song); this.focusContent(); } },
      openAlbum: () => { const song = model.playing; if (song) { void model.openAlbumOf(song); this.focusContent(); } },
      openMenu: at => { if (model.playing) this.openMenu(model.playing, { x: at.x, y: at.y }, { player: true }); },
    });
    this.hints = new TextRenderable(ctx, { id: "hints", content: "", height: 1, marginX: 1, flexShrink: 0, truncate: true, wrapMode: "none", selectable: false, visible: look.layout.hints });

    // interface.json orders the search field, the content and the player from top to bottom.
    const order = look.layout.order, at = (part: Look["layout"]["order"][number]) => order.indexOf(part);
    for (const item of at("search") > at("content") ? [this.tabs, this.content, this.topBar.bar] : [this.topBar.bar, this.tabs, this.content]) this.main.add(item);
    for (const item of look.layout.sidebar === "right" ? [this.main, this.sidebarPanel] : [this.sidebarPanel, this.main]) this.body.add(item);
    for (const item of at("player") >= 0 && at("player") < at("content") ? [this.player.panel, this.body, this.hints] : [this.body, this.player.panel, this.hints]) this.root.add(item);
    this.player.panel.visible = at("player") >= 0;
    this.toast = new Toast(renderer, () => this.messageSpaces());
    this.trackPanel.onSizeChange = this.content.onSizeChange = () => process.nextTick(() => { if (!this.gone) this.toast.draw(); });

    model.on("change", this.change); renderer.on("resize", this.resize); renderer.on("capabilities", this.capabilities); renderer.on("focused_renderable", this.focusChange); renderer.keyInput.on("keypress", this.key);
    this.releaseMouse = thumbButtons(renderer, name => this.handleKey(new KeyEvent({ name, sequence: "", raw: "", ctrl: false, meta: false, shift: false, option: false, number: false, eventType: "press", source: "raw" })));
    this.resizeLayout(); this.update();
    if (before) this.restore(before); else this.focusContent();
    this.paintFocus();
  }

  // What to hand to the interface that replaces this one.
  state(): InterfaceState {
    const focused = [this.search, this.sidebar, this.tracks, this.grid, this.lyrics.panel].find(part => part.focused);
    return { focus: focused?.id, lyrics: this.lyricsWanted, row: this.tracks.index, offset: this.tracks.offset, tile: this.grid.selected()?.media.id, search: this.search.value };
  }
  private restore(state: InterfaceState) {
    this.search.value = state.search;
    if (state.lyrics) this.toggleLyrics();
    if (state.tile) this.grid.select(state.tile);
    this.tracks.index = Math.min(state.row, Math.max(0, this.tracks.rows.length - 1)); this.tracks.offset = state.offset; this.tracks.drawRows();
    const target = [this.search, this.sidebar, this.tracks, this.grid, this.lyrics.panel].find(part => part.id === state.focus);
    if (target && target.visible) target.focus(); else this.focusContent();
  }

  private paintFocus() {
    this.sidebarPanel.borderColor = this.sidebar.focused ? colour.accent : colour.faint;
    this.trackPanel.borderColor = this.tracks.focused || this.grid.focused || this.filterInput.focused ? colour.accent : colour.faint;
    this.lyrics.panel.borderColor = this.lyrics.panel.focused ? colour.accent : colour.faint;
    this.topBar.focusChanged();
  }

  // The longest hints with which the collection's buttons fit their row.
  private fitActions() {
    const buttons = this.collectionButtons.filter(button => button.visible);
    for (let level = 0; level < 2; level++) {
      const needed = buttons.reduce((total, button) => total + button.widthWith(button.hints![level]!), 0) + 3 * Math.max(0, buttons.length - 1);
      if (needed <= this.actions.width || level === 1) { for (const button of buttons) button.setHint(button.hints![level]!); return; }
    }
  }

  private contentPart() {
    const display = this.model.display;
    // An artist page has top songs above its album shelves. Keep focus in the part that has it.
    if (display === "sections") return this.grid.focused || !this.model.shown.length && this.model.shelves.length ? this.grid : this.tracks;
    return display === "list" ? this.tracks : this.grid;
  }
  private focusContent() {
    // Lyrics shown in place of the content take the keys.
    if (!this.trackPanel.visible && this.lyrics.isShown) this.lyrics.panel.focus();
    else this.contentPart().focus();
  }

  private playerRows() { return this.player.panel.visible ? this.player.panel.height || 5 : 0; }
  // A message stands inside the panel it is about, clear of the panel's lines. Without room there, it
  // may cover them, because an error has to be readable in any window.
  private messageSpaces() {
    const inside = [this.trackPanel, this.lyrics.panel].filter(panel => this.content.visible && panel.visible).map(panel => ({ x: panel.x + 2, y: panel.y + 1, width: panel.width - 4, height: panel.height - 2 }));
    const below = (this.playerBelow() ? this.playerRows() : 0) + (this.look.layout.hints ? 1 : 0);
    return [...inside, { x: 1, y: 0, width: this.renderer.terminalWidth - 2, height: this.renderer.terminalHeight - below }];
  }
  private playerBelow() { const order = this.look.layout.order; return order.indexOf("player") > order.indexOf("content") || !order.includes("content"); }

  // Gives every part its place for the window's size. A window too low for everything keeps the
  // player first, then the content, then the search field.
  private resizeLayout() {
    const pixels = JSON.stringify(this.renderer.resolution);
    // The shape of the cells decides how wide a square cover is.
    if (pixels !== this.pixels) this.grid.draw();
    this.pixels = pixels;
    const width = this.renderer.terminalWidth, height = this.renderer.terminalHeight, { layout } = this.look;
    const player = this.player.panel.visible ? this.player.layout(width, height) : 0;
    this.narrow = layout.sidebar === "tabs" || width < narrowest || width - layout.sidebarWidth < 52;
    const free = height - player - (layout.hints ? 1 : 0), tabs = this.narrow ? 1 : 0;
    const bar = this.topBar.bar;
    bar.visible = this.search.focused || layout.order.includes("search") && free >= 10;
    this.body.visible = free >= 4;
    this.content.visible = layout.order.includes("content");
    this.contentRows = Math.max(1, free - (bar.visible ? 3 : 0) - tabs - 2);
    // Narrow windows show the sidebar as one row of tabs above the content.
    if (this.narrow !== this.sidebar.horizontal) {
      (this.narrow ? this.sidebarPanel : this.tabs).remove(this.sidebar);
      if (this.narrow) this.tabs.add(this.sidebar); else this.sidebarPanel.add(this.sidebar, 0);
      this.sidebar.horizontal = this.narrow;
      this.sidebar.drawRows();
    }
    this.tabs.visible = this.narrow;
    this.sidebarPanel.visible = !this.narrow;
    this.sizeHeader();
    this.layoutLyrics();
    this.topBar.draw(this.mainCells());
    // A test build says so where Peel's name stands, so the listener knows which code runs.
    const build = this.model.testBuild?.replace(/^Test build /, "");
    this.sidebarPanel.title = ` peel${build && layout.sidebarWidth >= build.length + 10 ? ` ${build}` : build ? ` ${build.split(" ")[0]}` : ""} `;
    bar.title = this.narrow && build ? ` ${build} ` : undefined;
    const help = this.keys.label("help");
    this.sidebarPanel.bottomTitle = help ? ` ${help} shortcuts ` : undefined;
  }
  // The cells of the column beside the sidebar.
  private mainCells() { return this.renderer.terminalWidth - 2 - (this.narrow ? 0 : this.look.layout.sidebarWidth + 1); }

  private toggleLyrics() {
    this.lyricsWanted = !this.lyricsWanted;
    this.layoutLyrics();
    // Lyrics shown in place of the content take its focus, so no key acts on hidden songs.
    if (!this.trackPanel.visible && (this.tracks.focused || this.grid.focused || this.filterInput.focused)) this.lyrics.panel.focus();
    else if (!this.lyricsWanted && (this.sidebar.focused || this.lyrics.panel.focused)) this.focusContent();
    this.update();
  }

  // Wide windows show the lyrics beside the content; narrower ones show them in its place.
  private layoutLyrics() {
    const width = this.renderer.terminalWidth, cells = this.mainCells();
    const shown = this.lyricsWanted && !this.coverView.open;
    const beside = width >= 110 && cells >= 80;
    const panel = this.lyrics.panel, wanted = this.look.layout.lyricsWidth, own = typeof wanted === "number" ? Math.min(wanted, cells - 45) : Math.max(34, Math.min(56, Math.floor(width * 0.3)));
    panel.width = beside ? own : "auto";
    panel.flexGrow = beside ? 0 : 1; panel.flexShrink = beside ? 0 : 1; panel.flexBasis = beside ? "auto" : 0;
    this.trackPanel.visible = beside || !shown;
    this.contentCells = Math.max(1, cells - 2 - (shown && beside ? own + 1 : 0));
    this.player.lyricsButton.set(icon.lyrics, "", shown ? colour.accent : colour.faint);
    this.lyrics.show(shown);
    if (shown) this.lyrics.sync(this.model.playback);
  }

  // What the open list is filtered or sorted by, apart from its title. The list shows it, also
  // when it is not one of the listener's columns.
  private asked(): Column[] {
    const { text, sort } = this.model.filter, named: string[] = filterFields(text).map(field => field === "length" ? "time" : field);
    named.push(sort === "length" ? "time" : sort);
    return (["artist", "album", "genre", "year", "added", "songs"] as const).filter(column => named.includes(column) && (column !== "songs" || this.model.view === "albums"));
  }

  // The columns of the open list as a table, with the ones asked for before the numbers at the end.
  private columns(asked: Column[]): Column[] {
    const own = this.ownColumns(), more = asked.filter(column => !own.includes(column));
    let end = own.length;
    while (end && (own[end - 1] === "time" || own[end - 1] === "songs")) end--;
    return this.model.view === "artists" ? own : [...own.slice(0, end), ...more, ...own.slice(end)];
  }
  // The listener's columns, without the ones that would say the same on every row.
  private ownColumns(): Column[] {
    const model = this.model, detail = model.detail, { lists } = this.look;
    if (model.view === "artists") return ["genre"];
    if (model.view === "albums") return lists.albumColumns;
    const album = !!detail?.type.includes("albums"), guests = album && model.items.some(item => item.artist && item.artist !== detail!.artist);
    const same = new Set<Column>(["added", "songs", ...model.view.startsWith("artist:") ? ["artist" as const] : [], ...album ? ["album" as const, "year" as const, "genre" as const, ...guests ? [] : ["artist" as const]] : []]);
    return lists.songColumns.filter(column => !same.has(column));
  }

  // Places the header, the filter, the song list, and the shelves for the current view.
  private arrange(display: string) {
    const model = this.model, inner = this.contentCells;
    const sections = display === "sections", songs = model.shown.length > 0, header = !!model.detail && this.contentRows >= this.headerHeight + 3;
    // Wide artist pages list the top songs beside the artist, which leaves the height to the shelves.
    const beside = sections && header && songs && inner >= 110;
    const filter = this.filterBar.area, filterShown = model.filterable && (this.filterWanted || this.filterInput.focused || model.filtering
      // A short album or playlist is easier to read without it. The filter key opens it there too.
      || this.contentRows >= 8 && model.view !== "queue" && (display === "grid" || display === "list" && (this.filterBar.asCovers || model.items.length > 10 || model.more)));
    filter.visible = filterShown;
    const home = display === "list" ? this.songs : this.trackPanel;
    if (filter.parent !== home) { filter.parent?.remove(filter); if (home === this.songs) home.add(filter, 1); else home.add(filter, 0); }

    this.header.visible = header;
    this.grid.visible = display !== "list";
    this.top.visible = display === "list" || sections && (header || songs);
    this.top.flexDirection = beside ? "row" : "column";
    const headerWidth = this.coverWidth + 36;
    this.header.width = beside ? headerWidth : "auto";
    this.tracks.visible = display === "list" && (songs || model.view === "settings") || sections && songs;
    this.section.visible = sections && songs;
    this.section.content = t`${bold(fg(colour.text)(model.view === "search" ? "Songs" : "Top songs"))}`;
    this.songs.paddingTop = beside ? 1 : 0;
    this.songs.paddingBottom = sections && !beside ? 1 : 0;

    // Song tables need room for their columns. Narrow lists keep two lines per song.
    const room = beside ? inner - headerWidth : inner, asked = this.asked(), wanted = this.columns(asked), columns = fitColumns(wanted, room - 3, asked);
    const enough = wanted.every(column => column !== "artist" && column !== "genre" || columns.includes(column) || columns.includes("artist")) && asked.every(column => columns.includes(column) || !wanted.includes(column));
    const rows = this.look.lists.rows, table = model.view !== "settings" && (rows === "one-line" || rows === "auto" && enough && room >= 40);
    this.tracks.columns = table ? columns : undefined;
    this.tracks.keep = asked;
    this.tracks.widths = this.look.lists.widths;
    this.tracks.rowHeight = table || header && !sections && rows !== "two-line" ? 1 : 2;
    this.tracks.sorted = model.filter.sort === "playlist" ? undefined : { sort: model.filter.sort, descending: model.filter.descending };
    this.tracks.sortable = model.sortable;

    if (!sections) { this.top.flexGrow = 1; this.top.flexShrink = 1; this.top.height = "auto"; this.tracks.flexGrow = 1; this.tracks.height = "auto"; return; }
    // Top songs and search songs take a few rows and scroll. The shelves below take the rest.
    const panel = this.contentRows - (filterShown ? 2 : 0), title = table ? 1 : 0;
    // Beside the shelves' largest covers that fit, the list gets every row that is left.
    const free = panel - (header && !beside ? this.headerHeight : 0) - (songs ? 2 + title : 0), few = Math.min(model.shown.length, model.view === "search" ? 6 : 4) * this.tracks.rowHeight;
    let covers = 0;
    if (!beside && songs) for (let count = Math.min(2, model.shelves.filter(shelf => model.matching(shelf.items).length).length); count && !covers; count--) {
      const size = this.look.lists.covers, share = Math.min(model.shown.length * this.tracks.rowHeight, Math.floor(free * 0.35));
      covers = CoverGrid.rowsFor(count, inner, free - Math.max(few, share), size) || CoverGrid.rowsFor(count, inner, Math.min(free - few, count * 11 - 1), size === "auto" ? size : "small");
    }
    const most = covers ? Math.floor((free - covers) / this.tracks.rowHeight) : beside ? this.headerHeight - 3 - title : model.view === "search" ? Math.max(3, Math.floor(panel * 0.35 / this.tracks.rowHeight)) : panel >= 22 ? 5 : panel >= 16 ? 3 : 2;
    // The list never takes the last rows of the panel from the header.
    const shown = Math.max(1, Math.min(model.shown.length, most, Math.floor((panel - (header && !beside ? this.headerHeight : 0) - 2 - title) / this.tracks.rowHeight)));
    const listHeight = songs ? shown * this.tracks.rowHeight + title : 0;
    this.tracks.flexGrow = 0; this.tracks.height = listHeight;
    this.top.flexGrow = 0; this.top.flexShrink = 0;
    this.top.height = Math.min(panel, beside ? this.headerHeight : (header ? this.headerHeight : 0) + (songs ? 1 + listHeight + 1 : 0));
  }

  // An artist page also needs room for top songs and a shelf of covers.
  private sizeHeader() {
    const sections = this.model.display === "sections", rows = this.contentRows;
    const compact = rows < (sections ? 35 : 21) || this.renderer.terminalWidth < narrowest;
    this.headerHeight = compact ? 5 : 10;
    this.coverWidth = compact ? 6 : 16;
    this.header.height = this.headerHeight;
    this.headerCover.setSize(this.coverWidth, compact ? 3 : 8);
    // The name and the buttons need the cover's cells in the narrowest panels.
    this.headerCover.visible = this.contentCells >= 28;
    this.headerMeta.visible = !compact || sections && rows >= 21;
    this.header.paddingY = compact && this.headerMeta.visible ? 0 : 1;
  }

  private update() {
    if (this.gone) return;
    const model = this.model, display = model.display;
    if (model.statusCount !== this.lastStatus) { this.lastStatus = model.statusCount; if (!quiet.has(model.status)) this.toast.show(model.status); }
    this.devices.draw();
    this.pairing.draw();
    // Terminals report their pixel size some time after the start, and the player's cover uses it.
    if (this.pixels !== JSON.stringify(this.renderer.resolution)) this.resizeLayout();
    this.sizeHeader();
    this.drawPanel(display);
    this.arrange(display);
    this.drawHeader();
    if (this.contentPart() === this.grid && this.tracks.focused) this.grid.focus();
    if (this.contentPart() === this.tracks && this.grid.focused) this.tracks.focus();
    this.drawSidebar();
    if (display !== "list") {
      const shelves = shelvesFor(model, this.asked());
      const key = JSON.stringify([display, shelves.map(shelf => [shelf.id, shelf.title, shelf.empty, shelf.tiles.map(tile => [tile.media.id, tile.detail, tile.note])])]);
      if (key !== this.lastShelves) { this.lastShelves = key; this.grid.shelfMenus = model.view === "home"; this.grid.setShelves(shelves, display === "grid" || shelves.length === 1 && display === "home"); }
    }
    this.drawSongs();
    // A list that gives way to covers, or the other way round, loses its focus. The keys go on.
    if (!this.renderer.currentFocusedRenderable && !this.popup) this.focusContent();
    this.filterBar.update();
    this.results.update();
    this.lyrics.sync(model.playback);
    this.drawPlayback();
    this.arranging?.popup.setChoices(this.arranging.choices());
    this.drawHints();
  }

  private drawPanel(display: string) {
    const model = this.model, covers = display === "grid";
    // A list says how many songs it has, or how many of them match the filter.
    const total = model.detail?.trackCount && model.more ? model.detail.trackCount : model.items.length, shown = model.shown.length, filtered = shown !== model.items.length;
    const word = model.view === "albums" ? "album" : model.view === "artists" ? "artist" : "song", count = (value: number) => value.toLocaleString("en");
    this.trackPanel.note = display !== "list" && !covers || !model.items.length || model.view === "settings" ? ""
      : filtered ? `${count(shown)} of ${count(total)}${model.more ? "+" : ""}` : `${count(total)}${model.more ? "+" : ""} ${word}${total === 1 ? "" : "s"}`;
    const before = model.history.at(-1);
    this.trackPanel.setTitle(model.view.startsWith("artist:") ? "Artist" : model.detail ? (model.detail.type.includes("playlist") ? "Playlist" : "Album") : model.title, before && (before.view === "search" ? "Search" : before.title), this.contentCells + 2);
    this.trackPanel.noteColour = filtered ? colour.accent : colour.muted;
    const others = model.view === "home" ? model.devices.filter(device => device.paired && !device.self && device.online) : [], key = this.keys.label("devices");
    this.homeDevices.visible = others.length > 0;
    this.homeDevices.marginLeft = this.grid.edge;
    if (others.length) this.homeDevices.content = new StyledText([fg(colour.faint)("ON YOUR DEVICES  "), ...others.flatMap((device, index) => {
      const summary = device.summary, playing = summary?.state === "playing";
      return [fg(colour.faint)(index ? "   " : ""), fg(playing ? colour.playing : colour.faint)("● "), fg(colour.text)(device.name), fg(colour.muted)(summary?.song ? `  ${joined(summary.song, summary.artist)}` : "  idle")];
    }), ...key ? [fg(colour.accent)(`   ${key}`), fg(colour.faint)(" play here")] : []]);
    const none = display === "list" && !model.shown.length && model.view !== "settings", [queueLast, queueNext] = [this.keys.label("queue-last"), this.keys.label("queue-next")];
    this.empty.visible = none;
    if (none) this.empty.content = model.filtering && model.items.length ? model.more || model.loading ? "Loading the rest of the list to filter..." : "Nothing matches the filter. Escape clears it."
      : model.loading ? "Loading..." : model.view === "queue" && !model.connected ? "The player is not running yet. The queue starts with your first song."
      : model.view === "queue" ? `No songs queued. Press ${queueLast} on a song, album, or playlist to add it, or ${queueNext} to play it next.`
      : "Nothing here yet.";
  }

  private drawHeader() {
    const model = this.model, detail = model.detail;
    if (!detail) return;
    this.headerCover.setArt(detail.artwork);
    this.headerCover.setGlyph(glyph(detail));
    this.headerName.content = detail.name;
    if (model.display === "sections") {
      this.headerArtist.content = detail.genre ?? "";
      const count = (id: string, one: string, many: string) => { const total = model.shelves.find(shelf => shelf.id === id)?.items.length; return total ? `${total} ${total === 1 ? one : many}` : ""; };
      this.headerMeta.content = model.loading ? "Loading..." : joined(count("full-albums", "album", "albums"), count("singles", "single or EP", "singles and EPs"));
    } else {
      this.headerArtist.content = detail.artist || (detail.type.includes("playlist") ? "Playlist" : "");
      const seconds = model.items.reduce((total, item) => total + item.duration, 0);
      const count = model.more ? detail.trackCount : model.items.length || detail.trackCount;
      this.headerMeta.content = joined(detail.releaseDate?.slice(0, 4), detail.genre, count ? plural(count, "song") : "", seconds && !model.more ? `${Math.round(seconds / 60)} min` : "");
    }
    const loved = model.openFavourite;
    this.favouriteButton.visible = model.canFavouriteOpen;
    this.favouriteButton.set(loved ? icon.heart : icon.heartOutline, undefined, loved ? colour.heart : colour.faint);
    this.fitActions();
  }

  private drawSidebar() {
    // While editing, hidden entries show dimmed, and selecting an entry shows or hides it.
    const model = this.model, editing = this.editingSidebar, nav = model.navigation(editing), keys = this.keys;
    this.sidebarHints.visible = editing && !this.narrow;
    this.sidebarHints.content = new StyledText([fg(colour.muted)(keys.label("open")), fg(colour.faint)(" show or hide\n"), fg(colour.muted)(`${keys.label("move-up")} ${keys.label("move-down")}`), fg(colour.faint)(" move")]);
    const key = JSON.stringify([nav.map(item => [item.id, item.name, item.hidden]), model.view, editing]);
    if (key === this.lastSidebar) return;
    this.lastSidebar = key;
    // Home cannot be hidden, so it shows no eye while editing.
    const editable = (id: string) => editing && id !== "home";
    const row = (item: (typeof nav)[number]) => ({
      id: item.id, key: item.id, name: item.name, faint: item.hidden,
      // Only Favourite Songs has a glyph, its heart. While editing, an eye shows whether an entry is shown.
      lead: editable(item.id) ? item.hidden ? icon.hidden : icon.shown : item.id === "favourites" ? icon.heart : undefined,
      active: !editing && item.id === model.view,
      leadColour: item.hidden ? colour.faint : editable(item.id) ? colour.muted : colour.heart,
      activate: () => {
        if (editable(item.id)) void model.hide(item.id);
        else if (!editing) { void model.open(item.id); this.focusContent(); }
      },
    });
    // The library first, then Favourite Songs and the playlists under their own heading.
    const playlists = nav.filter(item => playlistEntry(item.id));
    this.sidebar.setRows([
      ...nav.filter(item => !playlistEntry(item.id)).map(row),
      ...playlists.length ? [{ id: "gap", name: "", heading: true, activate: () => {} }, { id: "playlists", name: "PLAYLISTS", heading: true, activate: () => {} }, ...playlists.map(row)] : [],
    ]);
    // Moving an entry keeps it selected. Opening a view selects that view.
    if (model.view !== this.lastView) { this.lastView = model.view; this.sidebar.selectKey(model.view); }
  }

  private drawSongs() {
    const model = this.model;
    if (model.view === "settings") {
      const rows = settingsRows(this.settings), key = JSON.stringify(["settings", rows.map(row => [row.id, row.right, row.description])]);
      if (key !== this.lastRows) { this.lastRows = key; this.lastItems = undefined; this.tracks.setRows(rows); }
      return;
    }
    const playing = model.playback.nowPlaying, shown = model.shown;
    // Loading a page replaces the items array, so comparing the array is enough to notice new songs.
    const key = JSON.stringify([model.view, playing?.name, playing?.artistName, this.tracks.columns, this.tracks.keep, this.tracks.rowHeight, this.tracks.sorted, model.lovedRevision, model.preferences.heartsInFavourites]);
    if (key === this.lastRows && shown === this.lastItems) return;
    this.lastRows = key; this.lastItems = shown;
    this.tracks.setRows(songRows(model, this.tracks.keep));
  }

  // The keys for what has focus, first in the shortcut window, and on the bottom line when the
  // listener asked for it.
  private here(): [string, string][] {
    const model = this.model, pairs: [Action | string, string][] = [];
    const item = this.item(), listed = this.grid.focused || this.tracks.focused;
    if (this.pairing.view) return model.pairing?.state === "confirm" ? [["⏎", "pair"], ["Esc", "cancel"]] : [["Esc", "close"]];
    if (this.devices.list) return [["↑↓", "choose"], ["⏎", this.devices.list.selected()?.right === "Pair" ? "pair" : "play here"], ["Esc", "close"]];
    if (this.search.focused) pairs.push(["↑↓", "choose"], ["⏎", "search"], ["Esc", "leave"]);
    else if (this.filterInput.focused) pairs.push(["↓", this.filterBar.values.open ? "choose" : "list"], ["⏎", "done"], ["Esc", "clear"]);
    else if (this.sidebar.focused) pairs.push(["open", this.editingSidebar ? "show or hide" : "open"], ["menu", "menu"], ["edit-sidebar", this.editingSidebar ? "done" : "arrange"]);
    else if (this.lyrics.panel.focused) pairs.push(["↑↓", "choose a line"], ["open", "play from it"], ["lyrics-back", "line before"], ["lyrics-forward", "next line"]);
    else if (model.view === "settings" && listed) pairs.push(["open", "change"]);
    else if (model.view === "queue" && item) pairs.push(["open", "play"], ["menu", "menu"], ["queue-next", "play next"], ["move-up", "move up"], ["move-down", "move down"], ["queue-remove", "remove"]);
    else if (item) pairs.push(["open", /albums|playlists|artists/.test(item.type) ? "open" : "play"], ["menu", "menu"], ...item.type.includes("artists") ? [] : [["queue-last", "add to the queue"], ["queue-next", "play next"]] as [Action, string][]);
    if (this.grid.focused && model.view === "home") pairs.push(["arrange-home", "choose what Home shows"]);
    if (listed && model.filterable) pairs.push(["filter", "filter"]);
    if (listed && this.filterBar.asCovers) pairs.push(["toggle-view", model.display === "grid" ? "list" : "covers"]);
    return pairs.map(([key, label]): [string, string] => [key in this.look.keys ? this.keys.label(key as Action) : key, label]).filter(([key]) => key);
  }

  private drawHints() {
    if (this.disposed || !this.look.layout.hints) return;
    const pairs = [...this.here(), [this.keys.label("help"), "all keys"], [this.keys.label("quit"), "quit"]].filter(([key]) => key) as [string, string][];
    // Narrow windows drop the hints before the last two, from the end.
    const length = () => pairs.reduce((sum, [key, label]) => sum + Bun.stringWidth(key) + Bun.stringWidth(label) + 4, -3);
    while (pairs.length > 2 && length() > this.renderer.terminalWidth - 4) pairs.splice(-3, 1);
    this.hints.content = new StyledText(pairs.flatMap(([key, label], index) => [fg(colour.muted)(`${index ? "   " : ""}${key} `), fg(colour.faint)(label)]));
  }

  drawPlayback() { this.player.draw(); this.topBar.draw(this.mainCells()); }

  // The song, album, playlist or artist that is highlighted.
  private item(): Media | undefined {
    if (this.grid.focused) return this.grid.selected()?.media;
    if (this.tracks.focused) return this.tracks.selected()?.media;
  }

  // Popups. Opening one closes the one before it, and closing one gives focus back.
  private show(make: (closed: () => void) => Popup | TextWindow | Prompt) {
    this.popup?.close();
    const focus = this.renderer.currentFocusedRenderable;
    const made = make(() => {
      if (this.popup === made) this.popup = undefined;
      if (this.disposed) return;
      if (focus && !focus.isDestroyed && !focus.focused && made instanceof Prompt) focus.focus();
      this.drawHints();
    });
    this.popup = made;
  }

  private openMenu(item: Media, at: Anchor, place: { queued?: boolean; player?: boolean } = {}) {
    if (this.search.focused) { this.results.dismiss(); this.focusContent(); }
    const items = menuFor(this.model, item, {
      copy: text => this.copy(text), showCredits: (song, credits) => this.showCredits(song, credits),
      showLyrics: () => { if (!this.lyricsWanted) this.toggleLyrics(); },
      nameList: done => this.show(closed => new Prompt(this.renderer, "New playlist", "Its name", done, closed)),
      opened: () => { if (!this.disposed) this.focusContent(); },
    }, place);
    // The keys that do the same teach themselves here. f and l act on the playing song and the open page.
    const keys: Record<string, Action> = { play: "open", open: "open", "play-next": "queue-next", queue: "queue-last", unqueue: "queue-remove", lyrics: "lyrics", ...place.player ? { favourite: "favourite" } : item.id === this.model.detail?.id ? { favourite: "favourite-album" } : {} };
    this.openItems(items, item.name, at, keys);
  }
  private openItems(items: MenuItem[], title: string, at: Anchor, keys: Record<string, Action> = {}) {
    const anchor = { x: at.x, y: at.y };
    const choices = (list: MenuItem[], popup: () => Popup): Choice[] => list.map(entry => ({
      id: entry.id, label: entry.label, lead: icon[entry.icon], leadColour: entry.icon === "heart" ? colour.heart : undefined, group: entry.group, more: !!entry.items, right: keys[entry.id] && this.keys.label(keys[entry.id]!),
      run: () => { if (entry.items) popup().push(entry.label, choices(entry.items, popup)); else { popup().close(); void entry.run?.(); } },
    }));
    this.show(closed => { const popup: Popup = new Popup(this.renderer, { id: "menu", title, anchor: () => anchor, most: 46, width: 26, modal: true, closed }, choices(items, () => popup)); return popup; });
  }

  private openSidebarMenu(id: string, at: Anchor) {
    const model = this.model, entry = model.navigation(true).find(item => item.id === id);
    if (!entry) return;
    const items: MenuItem[] = [{ id: "open", label: "Open", icon: "playlist", run: () => { void model.open(id); this.focusContent(); } }];
    if (entry.media) items.push(...menuFor(model, entry.media, { copy: text => this.copy(text), showCredits: () => {}, nameList: () => {}, opened: () => this.focusContent() }).filter(item => ["play", "shuffle", "play-next", "queue", "link", "remove"].includes(item.id)));
    if (id !== "home") items.push({ id: "hide", label: entry.hidden ? "Show in the sidebar" : "Hide from the sidebar", icon: entry.hidden ? "shown" : "hidden", group: true, run: () => model.hide(id) });
    items.push({ id: "arrange", label: "Arrange the sidebar", icon: "queue", group: id === "home", run: () => this.editSidebar(true) });
    this.openItems(items, entry.name, at);
  }

  // What can be done with a shelf of Home, from the ⋯ beside its name.
  private openShelfMenu(id: string, at: Anchor) {
    const model = this.model, shelf = model.homeShelves.find(entry => entry.id === id);
    if (!shelf) return;
    const shown = model.homeShelves.filter(entry => !entry.hidden), index = shown.findIndex(entry => entry.id === id);
    this.openItems([
      ...index > 0 ? [{ id: "shelf-up", label: "Move up", icon: "up" as const, run: () => model.moveShelf(id, -1, true) }] : [],
      ...index < shown.length - 1 ? [{ id: "shelf-down", label: "Move down", icon: "down" as const, run: () => model.moveShelf(id, 1, true) }] : [],
      { id: "shelf-hide", label: "Hide this shelf", icon: "hidden", run: () => model.hideShelf(id) },
      { id: "shelf-all", label: "Choose what Home shows", icon: "covers", group: true, run: () => this.arrangeHome() },
    ], shelf.title, at);
  }
  // Every shelf Home can have. Enter shows or hides one, and the keys that move a song in the queue
  // move a shelf.
  private arranging?: { popup: Popup; choices: () => Choice[] };
  private arrangeHome() {
    const model = this.model, keys = this.keys;
    const choices = (): Choice[] => model.homeShelves.map(shelf => ({ id: shelf.id, label: shelf.title, lead: shelf.hidden ? icon.hidden : icon.shown, leadColour: shelf.hidden ? colour.faint : colour.accent, detail: shelf.hidden ? "hidden" : undefined, run: () => void model.hideShelf(shelf.id) }));
    this.show(closed => {
      const popup = new Popup(this.renderer, { id: "arrange-home", title: "What Home shows", width: 40, modal: true, foot: `${keys.label("open")} show or hide  ${keys.label("move-up")} ${keys.label("move-down")} move`, closed: () => { this.arranging = undefined; closed(); } }, choices());
      this.arranging = { popup, choices };
      return popup;
    });
  }

  private choose(title: string, values: { label: string; detail?: string; active: boolean; run: () => void }[], at: Anchor = { ...this.tracks.selectedAt(), height: 2 }) {
    this.show(closed => {
      const popup: Popup = new Popup(this.renderer, { id: "choices", title, anchor: () => at, width: 24, modal: true, closed },
        values.map((value, index) => ({ id: String(index), label: value.label, detail: value.detail, active: value.active, lead: value.active ? icon.check : " ", leadColour: colour.accent, run: () => { popup.close(); value.run(); } })), Math.max(0, values.findIndex(value => value.active)));
      return popup;
    });
  }

  private openSort() {
    const model = this.model, button = this.filterBar.area.visible ? this.filterBar.buttons[0]! : undefined;
    if (!model.sortable.length) return;
    this.choose("Order", model.sortable.map(sort => ({ label: sorts[sort], active: sort === model.filter.sort, run: () => void model.setFilter({ sort }) })), button ? { x: button.x, y: button.y } : { x: this.trackPanel.x + 2, y: this.trackPanel.y });
  }
  // A click on a column sorts by it, a second one reverses it, and a third returns to the list's own order.
  private sortBy(sort: Sort) {
    const { filter } = this.model;
    void this.model.setFilter(filter.sort !== sort ? { sort, descending: false } : filter.descending ? { sort: "playlist", descending: false } : { descending: true });
  }

  private toggleView() {
    const view = this.model.view;
    if (view !== "albums" && view !== "artists") return;
    const list = !this.model.asList.has(view), chosen = this.item()?.id;
    if (list) this.model.asList.add(view); else this.model.asList.delete(view);
    // The choice is kept for the next start. The look here already has it, so nothing is rebuilt.
    this.look.lists[view] = list ? "list" : "covers";
    this.options.changeLook?.({ lists: { [view]: this.look.lists[view] } });
    this.lastShelves = "";
    this.update();
    if (chosen) { if (list) this.tracks.selectKey(chosen); else this.grid.select(chosen); }
    this.focusContent();
  }

  private openShortcuts() {
    const blocks: Block[] = [], here = this.here();
    if (here.length) blocks.push({ title: "Here", lines: here.map(([key, label]) => ({ left: label[0]!.toUpperCase() + label.slice(1), right: key })) });
    for (const action of actions) {
      const { group, label } = describeAction(action), keys = this.keys.labels(action);
      if (!keys) continue;
      let block = blocks.find(entry => entry.title === group);
      if (!block) blocks.push(block = { title: group, lines: [] });
      block.lines.push({ left: label, right: keys });
    }
    this.show(closed => new TextWindow(this.renderer, { id: "shortcuts", title: "Shortcuts", blocks, column: 36, columns: 3, closed }));
  }
  private showCredits(song: Media, credits: CreditGroup[]) {
    this.show(closed => new TextWindow(this.renderer, { id: "credits", title: song.name, column: 48, columns: 2, closed, blocks: credits.map(group => ({ title: group.title, lines: group.people.map(person => ({ left: person.name, right: person.roles.join(", ") })) })) }));
  }
  private copy(text: string) {
    const copied = this.renderer.copyToClipboardOSC52(text);
    this.model.status = copied ? `Copied ${text}` : text; this.model.changed();
  }

  // Under the search field: the search itself, Apple's suggestions, and the best matches.
  private liveResults(): { title?: string; choices: Choice[] } {
    const model = this.model, { term, terms, items } = model.suggestions;
    if (!term || term !== this.search.value.trim()) return { choices: [] };
    const search = (text: string) => { this.search.value = text; this.runSearch(); };
    const kinds: [string, string, string][] = [["artists", "Artist", icon.artist], ["albums", "Album", icon.album], ["playlists", "Playlist", icon.playlist], ["songs", "Song", icon.songs]];
    return { choices: [
      ...[...new Set([term, ...terms])].slice(0, 4).map((text, index) => ({ id: `term:${text}`, lead: icon.search, label: text, detail: index ? undefined : "search", run: () => search(text) })),
      ...items.map((item, index): Choice => {
        const [, kind, lead] = kinds.find(([type]) => item.type.includes(type)) ?? kinds[3]!;
        return { id: `item:${item.type}:${item.id}`, group: index === 0, lead, label: item.name, detail: joined(kind, item.artist),
          run: () => { this.results.dismiss(); void model.activate(item); this.focusContent(); },
          menu: at => { this.results.dismiss(); this.focusContent(); this.openMenu(item, at); } };
      }),
    ] };
  }
  private runSearch() {
    if (!this.search.value.trim()) return;
    this.results.dismiss();
    void this.model.search(this.search.value); this.tracks.focus();
  }

  private back() {
    const closed = this.model.back();
    if (!closed) return false;
    this.update();
    this.returnTo(closed);
    return true;
  }
  // Highlights the page that was closed in the list it was opened from.
  private returnTo(closed?: Media) {
    if (!closed) return this.focusContent();
    // On an artist page the closed album is in a shelf, and anything else was opened from its top songs.
    const shelf = this.model.display === "sections" && this.model.shelves.some(shelf => shelf.items.some(item => item.id === closed.id));
    if (this.model.display === "sections") (shelf ? this.grid : this.tracks).focus();
    if (this.contentPart() === this.grid) this.grid.select(closed.id); else this.tracks.selectKey(closed.id);
    this.focusContent();
  }
  // The page before this one, or the one that was left by going back. A window over the page closes first.
  private turnPage(forward: boolean) {
    const model = this.model, detail = model.detail;
    if (this.coverView.open || this.popup || this.devices.open) { if (!forward) { this.coverView.close(); this.popup?.close(); this.devices.close(); } return; }
    if (this.lyrics.isShown && !this.trackPanel.visible) return this.toggleLyrics();
    if (!(forward ? model.nextPage() : model.previousPage())) return;
    this.results.dismiss();
    if (model.view === "search") this.search.value = model.title.replace(/^Search: /, "");
    this.update();
    this.returnTo(forward ? undefined : detail);
  }
  // The highlighted song, album, or playlist goes after the playing song (next) or to the end of the queue.
  private enqueue(next: boolean) {
    const item = this.item();
    if (this.tracks.focused && this.model.view === "queue") { this.model.status = `This song is queued. ${this.keys.label("queue-next")} plays it next.`; this.model.changed(); return; }
    if (item) void this.model.enqueue(item, next);
    else { this.model.status = "Highlight a song, album, or playlist to queue it."; this.model.changed(); }
  }
  // Queue edits move the highlight with the song. Places in a filtered queue are not the queue's own.
  private moveQueued(to: number) {
    const from = this.tracks.index;
    if (this.model.filtering) { this.model.status = "Clear the filter to move songs in the queue."; this.model.changed(); return; }
    to = Math.min(Math.max(0, to), this.model.items.length - 1);
    if (to === from) return;
    this.tracks.index = to;
    void this.model.moveQueued(from, to);
  }
  private editingQueue() { return this.model.view === "queue" && this.tracks.focused && this.model.shown.length > 0; }

  // Home stays first and visible. The other sidebar entries can be moved and hidden.
  private reorder(direction: number) { const id = this.sidebar.selectedId(); if (id && id !== "home") void this.model.reorder(id, direction); }
  private editSidebar(editing: boolean) {
    if (editing === this.editingSidebar) return;
    this.editingSidebar = editing;
    if (editing) this.sidebar.focus();
    this.update();
    // A hidden entry leaves the list, so the selection returns to the open view.
    if (!editing) this.sidebar.selectKey(this.model.view);
  }

  private showCover() {
    const detail = this.model.detail, song = this.model.playback.nowPlaying;
    if (detail?.artwork) this.coverView.show(detail.artwork, detail.name, detail.artist || detail.genre || "");
    else if (song) this.coverView.show(song.artwork?.url, song.albumName ?? song.name ?? "", song.artistName ?? "");
  }

  private nextPanel(direction: number) {
    // Lyrics shown in place of the content hide the filter and the songs, so Tab skips them.
    const content = !this.trackPanel.visible ? [] : [...this.filterBar.area.visible ? [this.filterInput] : [], ...this.model.display === "sections" ? [this.tracks, this.grid].filter(target => target.visible) : [this.contentPart()]];
    const targets = [...this.topBar.bar.visible ? [this.search] : [], this.sidebar, ...content, ...this.lyrics.isShown ? [this.lyrics.panel] : []];
    const index = targets.findIndex(target => target.focused);
    targets[(index + targets.length + direction) % targets.length]!.focus();
  }

  // Turns a key into what it does where the focus is. Undefined leaves the key to a text field.
  private actionFor(key: KeyEvent, is: (...wanted: Action[]) => boolean): (() => void) | undefined {
    const model = this.model, nothing = () => {};
    const playback = is("play-pause") ? () => void model.act("/playback/toggle") : undefined;
    // The arrow keys always move. They stay the same whatever the other keys are.
    const arrow = key.shift || key.ctrl || key.meta ? "" : key.name;
    if (key.ctrl && key.name === "c") return this.quit;
    // The pairing prompt takes the keys, except play/pause.
    if (this.pairing.view) return () => this.pairing.press(key.name);
    if (is("previous-page", "next-page") && (key.name.startsWith("mouse-") || !this.search.focused && !this.filterInput.focused && !(this.popup instanceof Prompt))) return () => this.turnPage(is("next-page"));
    if (this.popup instanceof Prompt) {
      const prompt = this.popup;
      return arrow === "return" ? () => prompt.submit() : arrow === "escape" ? () => prompt.close() : arrow === "tab" ? nothing : undefined;
    }
    const direction = is("up") ? -1 : is("down") ? 1 : 0;
    if (this.popup) {
      const popup = this.popup, window = popup instanceof TextWindow, page = window ? popup.page : 8;
      const step = direction || (is("page-up") ? -page : is("page-down") ? page : is("first") ? -1e6 : is("last") ? 1e6 : 0);
      const shelf = this.arranging?.popup === popup ? this.arranging.popup.chosen : undefined;
      if (shelf && is("move-up", "move-down")) return () => void model.moveShelf(shelf.id, is("move-down") ? 1 : -1);
      if (step) return () => popup.move(step);
      if (window) return is("back", "open", "help", "quit") ? () => popup.close() : playback ?? nothing;
      if (is("open") || arrow === "right" && popup.chosen?.more) return () => popup.choose();
      if (is("back") || arrow === "left") return () => { if (!popup.back() && arrow !== "left") popup.close(); };
      return is("menu", "quit") ? () => popup.close() : playback ?? nothing;
    }
    // The devices popup takes the keys, except play/pause, so none of them changes what it covers.
    if (this.devices.open) {
      const name = is("up") ? "up" : is("down") ? "down" : is("first") ? "home" : is("last") ? "end" : is("open") ? "return" : is("back", "devices", "next-panel", "previous-panel") ? "escape" : "";
      return name ? () => this.devices.press(name) : is("quit") ? () => this.devices.close() : playback ?? nothing;
    }
    // The enlarged cover takes the keys, except play/pause and quit.
    if (this.coverView.open) return playback ?? (is("quit") ? this.quit : is("back", "open", "cover") ? () => this.coverView.close() : nothing);

    const values = this.filterInput.focused ? this.filterBar.values : undefined, typing = this.search.focused ? this.results : values;
    if (is("next-panel") && (!typing || arrow === "tab")) return () => this.nextPanel(1);
    if (is("previous-panel") && (!typing || key.name === "tab")) return () => this.nextPanel(-1);
    if (typing) {
      // The filter's values stand in one row, between its text and the list.
      if (values && arrow === "down") return () => { if (values.open && values.index < 0) values.move(1); else this.focusContent(); };
      if (values && values.index >= 0 && (arrow === "left" || arrow === "right" || arrow === "up")) return () => values.move(arrow === "up" ? -1 - values.index : arrow === "left" ? -1 : 1);
      if (arrow === "up" || arrow === "down") return () => typing.move(arrow === "up" ? -1 : 1);
      if (arrow === "return") return typing.open ? () => { if (!typing.choose()) { if (this.search.focused) this.runSearch(); else this.focusContent(); } } : undefined;
      if (arrow === "escape") return () => {
        if (this.filterInput.focused && this.filterInput.value) { this.filterInput.value = ""; typing.typed(); void model.setFilter({ text: "" }); return; }
        this.focusContent();
      };
      // Letters belong to the text. Keys with Ctrl or Alt keep their meaning.
      if (!key.ctrl && !key.meta) return undefined;
    }

    const grid = this.grid.focused, lyrics = this.lyrics.panel.focused, sidebar = this.sidebar.focused, listed = grid || this.tracks.focused;
    const filterable = model.filterable && this.trackPanel.visible;
    if (is("back") && !(typing && arrow !== "escape")) return () => {
      if (lyrics && this.lyrics.browsing) return this.lyrics.release();
      if (this.lyrics.isShown && !this.trackPanel.visible) return this.toggleLyrics();
      if (listed && model.filter.text) return void model.setFilter({ text: "" });
      if (this.editingSidebar) return this.editSidebar(false);
      if (!this.back()) this.focusContent();
    };
    if (is("search")) return () => { this.search.focus(); this.results.update(); };
    if (is("quit")) return this.quit;
    if (is("help")) return () => this.openShortcuts();

    if (sidebar) {
      if (this.editingSidebar && is("move-up", "move-down")) return () => this.reorder(is("move-down") ? 1 : -1);
      if (is("edit-sidebar")) return () => this.editSidebar(!this.editingSidebar);
      if (is("menu")) return () => { const id = this.sidebar.selectedId(); if (id) this.openSidebarMenu(id, { ...this.sidebar.selectedAt(), height: 1 }); };
      if (this.sidebar.horizontal && (is("lyrics-back", "lyrics-forward"))) return () => this.sidebar.move(is("lyrics-back") ? -1 : 1);
    }
    if (lyrics) {
      if (direction) return () => this.lyrics.move(direction);
      if (is("page-up", "page-down", "first", "last")) return () => this.lyrics.move(is("page-up") ? -8 : is("page-down") ? 8 : is("first") ? -1e6 : 1e6);
      if (is("open")) return () => void this.lyrics.jump();
      // Untimed lyrics have no line to play from, so the arrows seek as elsewhere.
      if (is("lyrics-back", "lyrics-forward")) return () => { const step = is("lyrics-forward") ? 1 : -1; if (!this.lyrics.step(step) && (arrow === "left" || arrow === "right")) void model.seek(step * 10); };
    }
    if (grid && model.view === "home" && is("arrange-home")) return () => this.arrangeHome();
    if (this.editingQueue()) {
      if (is("move-up", "move-down")) return () => this.moveQueued(this.tracks.index + (is("move-down") ? 1 : -1));
      if (is("queue-next")) return () => this.moveQueued(0);
      if (is("queue-remove")) return () => { const item = this.item(); if (item) void model.removeQueued(model.items.indexOf(item)); };
    }

    if (filterable) {
      if (is("filter")) return () => { this.filterWanted = true; this.update(); this.filterInput.focus(); };
      if (model.sortable.length) {
        if (is("reverse")) return () => void model.setFilter({ descending: !model.filter.descending });
        if (is("sort")) return () => this.openSort();
        if (is("favourites-only") && model.canShowFavourites) return () => void model.setFilter({ loved: !model.filter.loved });
      }
      if (is("toggle-view") && this.filterBar.asCovers) return () => this.toggleView();
    }
    if (is("menu")) return () => {
      const item = this.item();
      if (item) this.openMenu(item, { ...(grid ? this.grid : this.tracks).selectedAt(), height: 1 }, { queued: model.view === "queue" });
      else if (model.playing) this.openMenu(model.playing, { x: this.player.panel.x + 12, y: this.player.panel.y }, { player: true });
    };
    if (is("queue-last", "queue-next")) return () => this.enqueue(is("queue-next"));
    if (is("lyrics")) return () => this.toggleLyrics();
    if (is("devices")) return () => this.devices.toggle();
    if (is("queue", "settings")) return () => { void model.open(is("queue") ? "queue" : "settings"); this.focusContent(); };
    if (is("cover")) return () => this.showCover();

    if (direction && model.display === "sections") {
      if (grid && direction < 0 && this.grid.atTop() && this.tracks.visible) return () => this.tracks.focus();
      if (this.tracks.focused && direction > 0 && this.tracks.atEnd() && this.grid.selected()) return () => this.grid.focus();
    }
    if (grid) {
      if (direction) return () => this.grid.move(0, direction);
      if (arrow === "left" || arrow === "right") return () => this.grid.move(arrow === "right" ? 1 : -1, 0);
      if (is("page-up", "page-down")) return () => this.grid.move(0, is("page-up") ? -this.grid.rows : this.grid.rows);
      if (is("first", "last")) return () => this.grid.end(is("first") ? -1 : 1);
      if (is("open")) return () => this.grid.activate();
    } else {
      const list = sidebar ? this.sidebar : this.tracks;
      if (direction) return () => list.move(direction);
      if (is("page-up", "page-down", "first", "last")) return () => list.move(is("first") ? -list.rows.length : is("last") ? list.rows.length : is("page-up") ? -list.page : list.page);
      if (is("open")) return () => list.activate();
    }

    if (playback) return playback;
    if (is("next", "previous")) return () => void model.skip(is("next") ? 1 : -1);
    if (is("favourite")) return () => void model.toggleFavourite();
    if (is("favourite-album") && model.canFavouriteOpen) return () => void model.toggleOpenFavourite();
    if (is("seek-back", "seek-forward")) return () => void model.seek(is("seek-back") ? -10 : 10);
    if (is("volume-up", "volume-down")) return () => void model.volume(is("volume-up") ? 0.05 : -0.05);
    if (is("shuffle")) return () => void model.act("/playback/shuffle/toggle");
    if (is("repeat")) return () => void model.act("/playback/repeat/toggle");
  }

  private handleKey(key: KeyEvent) {
    if (key.eventType === "release" || this.disposed) return;
    const meant = this.keys.match(key);
    const action = this.actionFor(key, (...wanted) => wanted.some(name => meant.has(name)));
    if (action) { key.preventDefault(); key.stopPropagation(); action(); }
    // Moving the highlight between a song and an album changes the keys that apply. Quitting
    // and restarting have already destroyed the hints by now.
    if (!this.disposed) this.drawHints();
  }

  dispose() {
    if (this.disposed) return;
    this.popup?.close();
    this.disposed = true;
    this.results.close();
    this.coverView.close();
    this.devices.close();
    this.pairing.close();
    this.lyrics.dispose();
    this.toast.dispose();
    this.model.off("change", this.change); this.renderer.off("resize", this.resize); this.renderer.off("capabilities", this.capabilities); this.renderer.off("focused_renderable", this.focusChange); this.renderer.keyInput.off("keypress", this.key); this.releaseMouse();
    this.root.destroyRecursively();
  }
}
