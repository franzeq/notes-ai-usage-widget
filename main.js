const { app, BrowserWindow, Tray, Menu, nativeImage, nativeTheme, ipcMain, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { claudeUsage, codexUsage, codexInstalled } = require('./usage');
const { snappedPosition } = require('./snap');
const { openOpacityPanel } = require('./opacity-panel');
const notes = require('./notes/notes');

if (!app.requestSingleInstanceLock()) app.quit();

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
let config = {};
let win = null;
let tray = null;
let widgetMenu = null; // the tray menu plus window options, for right-click on the widget
let quitting = false; // a real "Quit": only then may the window close
let moving = null; // custom drag of the widget (with snapping)
let usageActive = false; // usage module running ("Quit" closes only this module; the notes can keep going)
let timers = []; // the usage module's timers, stopped when it quits

function loadConfig() {
  // Strip the BOM some editors add: otherwise JSON.parse fails and the whole config is lost.
  try { config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')); } catch { config = {}; }
  config.showClaude ??= true;
  config.showCodex ??= codexInstalled();
  // Optional, edited by hand in config.json:
  //   vertical:  true -> providers stacked instead of side by side (also from the widget menu)
  //   ringSize:  84   -> ring diameter in px (default 64)
  config.autostart ??= true; // the usage module starts at login
  config.notesAutostart ??= true; // same for the notes (each module has its own "Start with Windows")
  config.showWidget ??= true; // hidden: only the tray icon, but it keeps updating
  config.alwaysOnTop ??= true;
  config.scale ??= 1; // zoom of the whole widget (corner grip)
  config.opacity ??= 0.5; // black background veil (0-1), from "Background opacity…"
  config.grip = /^(top|bottom)-(left|right)$/.test(config.grip) ? config.grip : 'bottom-right'; // recomputed on move
  config.notes ??= true; // floating notes, with their own tray icon
}

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

// A single login item for the program, with --at-login: at login only the modules with their
// "Start with Windows" checked are started (opening it by hand starts both).
const AT_LOGIN = '--at-login';
function applyAutostart() {
  // In development electron.exe is launched with the project folder as argument.
  const args = [...(app.isPackaged ? [] : [path.resolve(app.getAppPath())]), AT_LOGIN];
  const any = config.autostart || (config.notes && config.notesAutostart);
  // Own name: without it, every unpackaged Electron app shares the same login item ("electron.app.Electron").
  app.setLoginItemSettings({ name: 'Notes + AI usage widget', openAtLogin: any, path: process.execPath, args });
}

// Tray icon: an orange ring drawn by hand (BGRA).
function trayIcon() {
  const n = 32;
  const buf = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const d = Math.hypot(x - 15.5, y - 15.5);
      const a = Math.max(0, Math.min(1, 1.5 - Math.abs(d - 11) / 2.5));
      const i = (y * n + x) * 4;
      buf[i] = 0x57; buf[i + 1] = 0x77; buf[i + 2] = 0xd9; buf[i + 3] = Math.round(a * 255);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: n, height: n });
}

// "Toggle layout" icon: a vertical and a horizontal rectangle, in the menu text color.
function layoutIcon() {
  const n = 32;
  const [r, g, b] = nativeTheme.shouldUseDarkColors ? [0xe0, 0xe0, 0xe0] : [0x30, 0x30, 0x30];
  const rects = [[3, 5, 14, 27], [17, 11, 30, 22]]; // [x0, y0, x1, y1] on 32x32
  const border = 2.5;
  const paints = (px, py) => rects.some(([x0, y0, x1, y1]) =>
    px >= x0 && px <= x1 && py >= y0 && py <= y1 &&
    !(px > x0 + border && px < x1 - border && py > y0 + border && py < y1 - border));
  const buf = Buffer.alloc(n * n * 4);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let a = 0; // 4x4 subsamples per pixel for antialiasing
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) a += paints(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4);
      // Premultiplied alpha: the Windows menu requires it (otherwise transparent pixels turn white).
      const k = a / 16, i = (y * n + x) * 4;
      buf[i] = Math.round(b * k); buf[i + 1] = Math.round(g * k); buf[i + 2] = Math.round(r * k); buf[i + 3] = Math.round(k * 255);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: n, height: n, scaleFactor: 2 });
}

