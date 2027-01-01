# Changing the interface

Everything about how Peel looks and which keys it answers is in one file, `interface.json`. Settings changes the options people use most and saves them to the same file. You only write down what you want to be different, and every other option keeps its default.

## Editing the file

Run `peel --interface`. It creates the file if it is missing, prints its path, and lists what is wrong in it. The Everything else row in Settings copies the path too.

| System | The file |
| --- | --- |
| Linux | `~/.config/peel/interface.json` |
| macOS | `~/Library/Application Support/peel/interface.json` |
| Windows | `%APPDATA%\peel\interface.json` |

Peel shows a change as soon as you save the file. The music, the open page and the chosen row stay. A wrong option keeps its default, and Peel names it in a message and in Settings. A file that is not valid JSON keeps the look you had until it is fixed.

This example puts the player at the top, opens Albums as a list, changes one colour, and moves quitting to Ctrl+Q:

```json
{
  "$schema": "https://raw.githubusercontent.com/JR-4B3/Peel/main/docs/interface.schema.json",
  "theme": "tokyo-night",
  "colours": { "accent": "#ff9e64" },
  "layout": { "order": ["player", "search", "content"], "sidebarWidth": 28 },
  "player": { "controls": ["previous", "rewind", "play", "forward", "next"] },
  "lists": { "albums": "list", "songColumns": ["artist", "album", "genre", "year", "time"] },
  "keys": { "quit": "ctrl+q" }
}
```

The `$schema` line gives editors such as VS Code completion and checks. The order of `controls`, `songColumns` and `albumColumns` is the order on the screen, and an entry you leave out is hidden.

## Letting an agent do it

Give a coding agent this page and say what you want. It needs no checkout and changes no code. It edits the file that `peel --interface` prints and runs `peel --interface` again. The exit code is 1 while something in the file is wrong, with one line per problem.

## Keys

A key is a letter, a sign, or a name: `space`, `return`, `escape`, `tab`, `backspace`, `delete`, `up`, `down`, `left`, `right`, `pageup`, `pagedown`, `home`, `end`, and `mouse-back` and `mouse-forward` for the thumb buttons of a mouse. `ctrl+`, `alt+` and `shift+` go before it. An action takes one key or a list, and an empty list removes its keys. The arrow keys always move in lists and covers, and Ctrl+C always quits.

Which shelves Home has, and their order, are not in this file. Shift+H on Home sets them, and so does What Home shows in Settings. Peel keeps them in `layout.json` beside this file, as it does the order of the sidebar.

The `?` window lists the keys as you set them. The keys for what you are looking at come first.

## Options

<!-- options -->

### Style

| Option | Values | Default | What it does |
| --- | --- | --- | --- |
| `theme` | `peel`, `mocha`, `latte`, `nord`, `gruvbox`, `tokyo-night`, `rose-pine`, `apple` | `"peel"` | The colours everything starts from. |
| `background` | `auto`, `terminal`, `theme` | `"auto"` | terminal keeps the terminal's own background, theme paints the theme's. auto paints it only when a light theme meets a dark terminal, or the other way round. |
| `colours` | Names and values, see below | `{}` | Single colours that replace the theme's. |
| `icons` | `auto`, `nerd`, `plain` | `"auto"` | nerd uses Nerd Font symbols, plain uses characters nearly every font has. auto picks plain only in terminals known to lack them. |
| `symbols` | Names and values, see below | `{}` | Single symbols that replace the icon set's, one cell wide each. |
| `separator` | Text | `" · "` | What stands between names on one line, such as an artist and an album. |
| `corners` | `rounded`, `single`, `double`, `heavy`, `none` | `"rounded"` | The lines around panels and floating windows. none draws panels without lines. Floating windows keep theirs, so they stand out. |

### Layout

| Option | Values | Default | What it does |
| --- | --- | --- | --- |
| `layout.start` | `home`, `new`, `favourites`, `songs`, `albums`, `artists`, `queue` | `"home"` | The page Peel opens with. |
| `layout.order` | A list of `search`, `content`, `player` | `["search","content","player"]` | The parts from top to bottom. Put player first to have it at the top. A part left out is hidden, and the search field then shows while it is in use. |
| `layout.sidebar` | `left`, `right`, `tabs` | `"left"` | Where the library and the playlists are. tabs shows them in one row above the content, as narrow windows always do. |
| `layout.sidebarWidth` | 16 to 48 | `24` | The sidebar's width in cells. |
| `layout.lyrics` | `right`, `left` | `"right"` | The side of the content that lyrics open on. |
| `layout.lyricsWidth` | `auto`, or 24 to 120 | `"auto"` | The width of the lyrics beside the content, in cells. auto takes 30% of the window, from 34 to 56 cells. The content keeps at least 45. |
| `layout.hints` | `true`, `false` | `false` | Shows the keys for what has focus in a line at the bottom. The shortcut window (?) always lists them. |

