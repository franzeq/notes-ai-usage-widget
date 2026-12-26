// Panel with the "Background opacity…" slider (a native menu can't hold sliders), shared by the usage widget and
// every note. It opens next to the window when requested from its menu (below; if it doesn't fit, above or to the
// side) or next to the tray icon when requested from the tray. It closes on blur or with Esc/Enter.
const { BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');

let panel = null;
let onChange = null;
let onClose = null;

// save = false while dragging the slider, true on release.
ipcMain.on('opacity', (e, { value, save }) => {
  if (!panel || e.sender !== panel.webContents || !onChange) return;
  onChange(Math.max(0, Math.min(1, Number(value) || 0)), save === true);
});

// anchor: bounds of the window or tray icon; fromTray: true if opened from the tray menu.
function openOpacityPanel({ anchor, fromTray, value, change, close }) {
  if (panel) panel.close(); // another panel open (from another window): replaced
  onChange = change;
  onClose = close;
  const width = 240, height = 64, margin = 8;
  const w = screen.getDisplayMatching(anchor).workArea;
  let x = anchor.x + (anchor.width - width) / 2;
  let y = anchor.y + anchor.height + margin;
  if (fromTray) {
    y = anchor.y > w.y + w.height / 2 ? w.y + w.height - height - margin : w.y + margin; // taskbar at the bottom -> above
  } else if (y + height > w.y + w.height) {
    // Doesn't fit below the window: above; and if not, to one side.
    y = anchor.y - height - margin;
    if (y < w.y) {
      y = anchor.y + margin;
      if (anchor.x + anchor.width + margin + width <= w.x + w.width) x = anchor.x + anchor.width + margin;
      else if (anchor.x - width - margin >= w.x) x = anchor.x - width - margin;
    }
  }
  x = Math.round(Math.max(w.x, Math.min(x, w.x + w.width - width)));
  y = Math.round(Math.max(w.y, Math.min(y, w.y + w.height - height)));
  const self = new BrowserWindow({
    x, y, width, height,
    frame: false, transparent: true, resizable: false, skipTaskbar: true, alwaysOnTop: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  panel = self;
  self.setAlwaysOnTop(true, 'screen-saver');
  self.loadFile(path.join(__dirname, 'opacity.html'), { query: { opacity: String(value) } });
  self.once('ready-to-show', () => { self.show(); self.focus(); });
  self.on('blur', () => { if (!self.isDestroyed()) self.close(); });
  const done = onClose;
  self.on('closed', () => {
    if (panel === self) { panel = null; onChange = null; onClose = null; }
    if (done) done(); // save, in case it was closed mid-drag
  });
}

module.exports = { openOpacityPanel };