function positionVisible(x, y) {
  return screen.getAllDisplays().some(({ workArea: w }) =>
    x >= w.x - 50 && y >= w.y - 10 && x < w.x + w.width - 50 && y < w.y + w.height - 50);
}

// Layout and ring size travel in the URL: changing them = reloading the page.
function loadView() {
  win.loadFile('index.html', {
    query: { vertical: config.vertical ? '1' : '', ringSize: config.ringSize || '', opacity: String(config.opacity) },
  });
}

// "Background opacity…" (widget menu): panel shared with the notes (opacity-panel.js), next to the widget.
function backgroundOpacity() {
  openOpacityPanel({
    anchor: win.getBounds(), fromTray: false,
    value: config.opacity,
    change: (value, save) => {
      config.opacity = value;
      if (win && !win.isDestroyed()) win.webContents.send('opacity', value);
      if (save) saveConfig();
    },
    close: saveConfig, // in case it was closed mid-drag
  });
}

function applyAlwaysOnTop() {
  win.setAlwaysOnTop(config.alwaysOnTop, 'screen-saver');
  if (config.alwaysOnTop) win.moveTop();
}

// The window size still follows the content: with zoom, the page measures itself again (resize event).
function applyScale(scale) {
  config.scale = Math.round(Math.max(0.5, Math.min(3, scale)) * 100) / 100;
  if (win.webContents.getZoomFactor() !== config.scale) win.webContents.setZoomFactor(config.scale);
}

// The grip goes in the corner that points to the center of the screen (towards free space) and the opposite
// corner stays fixed when resizing. Near the center (±5 % per axis) the previous corner is kept on that axis.
function updateGrip() {
  const b = win.getBounds();
  const w = screen.getDisplayMatching(b).workArea;
  const dx = b.x + b.width / 2 - (w.x + w.width / 2), dy = b.y + b.height / 2 - (w.y + w.height / 2);
  let [v, h] = config.grip.split('-');
  if (Math.abs(dy) > w.height * 0.05) v = dy > 0 ? 'top' : 'bottom';
  if (Math.abs(dx) > w.width * 0.05) h = dx > 0 ? 'left' : 'right';
  if (`${v}-${h}` !== config.grip) {
    config.grip = `${v}-${h}`;
    saveConfig();
  }
  win.webContents.send('grip', config.grip);
}

// Fixed corner (opposite to the grip) of some bounds.
function fixedCorner(b) {
  const [v, h] = config.grip.split('-');
  return { x: h === 'left' ? b.x + b.width : b.x, y: v === 'top' ? b.y + b.height : b.y };
}

// Grip drag: the scale follows the cursor, proportional to its distance to the fixed corner.
let resizing = null;
let firstMeasure = true;
function resize(starts) {
  if (resizing) {
    clearInterval(resizing);
    resizing = null;
    saveConfig();
    buildMenu();
  }
  if (!starts) return;
  const fixed = fixedCorner(win.getBounds());
  const distance = (c) => Math.max(1, Math.abs(c.x - fixed.x) + Math.abs(c.y - fixed.y));
  const d0 = distance(screen.getCursorScreenPoint()), s0 = config.scale;
  resizing = setInterval(() => applyScale(s0 * distance(screen.getCursorScreenPoint()) / d0), 16);
}

// Custom drag instead of the Windows drag region (which doesn't let us step in while moving):
// the window follows the cursor and snapping (snap.js) works live, before releasing: within 16 px of a screen
// edge or a note, it sticks (near a corner, to both sides).
// With the notes module active, the drag is handled by its engine (notes.drag): the widget stacks with the notes,
// reorders with them and the notes can push it. This piece is how that engine sees the widget.
const usagePiece = {
  external: true, cfg: {},
  get window() { return win; },
  onPlaced() {
    if (!win || win.isDestroyed()) return;
    [config.x, config.y] = win.getPosition();
    saveConfig();
    updateGrip();
  },
};