### Player

| Option | Values | Default | What it does |
| --- | --- | --- | --- |
| `player.buttons` | `auto`, `large`, `medium`, `small` | `"auto"` | large draws the playback buttons three rows tall, medium two, and small one. auto uses medium where the window has room. |
| `player.song` | `auto`, `wide`, `row`, or 15 to 85 | `"auto"` | The room for the song beside the large or medium buttons. auto keeps the buttons in the middle of the window. wide moves them to the right, so longer titles fit. row puts the song on rows above the buttons, across the whole player, where the window is high enough. A number is the song's share of the player in percent, as far as the buttons and the sound leave room. |
| `player.controls` | A list of `shuffle`, `previous`, `rewind`, `play`, `forward`, `next`, `repeat` | `["shuffle","previous","play","next","repeat"]` | The playback buttons, from left to right. |
| `player.cover` | `true`, `false` | `true` | Shows the playing song's cover. |
| `player.quality` | `true`, `false` | `true` | Shows the stream's quality, such as Lossless · 48 kHz. |
| `player.volume` | `true`, `false` | `true` | Shows the volume and its buttons. The mouse wheel and the keys work without them. |

### Lists

| Option | Values | Default | What it does |
| --- | --- | --- | --- |
| `lists.albums` | `covers`, `list` | `"covers"` | How Albums opens. The toggle-view key switches it. |
| `lists.artists` | `covers`, `list` | `"covers"` | How Artists opens. |
| `lists.covers` | `auto`, `small`, `medium`, `large` | `"auto"` | The size of covers. auto fills the panel best. |
| `lists.rows` | `auto`, `one-line`, `two-line` | `"auto"` | one-line lists songs as a table, two-line puts the artist under the title. auto uses a table where it fits. |
| `lists.songColumns` | A list of `artist`, `album`, `genre`, `year`, `added`, `songs`, `time` | `["artist","album","time"]` | The columns after the title in song lists. The ones that do not fit are left out, the last ones first, but time and artist stay longest. A list also shows what it is filtered or sorted by. |
| `lists.widths` | Values for `title`, `artist`, `album`, `genre` | `{}` | How the names in a table share its width. Usually title has 4 parts, artist and album 3, and genre 2. |
| `lists.albumColumns` | A list of `artist`, `album`, `genre`, `year`, `added`, `songs`, `time` | `["artist","genre","year","songs"]` | The columns after the title when Albums is a list. |

### Colours

The names for `colours`: `text`, `background`, `muted`, `faint`, `accent`, `ink`, `selected`, `surface`, `field`, `line`, `heart`, `playing`, `soon`.

### Symbols

The names for `symbols`: `home`, `heart`, `heartOutline`, `playlist`, `songs`, `album`, `artist`, `queue`, `search`, `play`, `pause`, `previous`, `next`, `shuffle`, `shuffleOff`, `repeat`, `repeatOff`, `repeatOne`, `volumeDown`, `volumeUp`, `back`, `hidden`, `shown`, `edit`, `done`, `filter`, `sort`, `left`, `right`, `lyrics`, `settings`, `quality`, `update`, `devices`, `speaker`, `laptop`, `link`, `console`, `memory`, `textSize`, `capLeft`, `capRight`, `more`, `check`, `rewind`, `forward`, `covers`, `list`, `palette`, `keys`, `file`, `station`, `up`, `down`, `bar`, `barRest`.

### Keys

