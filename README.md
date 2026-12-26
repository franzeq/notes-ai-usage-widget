# Notes + AI usage widget

A small, always-visible desktop companion for Windows, built with Electron:

- **AI usage widget**: how much of your **Claude** and **Codex** usage you have left, for the
  5-hour session window and the weekly limit, as two rings per provider plus the time until each reset.
- **Floating notes**: lightweight sticky notes with `**bold**`, which snap to each other, to the
  screen edges and to the usage widget.

![The usage widget with a note stacked below it](docs/screenshot.png)

## Features

**Usage widget**
- Outer ring = weekly limit, inner ring = 5-hour session. Percentages are what's **left**.
- Colors follow your pace, not just the amount: cyan/green while you're fine, yellow or red when you're
  spending faster than the time left in the window allows (or when less than 20 % / 15 % remains).
- Countdown to each reset. A window that hasn't started yet shows a blank time.
- Tray icon tooltip with the same numbers.
- If a query fails, the last reading stays on screen, dimmed, with a small badge showing how old it is.
  The tooltip says why.
- Show Claude, Codex or both; side by side or stacked.

**Notes**
- As many notes as you want, from a single tray icon. Each one keeps its own size, font size, opacity and
  "always on top".
- `**text**` is shown in bold and the marks are hidden. Undo/redo, Tab, Ctrl+wheel to change the font size.
- Every keystroke is saved to disk right away, with atomic writes (a crash never leaves a half-written note).

**Both**
- Drag from anywhere. Pieces snap within 16 px to screen edges and to each other. Drop a piece onto a
  stack and the others slide to make room. Ctrl+click selects several pieces to move them as a group.
- Resize with the corner grip (zoom) and, for notes, also with the edges.
- Adjustable background opacity, "always on top", "Start with Windows" (per module).
- Each module can be quit on its own from its tray icon; opening the app again brings both back.

## Requirements

- **Windows 10 or 11.** It's built and tested on Windows only. Some parts may work elsewhere, but
  autostart, the tray and the Codex binary lookup assume Windows.
- [Node.js](https://nodejs.org/) 18 or newer, to install and run it.
- For Claude: the [Claude Code](https://github.com/anthropics/claude-code) **CLI** signed in with your Claude
  account (`claude auth login`), so that `~/.claude/.credentials.json` exists. The Claude desktop app (chat or
  Claude Code inside it) doesn't update that file, so on its own it isn't enough: the widget will show
  "Token expired" until you run `claude` in a terminal again.
- For Codex: the Codex CLI or the Codex desktop app, signed in.

You can use it with only one of them. For just the notes, quit the usage module from its tray icon and untick its "Start with Windows".

## Install and run

```bash
git clone https://github.com/franzeq/notes-ai-usage-widget.git
cd notes-ai-usage-widget
npm install
npm start
```

If `npm install` doesn't download the Electron binary, run `node node_modules/electron/install.js`.

"Start with Windows" (on by default) registers the app to start at login, pointing at this folder. If you
move the folder, toggle the option off and on again.

## Using it

- **Usage tray icon** (orange ring): left-click shows or hides the widget. Right-click: providers,
  refresh, show widget, start with Windows, open notes, quit.
- **Right-click on the widget**: providers, toggle layout, background opacity, reset size, always on top,
  refresh, hide.
- **Notes tray icon** (sheet): left-click shows or hides all notes. Right-click: new note, show notes,
  start with Windows, open AI usage, quit.
- **Right-click on a note's header**: new note, background opacity, reset size, always on top, close note
  (deletes it, after asking if it has text).

## Configuration

Settings are saved in `%APPDATA%\notes-ai-usage-widget\config.json`. Most of them are changed from the menus.
These two are only available by editing the file (then restart the app):

| Key | Default | Meaning |
|---|---|---|
| `ringSize` | `64` | Ring diameter in px. `84` makes the rings about as wide as the text below. |
| `notes` | `true` | `false` disables the notes module entirely. |

Notes live in `%APPDATA%\notes-ai-usage-widget\notes\`: `state.json` (positions and settings) and one
`<id>.json` per note. They're outside the project folder, so updating the code never touches them.

## How the data is obtained

**Claude.** The app reads the OAuth access token that Claude Code stores in `~/.claude/.credentials.json`
(or under `CLAUDE_CONFIG_DIR`) and calls `GET https://api.anthropic.com/api/oauth/usage`, the same
endpoint Claude Code uses for `/usage`. The response is cached for 3 minutes. After a failure it waits
3 minutes, doubling on each consecutive failure up to 15 minutes, or longer if the server sends
`Retry-After`. Querying more often gets you rate limited.

- The token is only sent to `api.anthropic.com`. It's never logged, displayed or written anywhere, and
  the credentials file is never modified.
- The token expires after a few hours, and only Claude Code renews it. If you haven't used Claude Code in
  a while the widget shows "Token expired". Open `claude` in a terminal once and the widget picks up the
  new token on its own. With an expired token no queries are sent, because the API can answer with a long
  rate-limit block instead of a 401.
- The endpoint is **undocumented** and may change or disappear without notice.

**Codex.** The app starts `codex app-server` (the JSON-RPC interface the IDE extensions use) and asks for
`account/rateLimits/read`. It takes about a second, costs nothing and is cached for 50 seconds. The `codex`
binary is taken from `PATH`, or else from the desktop app's install folders
(`%LOCALAPPDATA%\OpenAI\Codex\bin\…` and `~\.codex\packages\…`). If that fails, it falls back to the
latest `rate_limits` line in `~/.codex/sessions/**/*.jsonl`. That reading is shown with its age, because it
only updates when you use Codex.

The widget refreshes every minute. Nothing else leaves your computer: no telemetry, no analytics.

## Project layout

| File | What it does |
|---|---|
| `main.js` | Usage window, tray, menus, config, autostart and module lifecycle |
| `usage.js` | Claude and Codex usage queries |
| `index.html` | Usage widget UI (rings, colors, countdowns) |
| `snap.js` | Snapping geometry shared by all pieces |
| `opacity-panel.js`, `opacity.html` | Background opacity slider |
| `notes/notes.js` | Note windows, drag/stack/push engine, selection, tray |
| `notes/note-editor.js` | Plain-text editor with `**bold**` rendering, undo/redo |
| `notes/storage.js` | Atomic, checksummed note files |
| `icons.js` | Provider logos |

## Known limitations

- Exclusive fullscreen games cover the widget (borderless windowed mode is fine).
- Usage limits are per account. If you also use Claude or Codex on another computer, the numbers include it.

## Disclaimer

This is an unofficial personal project. It's not affiliated with, endorsed by or supported by Anthropic or
OpenAI. Claude and Codex are trademarks of their respective owners. Logos come from
[Simple Icons](https://simpleicons.org/) (CC0).

## License

[MIT](LICENSE)