function move(starts, ctrl = false) {
  if (usagePiece.moving || (starts && !moving && !resizing && notes.active())) {
    notes.drag(usagePiece, starts, ctrl); // also handles selection (Ctrl+click, group)
    return;
  }
  if (moving) {
    clearInterval(moving);
    moving = null;
    [config.x, config.y] = win.getPosition();
    saveConfig();
    updateGrip();
  }
  if (!starts || resizing) return;
  const others = config.notes ? notes.rectangles() : []; // notes don't move during the drag
  const initial = win.getBounds(), cursor = screen.getCursorScreenPoint();
  moving = setInterval(() => {
    const current = screen.getCursorScreenPoint();
    const b = { ...initial, x: initial.x + current.x - cursor.x, y: initial.y + current.y - cursor.y };
    // Hard rule: it never leaves the work area of the screen under the cursor.
    const area = screen.getDisplayNearestPoint(current).workArea;
    let { x, y } = snappedPosition(b, area, others);
    x = Math.max(area.x, Math.min(x, area.x + area.width - b.width));
    y = Math.max(area.y, Math.min(y, area.y + area.height - b.height));
    const now = win.getBounds();
    if (x !== now.x || y !== now.y) win.setPosition(x, y);
  }, 16);
}

// After a size change (e.g. vertical -> horizontal), keep it on screen.
function keepOnScreen() {
  const b = win.getBounds();
  const w = screen.getDisplayMatching(b).workArea;
  const x = Math.max(w.x, Math.min(b.x, w.x + w.width - b.width));
  const y = Math.max(w.y, Math.min(b.y, w.y + w.height - b.height));
  if (x !== b.x || y !== b.y) {
    win.setPosition(x, y);
    [config.x, config.y] = [x, y];
    saveConfig();
  }
}

function createWindow() {
  const options = {
    width: 200, height: 120,
    frame: false, transparent: true, resizable: false, skipTaskbar: true,
    hasShadow: false, show: false, focusable: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  };
  if (Number.isFinite(config.x) && positionVisible(config.x, config.y)) {
    options.x = config.x;
    options.y = config.y;
  } else {
    const w = screen.getPrimaryDisplay().workArea;
    options.x = w.x + w.width - 220;
    options.y = w.y + 20;
  }
  win = new BrowserWindow(options);
  // If some area ever became a native drag region, its right-click would open the Windows system menu
  // (Move, Size, Close…). Show our own menu instead. Today the drag is custom and right-click arrives via IPC.
  win.on('system-context-menu', (e) => {
    e.preventDefault();
    if (widgetMenu) widgetMenu.popup({ window: win });
  });
  // Alt+F4 (or any close other than "Quit") is ignored: it would destroy the window with the app still running,
  // leaving only the tray icon, with "Show widget" checked and nothing to show.
  win.on('close', (e) => { if (!quitting) e.preventDefault(); });
  // On shutdown or sign-out Windows doesn't emit before-quit: then closing must be allowed.
  win.on('query-session-end', () => { quitting = true; });
  applyAlwaysOnTop();
  win.webContents.on('did-finish-load', () => {
    win.webContents.setZoomFactor(config.scale);
    updateGrip();
  });
  loadView();
  win.once('ready-to-show', () => { if (config.showWidget) win.showInactive(); });
  win.on('moved', () => {
    // The custom drag and stack sliding save and update the grip when they finish.
    if (moving || usagePiece.moving || notes.sliding(usagePiece)) return;
    [config.x, config.y] = win.getPosition();
    saveConfig();
    if (!resizing) updateGrip(); // in the middle of a grip drag it doesn't switch corners
  });
}

async function getData() {
  const [claude, codex] = await Promise.all([
    config.showClaude ? claudeUsage() : null,
    config.showCodex ? codexUsage() : null,
  ]);
  return { claude, codex, now: Date.now() };
}

function remaining(v) {
  if (!v) return null;
  if (v.resetsAt && v.resetsAt <= Date.now()) return 100;
  return Math.max(0, Math.min(100, 100 - v.used));
}

function duration(m) {
  const h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d > 0) return `${d}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m % 60}m`;
  return `${m}m`;
}