| Action | What it does | Default keys |
| --- | --- | --- |
| `play-pause` | Playback: play or pause | `space`, `ctrl+p` |
| `next` | Playback: next song | `n` |
| `previous` | Playback: previous song | `p` |
| `seek-back` | Playback: back 10 seconds | `shift+left`, `left` |
| `seek-forward` | Playback: forward 10 seconds | `shift+right`, `right` |
| `volume-up` | Playback: volume up | `+`, `=` |
| `volume-down` | Playback: volume down | `-` |
| `shuffle` | Playback: shuffle | `s` |
| `repeat` | Playback: repeat | `r` |
| `favourite` | Playback: favourite the playing song | `f` |
| `menu` | Songs and albums: open the menu | `m` |
| `queue-last` | Songs and albums: add to the queue | `e` |
| `queue-next` | Songs and albums: play next | `shift+e` |
| `favourite-album` | Songs and albums: favourite the open album or artist | `l` |
| `filter` | Lists: filter this list | `shift+f` |
| `sort` | Lists: change the order | `o` |
| `reverse` | Lists: reverse the order | `shift+o` |
| `favourites-only` | Lists: only favourites | `*` |
| `toggle-view` | Lists: covers or list | `v` |
| `search` | Go to: search apple music | `/`, `ctrl+f` |
| `queue` | Go to: queue | `u` |
| `devices` | Go to: devices | `d` |
| `lyrics` | Go to: lyrics | `y` |
| `cover` | Go to: large cover | `c` |
| `help` | Go to: shortcuts | `?` |
| `settings` | Go to: settings | `,` |
| `quit` | Go to: quit peel | `q` |
| `up` | Move: up | `up`, `k` |
| `down` | Move: down | `down`, `j` |
| `page-up` | Move: one page up | `pageup` |
| `page-down` | Move: one page down | `pagedown` |
| `first` | Move: first row | `home` |
| `last` | Move: last row | `end` |
| `open` | Move: open or play | `return` |
| `back` | Move: back | `escape`, `backspace` |
| `previous-page` | Move: page before this one | `alt+left`, `mouse-back` |
| `next-page` | Move: page you came back from | `alt+right`, `mouse-forward` |
| `next-panel` | Move: next panel | `tab` |
| `previous-panel` | Move: previous panel | `shift+tab` |
| `queue-remove` | In the queue: remove the song | `x`, `delete` |
| `move-up` | In the queue: move up | `shift+up`, `shift+k` |
| `move-down` | In the queue: move down | `shift+down`, `shift+j` |
| `edit-sidebar` | In the sidebar: arrange the sidebar | `e` |
| `arrange-home` | On Home: choose what home shows | `shift+h` |
| `lyrics-back` | In the lyrics: previous line | `h`, `left` |
| `lyrics-forward` | In the lyrics: next line | `l`, `right` |

<!-- /options -->

## The filter

The filter above a list takes plain words and fields. Words match titles, artists and albums, without case or accents. Fields can follow each other, such as `genre rock year 70s`. A value in quotes ends its field, so `artist "Frank Ocean" blonde` looks for blonde everywhere. After a field such as `year ` or `artist `, the row under the filter lists the values your library has, with how many match. Click one, or press down, choose with left and right, and press Enter.

| Field | Examples |
| --- | --- |
| `year` | `year 2017`, `year 2017-2020`, `year 90s`, `year >2018`, `year -2000` |
| `added` | `added 2024`, `added >2022` |
| `artist`, `album`, `title`, `genre` | `artist kanye west`, `genre "R&B/Soul"` |
| `length` | `length <3:00`, `length 4-6` |
| `songs` | `songs >10`, the number of songs on an album |
| `favourites` | only favourites |

The list shows each field you name, as a column or in a song's second line, and covers show it below the artist. So `year` alone is a quick way to see the years. A year range or a decade also works without `year`. A field is offered only where the list has it, and Albums and Artists take the same filter as songs.

## Building another interface

The terminal interface is only in `src/ui/`. The rest of Peel does not know it, and a test in `tests/interface.test.ts` fails if a file outside `src/ui/` imports it or OpenTUI. An interface of another kind, such as a window, can use the same parts:

- **`src/model.ts`.** `Model` holds what is on the screen and does what the listener asks. An interface listens for `change`, reads `view`, `shown`, `shelves`, `playback` and `status`, and calls `open`, `activate`, `act`, `search`, `suggest`, `enqueue` and `setFilter`. `statusCount` grows with each message.
- **`src/menu.ts`.** `menuFor` returns the entries for a song, album, playlist or artist, with what each one does.
- **`src/filter.ts`.** The filter's language and its suggestions.
- **`src/lyrics.ts`.** `LyricsSource` finds the lyrics, `SongClock` says where the song is between the player's reports, and `sungLength` how much of a line is sung.

`src/index.ts` shows how the model, the player and the interface are put together. `src/ui/shell.ts` opens the terminal interface and is the place where another one would start.

In the terminal interface, `look.ts` has the options, `theme.ts` the colours and symbols, `keys.ts` the actions and their keys, `popup.ts` the floating windows, and `controls.ts` the shapes of the playback buttons. After changing an option or a key, run `bun scripts/interface-docs.ts`, which writes the tables above and [interface.schema.json](interface.schema.json).