// A window that already reset: the next one only starts with the next use, so it's blank (like Claude).
function timeLeft(v) {
  if (!v || !v.resetsAt) return '';
  const ms = v.resetsAt - Date.now();
  return ms <= 0 ? '' : duration(Math.floor(ms / 60000));
}

function ago(ms) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  const h = Math.floor(m / 60);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

// Tray tooltip text (Windows truncates it at ~127 characters).
function tooltipText(data) {
  const row = (label, v) => {
    const p = remaining(v);
    return p == null ? `${label} –` : `${label} ${Math.round(p)}% · ${timeLeft(v)}`;
  };
  return [['Claude', data.claude], ['Codex', data.codex]]
    .filter(([, d]) => d)
    .map(([name, d]) => d.error
      ? `${name}: ${d.error.split('\n')[0]}`
      : `${name}${d.stale && d.updated ? ` · ${ago(d.updated)} (not updated${d.reason ? `: ${d.reason}` : ''})` : ''}\n  ${row('5h', d.session)}\n  ${row('Wk', d.weekly)}`)
    .join('\n')
    .slice(0, 127);
}

async function sendData() {
  if (!usageActive) return;
  const data = await getData();
  if (tray) tray.setToolTip(tooltipText(data));
  if (win && !win.isDestroyed()) win.webContents.send('data', data);
}

// Show/hide persists across restarts (tray icon click or "Show widget").
function showWindow(visible) {
  if (!usageActive) return;
  config.showWidget = visible;
  saveConfig();
  buildMenu();
  if (!visible) win.hide();
  else { win.showInactive(); sendData(); }
}

function toggleWindow() {
  showWindow(!win.isVisible());
}

// Tray: what affects the queries and the module. Right-click on the widget: also the window options.
function buildMenu() {
  if (!tray) return;
  const toggle = (key) => () => {
    config[key] = !config[key];
    // At least one provider must stay visible.
    if (!config.showClaude && !config.showCodex) config[key] = true;
    saveConfig();
    buildMenu();
    sendData();
  };
  const providers = [
    { label: 'Claude', type: 'checkbox', checked: config.showClaude, click: toggle('showClaude') },
    { label: 'Codex', type: 'checkbox', checked: config.showCodex, click: toggle('showCodex') },
  ];
  tray.setContextMenu(Menu.buildFromTemplate([
    ...providers,
    { type: 'separator' },
    { label: 'Refresh now', click: sendData },
    { label: 'Show widget', type: 'checkbox', checked: config.showWidget, click: () => showWindow(!config.showWidget) },
    { type: 'separator' },
    {
      label: 'Start with Windows', type: 'checkbox', checked: config.autostart,
      click: () => { config.autostart = !config.autostart; saveConfig(); applyAutostart(); buildMenu(); },
    },
    { label: 'Open notes', visible: config.notes && !notes.active(), click: startNotes },
    { type: 'separator' },
    { label: 'Quit', click: quitUsage }, // only the usage module; the notes keep running
  ]));
  widgetMenu = Menu.buildFromTemplate([
    ...providers,
    { type: 'separator' },
    {
      // With a single meter there's nothing to stack.
      label: 'Toggle layout', icon: layoutIcon(), visible: config.showClaude && config.showCodex,
      click: () => { config.vertical = !config.vertical; saveConfig(); loadView(); },
    },
    { label: 'Background opacity…', click: backgroundOpacity },
    { label: 'Reset size', enabled: config.scale !== 1, click: () => { applyScale(1); saveConfig(); buildMenu(); } },
    {
      label: 'Always on top', type: 'checkbox', checked: config.alwaysOnTop,
      click: () => { config.alwaysOnTop = !config.alwaysOnTop; saveConfig(); applyAlwaysOnTop(); buildMenu(); },
    },
    { type: 'separator' },
    { label: 'Refresh now', click: sendData },
    { label: 'Hide widget', click: () => showWindow(false) },
  ]);
}

// ------------------------------------------------------------------ modules ----

// Usage: window, tray icon and timers. "Quit" closes only this module (it stops querying).
function startUsage() {
  if (usageActive) return;
  usageActive = true;
  quitting = false;
  firstMeasure = true;
  createWindow();
  tray = new Tray(trayIcon());
  tray.setToolTip('Loading usage…');
  tray.on('click', toggleWindow);
  buildMenu();
  notes.refreshMenu(); // its "Open AI usage" is no longer needed
  sendData();
  timers = [
    setInterval(sendData, 60 * 1000),
    // If Explorer restarts, it rebuilds the taskbar and puts the widget's button back.
    setInterval(() => win.setSkipTaskbar(true), 60 * 1000),
  ];
}

function quitUsage() {
  if (!usageActive) return;
  usageActive = false;
  for (const t of [...timers, moving, resizing]) clearInterval(t);
  timers = [];
  moving = resizing = null;
  saveConfig();
  win.destroy(); // destroy() skips 'close' (which ignores Alt+F4)
  win = null;
  tray.destroy();
  tray = null;
  widgetMenu = null;
  if (!notes.active()) app.quit();
  else notes.refreshMenu(); // so it offers "Open AI usage"
}

function startNotes() {
  if (!config.notes) return;
  notes.start({
    // Notes also snap to the usage widget when it's visible.
    others: () => (win && !win.isDestroyed() && win.isVisible() ? [win.getBounds()] : []),
    usage: usagePiece,
    extras: () => [
      {
        label: 'Start with Windows', type: 'checkbox', checked: config.notesAutostart,
        click: () => { config.notesAutostart = !config.notesAutostart; saveConfig(); applyAutostart(); notes.refreshMenu(); },
      },
      { label: 'Open AI usage', visible: !usageActive, click: startUsage },
    ],
    onQuit: () => { if (!usageActive) app.quit(); else buildMenu(); },
  });
  buildMenu(); // its "Open notes" is no longer needed
}

app.whenReady().then(() => {
  loadConfig();
  saveConfig();
  applyAutostart();

  ipcMain.handle('get', getData);
  ipcMain.on('resize', (_e, starts) => resize(starts));
  ipcMain.on('move', (_e, starts, ctrl) => move(starts === true, ctrl === true));
  // Right-click on the widget.
  ipcMain.on('menu', () => { if (widgetMenu && win) widgetMenu.popup({ window: win }); });
  ipcMain.on('size', (_e, { width, height }) => {
    if (!win || win.isDestroyed()) return;
    // The page measures in CSS px; with zoom, the window is proportionally larger.
    const z = win.webContents.getZoomFactor();
    [width, height] = [Math.ceil(width * z), Math.ceil(height * z)];
    const b = win.getBounds(); // frameless: window = content
    if (b.width !== width || b.height !== height) {
      // Grows/shrinks from the corner opposite to the grip. Not the first measure: the window is created with a
      // provisional size at the saved x, y (its top-left corner).
      const fixed = firstMeasure ? b : fixedCorner(b), [v, h] = config.grip.split('-');
      const x = h === 'left' && !firstMeasure ? fixed.x - width : fixed.x;
      const y = v === 'top' && !firstMeasure ? fixed.y - height : fixed.y;
      win.setBounds({ x, y, width, height });
      if (x !== b.x || y !== b.y) {
        [config.x, config.y] = [x, y];
        saveConfig();
      }
      keepOnScreen();
    }
    firstMeasure = false;
    // The window has whole px (rounded up): the background is stretched to its exact size, so no transparent
    // strip under 1 px is left (it looked like a gap with another widget stuck below).
    win.webContents.send('fill', { width: width / z, height: height / z });
  });

  nativeTheme.on('updated', buildMenu); // the layout icon follows the light/dark theme

  // At login, only the modules with "Start with Windows"; opened by hand, both.
  const atLogin = process.argv.includes(AT_LOGIN);
  if (!atLogin || config.autostart) startUsage();
  if (!atLogin || config.notesAutostart) startNotes();
  if (!usageActive && !notes.active()) app.quit();
});

// Opening it again by hand starts the closed modules and shows the usage widget.
app.on('second-instance', () => {
  startUsage();
  startNotes();
  showWindow(true);
});
app.on('window-all-closed', (e) => e.preventDefault());
app.on('before-quit', () => { quitting = true; clearInterval(moving); clearInterval(resizing); });
