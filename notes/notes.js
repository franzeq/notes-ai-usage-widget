'use strict';
// Floating notes: one or more windows, all managed from a single tray icon (separate from the usage one).
//
// Data lives in %APPDATA%\notes-ai-usage-widget\notes\ (outside the project, so updating the code never touches it):
//   state.json   -> { show, notes: [{ id, x, y, width, height, scale, fontSize, opacity, grip, alwaysOnTop }] }
//   <id>.json    -> text of each note, with revision and hash (see storage.js)
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { NoteFile, writeAtomic } = require('./storage');
const { snappedPosition } = require('../snap');
const { openOpacityPanel } = require('../opacity-panel');

const MIN_WIDTH = 114; // vertical usage widget: 92 content + 20 padding + 2 border
const DEFAULT_WIDTH = 227; // horizontal usage widget, at scale 1
const MIN_HEIGHT = 64; // one line at font 13: 1+8 border and padding + 18 header + 8 gap + 19.5 line + 8+1 = 63.5
const DEFAULT_HEIGHT = 132; // visible height of the horizontal usage widget (132.25 CSS px)
const FONT_SIZE = 13;
const clamp = (value, min, max, fallback) => Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;

let directory = null;
let statePath = null;
let showNotes = true;
const notes = []; // { cfg, file, loaded, window, resizing, reshaping, moving, manualMove, edit, deleting }
let tray = null;
let otherWindows = () => []; // bounds of the usage widget, for snapping
// The usage widget as a piece of the drag and reorder engine (given by main.js): { external, window, cfg, onPlaced }.
// With it, stacks can include and move it, and its own drag goes through here (see move).
let usagePiece = null;
const movables = (exclude) => [...notes, ...(usagePiece ? [usagePiece] : [])]
  .filter((m) => m !== exclude && alive(m) && m.window.isVisible());
// Fixed windows for the engine: the usage widget only if it isn't taking part as a piece.
const externals = () => (usagePiece ? [] : otherWindows());
let menuExtras = () => []; // tray menu entries added by main.js (autostart, "Open AI usage")
let onQuit = () => {}; // tells main.js the module quit (if nothing else is open, the program exits)
let active = false; // module running ("Quit" closes only this module; the usage widget can keep going)
let prepared = false; // IPC and global events, only once even if the module is reopened
let quitting = false;
let pendingSave = null;

const newId = () => `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

function normalize(c = {}) {
  return {
    id: typeof c.id === 'string' && /^[a-z0-9-]+$/.test(c.id) ? c.id : newId(),
    width: clamp(c.width, MIN_WIDTH, 2400, DEFAULT_WIDTH),
    height: clamp(c.height, MIN_HEIGHT, 1600, DEFAULT_HEIGHT),
    scale: clamp(c.scale, .5, 3, 1),
    fontSize: clamp(c.fontSize, 8, 48, FONT_SIZE),
    opacity: clamp(c.opacity, 0, 1, .5),
    alwaysOnTop: c.alwaysOnTop !== false,
    grip: /^(top|bottom)-(left|right)$/.test(c.grip) ? c.grip : 'bottom-right',
    x: Number.isFinite(c.x) ? Math.round(c.x) : undefined,
    y: Number.isFinite(c.y) ? Math.round(c.y) : undefined,
  };
}

// ------------------------------------------------------------------- state ----

function saveState() {
  clearTimeout(pendingSave);
  if (!statePath || !active) return; // with the module closed the list is empty: don't overwrite state.json
  const state = { show: showNotes, notes: notes.map((n) => n.cfg) };
  try { writeAtomic(statePath, JSON.stringify(state, null, 2)); }
  catch (error) { console.error('Could not save the notes state:', error.message); }
}

function scheduleSave() {
  clearTimeout(pendingSave);
  pendingSave = setTimeout(saveState, 150);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function loadState() {
  directory = path.join(app.getPath('userData'), 'notes');
  statePath = path.join(directory, 'state.json');
  fs.mkdirSync(directory, { recursive: true });
  const state = readJson(statePath) || readJson(`${statePath}.tmp`) || { show: true, notes: [] };
  showNotes = state.show !== false;
  const list = (Array.isArray(state.notes) ? state.notes : []).map(normalize);
  // Notes with a file but missing from the list (e.g. damaged state.json) aren't lost: they come back with defaults.
  const ids = new Set(list.map((c) => c.id));
  for (const file of fs.readdirSync(directory)) {
    const id = /^([a-z0-9-]+)\.json$/.exec(file)?.[1];
    if (id && id !== 'state' && !ids.has(id)) { list.push(normalize({ id })); ids.add(id); }
  }
  if (!list.length) list.push(normalize());
  notes.length = 0;
  for (const cfg of list) notes.push(prepareNote(cfg));
}

function prepareNote(cfg) {
  const n = { cfg, file: new NoteFile(directory, `${cfg.id}.json`), edit: { undo: false, redo: false } };
  try { n.loaded = { ok: true, ...n.file.load() }; }
  catch (error) { n.loaded = { ok: false, error: error.message }; }
  return n;
}

// ----------------------------------------------------------------- windows ----

const alive = (n) => n.window && !n.window.isDestroyed();

function view(n) {
  return { opacity: n.cfg.opacity, grip: n.cfg.grip, fontSize: n.cfg.fontSize };
}

function applyAlwaysOnTop(n) {
  n.window.setAlwaysOnTop(n.cfg.alwaysOnTop, 'screen-saver');
  if (n.cfg.alwaysOnTop) n.window.moveTop();
}

function applyScale(n, value) {
  const c = n.cfg, w = screen.getDisplayMatching(n.window.getBounds()).workArea;
  let max = Math.max(.5, Math.min(3, w.width / c.width, w.height / c.height));
  // With a stack below (or above, depending on where it grows), no more than the stack leaves on screen.
  const p = n.push;
  if (p) max = Math.min(max, Math.max(p.scale, (c.grip.startsWith('top') ? p.maxUp : p.maxDown) / c.height));
  c.scale = Math.min(max, Math.round(clamp(value, .5, 3, 1) * 100) / 100);
  if (n.window.webContents.getZoomFactor() !== c.scale) n.window.webContents.setZoomFactor(c.scale);
  fitWindow(n);
}

function fitWindow(n) {
  const c = n.cfg, b = n.window.getBounds(), fixed = fixedCorner(n, b), [v, h] = c.grip.split('-');
  const width = Math.round(c.width * c.scale), height = Math.round(c.height * c.scale);
  n.window.setBounds({
    x: h === 'left' ? fixed.x - width : fixed.x,
    y: v === 'top' ? fixed.y - height : fixed.y,
    width, height,
  });
  keepOnScreen(n);
  push(n);
}

// -------------------------------------------------------------------- push ----
// When a note changes size (edges, zoom, "Reset size"), the pieces in its column (other notes and the usage widget)
// move out of the way live: the ones stuck to it (or to each other, ±2 px or overlapping) follow it when it grows
// and shrinks; the ones that were apart only move if it reaches them, and go back if it no longer does.
// The note doesn't grow beyond what the column leaves on screen.
const pushed = new Set(); // pieces moved by an ongoing push (their 'moved' events must not reposition them)

function preparePush(n, unlimited = false) {
  endPush(n);
  const b = n.window.getBounds(), w = screen.getDisplayMatching(b).workArea;
  const overlapX = (r, o) => Math.min(r.x + r.width, o.x + o.width) - Math.max(r.x, o.x);
  const center = (r) => r.y + r.height / 2;
  const column = movables(n).map((m) => ({ m, r: m.window.getBounds() }))
    .filter((o) => overlapX(b, o.r) >= Math.min(b.width, o.r.width) / 2);
  const below = column.filter((o) => center(o.r) > center(b)).sort((p, q) => p.r.y - q.r.y);
  const above = column.filter((o) => center(o.r) <= center(b)).sort((p, q) => q.r.y - p.r.y);
  below.forEach((p, i) => { const prev = i ? below[i - 1].r : b; p.stuck = p.r.y - (prev.y + prev.height) <= 2; });
  above.forEach((p, i) => { const prev = i ? above[i - 1].r : b; p.stuck = prev.y - (p.r.y + p.r.height) <= 2; });
  const sum = (list) => list.reduce((s, p) => s + p.r.height, 0);
  n.push = {
    below, above, w, scale: n.cfg.scale,
    maxDown: unlimited ? Infinity : w.y + w.height - b.y - sum(below), // max height growing downwards
    maxUp: unlimited ? Infinity : b.y + b.height - w.y - sum(above), // max height growing upwards
  };
}

function push(n) {
  const p = n.push;
  if (!p || !alive(n)) return;
  const b = n.window.getBounds();
  const place = (q, y) => {
    if (!alive(q.m) || q.m.moving) return;
    y = Math.round(Math.max(p.w.y, Math.min(y, p.w.y + p.w.height - q.r.height))); // better overlap than go off-screen
    const a = q.m.window.getBounds();
    if (a.x === q.r.x && a.y === y) return;
    pushed.add(q.m);
    q.m.window.setPosition(q.r.x, y);
    [q.m.cfg.x, q.m.cfg.y] = [q.r.x, y];
  };
  let edge = b.y + b.height;
  for (const q of p.below) {
    const y = q.stuck ? edge : Math.max(q.r.y, edge);
    place(q, y);
    edge = y + q.r.height;
  }
  edge = b.y;
  for (const q of p.above) {
    const y = q.stuck ? edge - q.r.height : Math.min(q.r.y, edge - q.r.height);
    place(q, y);
    edge = y;
  }
}

function endPush(n) {
  if (!n.push) return;
  n.push = null;
  releasePushed();
}

// End of a push or of a group drag: every moved piece saves its place and updates its grip.
function releasePushed() {
  for (const m of pushed) {
    if (!alive(m)) continue;
    if (m.external) m.onPlaced(); else updateGrip(m);
  }
  pushed.clear();
  scheduleSave();
}

// --------------------------------------------------------------- selection ----
// Click: selects only that piece. Ctrl+click: adds or removes it. Pieces = notes and the usage widget.
// With a single one selected its resize handles show; with several, they only move (as a group).
// When focus leaves all pieces (click on the desktop or another app), the selection is cleared.
const selection = new Set();

function paintSelection() {
  for (const m of [...selection]) if (!alive(m) || (!m.external && !notes.includes(m))) selection.delete(m);
  const state = (m) => (selection.has(m) ? (selection.size > 1 ? 'group' : 'single') : '');
  for (const m of [...notes, ...(usagePiece ? [usagePiece] : [])]) if (alive(m)) m.window.webContents.send('selection', state(m));
}

function select(m, ctrl) {
  if (ctrl) { if (selection.has(m)) selection.delete(m); else selection.add(m); }
  else if (!selection.has(m) || selection.size === 1) { selection.clear(); selection.add(m); }
  paintSelection();
}

function fromWindow(v) {
  return v && [...notes, ...(usagePiece ? [usagePiece] : [])].find((m) => alive(m) && m.window === v);
}

// Group drag: all selected pieces move together, keeping their distances. Snapping and the stay-on-screen rule
// apply to the rectangle that wraps them. No stack reordering.
function moveGroup(n, group, ctrl) {
  const initial = new Map(group.map((m) => [m, m.window.getBounds()]));
  const box0 = [...initial.values()].reduce((c, r) => ({
    x: Math.min(c.x, r.x), y: Math.min(c.y, r.y),
    x2: Math.max(c.x2, r.x + r.width), y2: Math.max(c.y2, r.y + r.height),
  }), { x: Infinity, y: Infinity, x2: -Infinity, y2: -Infinity });
  const box = { x: box0.x, y: box0.y, width: box0.x2 - box0.x, height: box0.y2 - box0.y };
  const fixed = [...externals(), ...movables().filter((m) => !initial.has(m)).map((m) => m.window.getBounds())];
  const cursor = screen.getCursorScreenPoint();
  n.group = { initial, moved: false, ctrl };
  n.moving = setInterval(() => {
    const p = screen.getCursorScreenPoint();
    const b = { ...box, x: box.x + p.x - cursor.x, y: box.y + p.y - cursor.y };
    const area = screen.getDisplayNearestPoint(p).workArea;
    let { x, y } = snappedPosition(b, area, fixed);
    x = Math.max(area.x, Math.min(x, area.x + area.width - b.width));
    y = Math.max(area.y, Math.min(y, area.y + area.height - b.height));
    const dx = x - box.x, dy = y - box.y;
    if (dx || dy) n.group.moved = true;
    for (const [m, r] of initial) {
      if (!alive(m)) continue;
      const a = m.window.getBounds();
      if (a.x === r.x + dx && a.y === r.y + dy) continue;
      pushed.add(m);
      m.window.setPosition(r.x + dx, r.y + dy);
      [m.cfg.x, m.cfg.y] = [r.x + dx, r.y + dy];
    }
  }, 16);
}

// The zoom grip goes in the corner pointing to the center of the screen; near the center (±5 %) it keeps the previous one.
function updateGrip(n) {
  const c = n.cfg, b = n.window.getBounds(), w = screen.getDisplayMatching(b).workArea;
  const dx = b.x + b.width / 2 - (w.x + w.width / 2), dy = b.y + b.height / 2 - (w.y + w.height / 2);
  let [v, h] = c.grip.split('-');
  if (Math.abs(dy) > w.height * .05) v = dy > 0 ? 'top' : 'bottom';
  if (Math.abs(dx) > w.width * .05) h = dx > 0 ? 'left' : 'right';
  c.grip = `${v}-${h}`;
  n.window.webContents.send('grip', c.grip);
}

function fixedCorner(n, b) {
  const [v, h] = n.cfg.grip.split('-');
  return { x: h === 'left' ? b.x + b.width : b.x, y: v === 'top' ? b.y + b.height : b.y };
}

// Zoom grip: scales the whole note (text included), proportional to the cursor's distance to the fixed corner.
function resize(n, starts) {
  if (n.resizing) {
    clearInterval(n.resizing);
    n.resizing = null;
    endPush(n);
    saveState();
  }
  if (!starts) return;
  reshape(n, null, false);
  preparePush(n);
  const fixed = fixedCorner(n, n.window.getBounds());
  const distance = (p) => Math.max(1, Math.abs(p.x - fixed.x) + Math.abs(p.y - fixed.y));
  const d0 = distance(screen.getCursorScreenPoint()), s0 = n.cfg.scale;
  n.resizing = setInterval(() => applyScale(n, s0 * distance(screen.getCursorScreenPoint()) / d0), 16);
}

// The edges change the writing area without touching the zoom. Transparent windows
// don't support native resizing reliably in Electron.
const SIDES = ['left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right'];
function reshape(n, side, starts) {
  if (n.reshaping) {
    clearInterval(n.reshaping);
    n.reshaping = null;
    endPush(n);
    updateGrip(n);
    saveState();
  }
  if (!starts || !SIDES.includes(side)) return;
  const c = n.cfg;
  if (side === c.grip) return; // the corner with lines always belongs to the zoom
  resize(n, false);
  preparePush(n);
  const p = n.push;
  const b = n.window.getBounds(), cursor = screen.getCursorScreenPoint();
  const w = screen.getDisplayMatching(b).workArea, z = c.scale;
  // Edge snapping: the edge being stretched snaps (within 10 px) to the edges of the pieces stuck to the note.
  // Width: left/right edges of the ones above or below it (within 16 px and overlapping horizontally).
  // Height: top/bottom edges of the ones beside it (outside its column, which gets pushed).
  const SNAP = 10, NEAR = 16;
  const inColumn = new Set([...p.below, ...p.above].map((q) => q.m));
  const neighbors = [...externals(), ...movables(n).map((m) => m.window.getBounds())];
  const beside = [...externals(), ...movables(n).filter((m) => !inColumn.has(m)).map((m) => m.window.getBounds())];
  const edgesX = neighbors
    .filter((o) => o.y <= b.y + b.height + NEAR && o.y + o.height >= b.y - NEAR && o.x < b.x + b.width && o.x + o.width > b.x)
    .flatMap((o) => [o.x, o.x + o.width]);
  const edgesY = beside
    .filter((o) => o.x <= b.x + b.width + NEAR && o.x + o.width >= b.x - NEAR && o.y < b.y + b.height && o.y + o.height > b.y)
    .flatMap((o) => [o.y, o.y + o.height]);
  // Returns the size with the edge snapped (if one is close and the size stays within [min, max]).
  const snapTo = (size, edge, edges, growing, min, max) => {
    let best = size, margin = SNAP + 1;
    for (const target of edges) {
      const next = size + (growing ? target - edge : edge - target);
      if (Math.abs(target - edge) < margin && next >= min && next <= max) { best = next; margin = Math.abs(target - edge); }
    }
    return best;
  };
  n.reshaping = setInterval(() => {
    const current = screen.getCursorScreenPoint();
    let { x, y, width, height } = b;
    if (side.includes('left') || side.includes('right')) {
      const left = side.includes('left');
      const max = Math.max(Math.ceil(MIN_WIDTH * z), left ? b.x + b.width - w.x : w.x + w.width - b.x);
      const [min, cap] = [Math.ceil(MIN_WIDTH * z), Math.min(2400 * z, max)];
      width = Math.round(clamp(b.width + (left ? -1 : 1) * (current.x - cursor.x), min, cap, b.width));
      width = snapTo(width, left ? b.x + b.width - width : b.x + width, edgesX, !left, min, cap);
      if (left) x = b.x + b.width - width;
      c.width = width / z;
    }
    if (side.includes('top') || side.includes('bottom')) {
      const top = side.includes('top');
      // Up to the screen edge minus what the pushed column takes (never less than its current size).
      const room = top ? b.y + b.height - w.y : w.y + w.height - b.y;
      const max = Math.max(Math.ceil(MIN_HEIGHT * z), Math.min(b.height, room), top ? p.maxUp : p.maxDown);
      const [min, cap] = [Math.ceil(MIN_HEIGHT * z), Math.min(1600 * z, max)];
      height = Math.round(clamp(b.height + (top ? -1 : 1) * (current.y - cursor.y), min, cap, b.height));
      height = snapTo(height, top ? b.y + b.height - height : b.y + height, edgesY, !top, min, cap);
      if (top) y = b.y + b.height - height;
      c.height = height / z;
    }
    const now = n.window.getBounds();
    if (now.x !== x || now.y !== y || now.width !== width || now.height !== height) {
      n.window.setBounds({ x, y, width, height });
      [c.x, c.y] = [x, y];
      push(n);
      scheduleSave();
    }
  }, 16);
}

function keepOnScreen(n) {
  if (!alive(n)) return;
  const b = n.window.getBounds(), w = screen.getDisplayMatching(b).workArea;
  const x = Math.round(Math.max(w.x, Math.min(b.x, w.x + w.width - b.width)));
  const y = Math.round(Math.max(w.y, Math.min(b.y, w.y + w.height - b.height)));
  if (x !== b.x || y !== b.y) n.window.setPosition(x, y);
  [n.cfg.x, n.cfg.y] = [x, y];
}

// Bounds of the visible notes (for snapping the usage widget and the other notes).
function rectangles(exclude) {
  return notes.filter((m) => m !== exclude && alive(m) && m.window.isVisible()).map((m) => m.window.getBounds());
}

function snapped(n, b) {
  return snappedPosition(b, screen.getDisplayMatching(b).workArea, [...otherWindows(), ...rectangles(n)]);
}

function snapToEdges(n) {
  const b = n.window.getBounds();
  const { x, y } = snapped(n, b);
  if (x !== b.x || y !== b.y) n.window.setPosition(x, y);
}

// Custom drag with snapping (screen edges, usage widget and other notes), live before releasing.
// If the piece passes over a stack, the others slide live to make room for it (see reorderPlan); on release it
// drops into that gap. If it leaves the stack without releasing, they go back. Works for notes and for the usage
// widget (n = usagePiece, with "external": main.js saves its position and grip in onPlaced).
function move(n, starts, ctrl = false) {
  if (n.moving && n.group) {
    clearInterval(n.moving);
    n.moving = null;
    const { moved, ctrl: withCtrl } = n.group;
    n.group = null;
    releasePushed();
    saveState();
    // Click without moving on one of the group (no Ctrl): only that one stays selected.
    if (!moved && !withCtrl) { selection.clear(); selection.add(n); paintSelection(); }
  }
  if (n.moving) {
    clearInterval(n.moving);
    n.moving = null;
    [n.cfg.x, n.cfg.y] = n.window.getPosition();
    const plan = n.reorder?.plan;
    if (plan) applyPlan(plan, n.reorder.originals);
    n.reorder = null;
    if (n.external) n.onPlaced(); else updateGrip(n);
    saveState();
  }
  if (!starts || n.resizing || n.reshaping) return;
  // Ctrl+click on a selected one removes it (and doesn't drag). Without Ctrl, on one of the group drags the group.
  const removed = ctrl && selection.has(n);
  select(n, ctrl);
  if (removed) return;
  const group = [...selection].filter((m) => alive(m) && m.window.isVisible());
  if (group.length > 1) { moveGroup(n, group, ctrl); return; }
  const initial = n.window.getBounds(), cursor = screen.getCursorScreenPoint();
  // Positions of the other notes when starting: the plan is always computed on them, not on the sliding ones.
  const originals = new Map(movables(n).map((m) => [m, m.window.getBounds()]));
  n.reorder = { origin: initial, originals, plan: null, signature: '' };
  n.moving = setInterval(() => {
    const p = screen.getCursorScreenPoint();
    const b = { ...initial, x: initial.x + p.x - cursor.x, y: initial.y + p.y - cursor.y };
    const plan = reorderPlan(n, b, initial, originals);
    const signature = plan ? plan.map((q) => `${q.r.x},${q.r.y}`).join(' ') : '';
    if (signature !== n.reorder.signature) {
      n.reorder.signature = signature;
      n.reorder.plan = plan;
      applyPlan(plan, originals, n);
    }
    // Snapping uses where the others will end up (so the note sticks to the gap that opened).
    const targets = [...originals].map(([m, r]) => ({ ...r, ...(plan?.find((q) => q.m === m)?.r ?? r) }));
    // Hard rule: the note doesn't leave the work area of the screen under the cursor (with several screens it
    // moves from one to another as the cursor crosses). Without this, dragging it against an edge left it half off.
    const area = screen.getDisplayNearestPoint(p).workArea;
    let { x, y } = snappedPosition(b, area, [...externals(), ...targets]);
    x = Math.max(area.x, Math.min(x, area.x + area.width - b.width));
    y = Math.max(area.y, Math.min(y, area.y + area.height - b.height));
    const now = n.window.getBounds();
    if (x !== now.x || y !== now.y) n.window.setPosition(x, y);
  }, 16);
}

// Takes every note in the plan to its place (sliding) and the rest of "originals" back to their initial position.
// With "except", that note (the one being dragged) isn't touched.
function applyPlan(plan, originals, except) {
  for (const [m, r] of originals) if (!plan?.some((q) => q.m === m)) slide(m, r);
  for (const { m, r } of plan || []) if (m !== except) slide(m, r);
}

// Reorder a column: if note n (bounds b) sits over another note of a stack (notes one below the other, no gap, in
// the same column), it's inserted at that position and the others shift to make room, closing the gap it leaves if
// it came from the same stack (origin = where n was). The usage widget counts as one more piece of the stack (if
// main.js provided it as usagePiece). Only if everything fits on screen without overlapping other windows.
// Returns [{ m, r }] with the place of each piece in the stack (n included) or null if there's no reordering.
function reorderPlan(n, b, origin, originals) {
  const w = screen.getDisplayMatching(b).workArea;
  const overlapX = (r, o) => Math.min(r.x + r.width, o.x + o.width) - Math.max(r.x, o.x);
  const overlapY = (r, o) => Math.min(r.y + r.height, o.y + o.height) - Math.max(r.y, o.y);
  const sameColumn = (r, o) => overlapX(r, o) >= Math.min(r.width, o.width) / 2;
  const others = [...originals].map(([m, r]) => ({ m, r }));
  // Which note it's over: same column and at least 8 px inside.
  const over = others.filter((o) => sameColumn(b, o.r) && overlapY(b, o.r) >= 8);
  if (!over.length) return null;
  const target = over.sort((p, q) => overlapY(b, q.r) - overlapY(b, p.r))[0];
  // The stack: notes connected (contiguous, ±2 px) to the target one. n's original position counts, so its gap
  // doesn't split the stack in two.
  const pieces = [...others, { m: n, r: origin, original: true }];
  const stack = [target];
  for (let i = 0; i < stack.length; i++) {
    for (const p of pieces) {
      // Contiguous: ≤2 px apart or slightly overlapping (less than half a piece: e.g. after one grew over another).
      const s = overlapY(stack[i].r, p.r);
      if (!stack.includes(p) && sameColumn(stack[i].r, p.r) && s >= -2 && s < Math.min(stack[i].r.height, p.r.height) / 2) stack.push(p);
    }
  }
  const top = Math.min(...stack.map((p) => p.r.y));
  const order = stack.filter((p) => !p.original).sort((p, q) => p.r.y - q.r.y);
  // Within its own stack: going up the top edge decides and going down the bottom one; entering the neighbor a little
  // (40 px, or a third of it if it's short) is enough for it to move aside. From outside the stack the header
  // decides: it goes after the notes whose middle it has already passed.
  const threshold = (r) => Math.min(40, r.height / 3);
  const index = stack.some((p) => p.original)
    ? order.filter((p) => p.r.y < origin.y ? b.y >= p.r.y + p.r.height - threshold(p.r) : b.y + b.height > p.r.y + threshold(p.r)).length
    : order.filter((p) => p.r.y + p.r.height / 2 < b.y).length;
  // n's x: the same alignment as the note it replaces (left or right edge, depending on the screen).
  const ref = order[Math.min(index, order.length - 1)].r;
  const x = Math.abs(ref.x + ref.width - (w.x + w.width)) <= 1 ? ref.x + ref.width - b.width : ref.x;
  order.splice(index, 0, { m: n, r: { ...b, x } });
  let y = top;
  const plan = order.map((p) => { const r = { x: p.r.x, y, width: p.r.width, height: p.r.height }; y += r.height; return { m: p.m, r }; });
  // If it goes off the bottom, the whole stack moves up just enough (without passing the top edge).
  const excess = y - (w.y + w.height);
  if (excess > 0) for (const p of plan) p.r.y -= excess;
  const outside = (r) => r.x < w.x || r.y < w.y || r.x + r.width > w.x + w.width || r.y + r.height > w.y + w.height;
  const fixed = [...externals(), ...others.filter((o) => !stack.includes(o)).map((o) => o.r)];
  const overlaps = (r) => fixed.some((o) => overlapX(r, o) > 0 && overlapY(r, o) > 0);
  return plan.some((p) => outside(p.r) || overlaps(p.r)) ? null : plan;
}

// Smooth slide (~120 ms, easing out) of the notes being repositioned. The config already stores the target.
const SLIDE_MS = 120;
const animations = new Map(); // note -> { from, to, t0 }
let animator = null;

function slide(m, to) {
  if (!alive(m)) return;
  const b = m.window.getBounds(), previous = animations.get(m);
  if (previous ? previous.to.x === to.x && previous.to.y === to.y : b.x === to.x && b.y === to.y) return;
  animations.set(m, { from: { x: b.x, y: b.y }, to: { x: to.x, y: to.y }, t0: Date.now() });
  [m.cfg.x, m.cfg.y] = [to.x, to.y];
  animator ||= setInterval(slideStep, 16);
}

function slideStep() {
  const now = Date.now();
  for (const [m, a] of animations) {
    if (!alive(m)) { animations.delete(m); continue; }
    const t = Math.min(1, (now - a.t0) / SLIDE_MS), e = 1 - (1 - t) ** 3;
    const x = Math.round(a.from.x + (a.to.x - a.from.x) * e), y = Math.round(a.from.y + (a.to.y - a.from.y) * e);
    const b = m.window.getBounds();
    if (b.x !== x || b.y !== y) m.window.setPosition(x, y);
    if (t >= 1) {
      animations.delete(m);
      [m.cfg.x, m.cfg.y] = [x, y];
      if (!m.moving) { if (m.external) m.onPlaced(); else updateGrip(m); }
    }
  }
  if (!animations.size) {
    clearInterval(animator);
    animator = null;
    scheduleSave();
  }
}

function createWindow(n, focus = false) {
  const c = n.cfg, w = screen.getPrimaryDisplay().workArea;
  const v = new BrowserWindow({
    title: 'Notes',
    x: c.x ?? w.x + w.width - 310, y: c.y ?? w.y + 180,
    width: Math.round(c.width * c.scale), height: Math.round(c.height * c.scale),
    frame: false, transparent: true, resizable: false, skipTaskbar: true,
    hasShadow: false, show: false, focusable: true, maximizable: false, fullscreenable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, zoomFactor: c.scale },
  });
  n.window = v;
  v.setMenu(null);
  v.on('system-context-menu', (e) => { e.preventDefault(); noteMenu(n).popup({ window: v }); });
  applyAlwaysOnTop(n);
  v.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  v.webContents.on('will-navigate', (e) => e.preventDefault());
  v.webContents.on('did-finish-load', () => {
    applyScale(n, c.scale);
    updateGrip(n);
    v.webContents.send('view', view(n));
    paintSelection();
  });
  v.webContents.on('context-menu', (_e, params) => {
    if (!params.isEditable) return;
    Menu.buildFromTemplate([
      { label: 'Undo', enabled: n.edit.undo, click: () => v.webContents.send('edit', 'undo') },
      { label: 'Redo', enabled: n.edit.redo, click: () => v.webContents.send('edit', 'redo') }, { type: 'separator' },
      { role: 'cut', label: 'Cut' }, { role: 'copy', label: 'Copy' }, { role: 'paste', label: 'Paste' },
      { type: 'separator' }, { role: 'selectAll', label: 'Select all' },
    ]).popup({ window: v });
  });
  v.loadFile(path.join(__dirname, 'index.html'));
  v.once('ready-to-show', () => {
    keepOnScreen(n);
    if (!showNotes) return;
    if (focus) { v.show(); v.focus(); } else v.showInactive();
  });
  v.on('will-move', () => { n.manualMove = true; });
  v.on('moved', () => {
    // Drag, slide and push save and update the grip at the end.
    if (n.moving || animations.has(n) || pushed.has(n)) return;
    const adjust = n.manualMove;
    n.manualMove = false;
    if (adjust && !n.resizing && !n.reshaping) { snapToEdges(n); keepOnScreen(n); }
    [c.x, c.y] = v.getPosition();
    if (!n.resizing && !n.reshaping) updateGrip(n);
    scheduleSave();
  });
  // Alt+F4 is ignored, like in the usage widget; to delete a note there's "Close note".
  v.on('close', (e) => { if (!quitting && !n.deleting) e.preventDefault(); });
  // On shutdown or sign-out Windows doesn't emit before-quit: then closing must be allowed.
  v.on('query-session-end', () => { quitting = true; saveState(); });
}

// ----------------------------------------------------------------- actions ----

// Where to open a new note of size c next to the source note (bounds b). If the source is stuck to a side edge of
// the screen and there's room below (or above), it's stacked against it and the same edge; if it's stuck to the top
// or bottom and there's room to one side, it goes beside it, against the same edge. Whatever is already stacked
// there (another note, the usage widget) is skipped: it goes at the end of the column or row. If there's no room or
// it isn't stuck: cascaded.
function newPosition(b, c) {
  const width = Math.round(c.width * c.scale), height = Math.round(c.height * c.scale);
  const w = screen.getDisplayMatching(b).workArea;
  const at = (a, z) => Math.abs(a - z) <= 1;
  const left = at(b.x, w.x), right = at(b.x + b.width, w.x + w.width);
  const top = at(b.y, w.y), bottom = at(b.y + b.height, w.y + w.height);
  const taken = [...otherWindows(), ...rectangles()];
  const hits = (r) => taken.find((o) => r.x < o.x + o.width && o.x < r.x + r.width && r.y < o.y + o.height && o.y < r.y + r.height);
  const inside = (r) => r.x >= w.x && r.y >= w.y && r.x + r.width <= w.x + w.width && r.y + r.height <= w.y + w.height;
  // Advances in direction (dx, dy) = (±1, 0) or (0, ±1) while it hits something, until it sits right behind it.
  const advance = (r, dx, dy) => {
    for (let i = 0, o; i < 20 && (o = hits(r)); i++) {
      if (dy) r.y = dy > 0 ? o.y + o.height : o.y - r.height;
      else r.x = dx > 0 ? o.x + o.width : o.x - r.width;
    }
    return r;
  };
  const candidates = [];
  if (left || right) {
    const x = left ? w.x : w.x + w.width - width;
    candidates.push([{ x, y: b.y + b.height }, 0, 1], [{ x, y: b.y - height }, 0, -1]);
  }
  if (top || bottom) {
    const y = top ? w.y : w.y + w.height - height;
    candidates.push([{ x: b.x + b.width, y }, 1, 0], [{ x: b.x - width, y }, -1, 0]);
  }
  for (const [p, dx, dy] of candidates) {
    const r = advance({ ...p, width, height }, dx, dy);
    if (inside(r) && !hits(r)) return { x: r.x, y: r.y };
  }
  return { x: b.x + 24, y: b.y + 24 };
}

function newNote(source) {
  const base = source || notes[notes.length - 1];
  const cfg = normalize();
  if (base) {
    // Same size, font, opacity and "Always on top" as the source note.
    const { width, height, scale, fontSize, opacity, alwaysOnTop } = base.cfg;
    Object.assign(cfg, { width, height, scale, fontSize, opacity, alwaysOnTop });
    if (alive(base)) [cfg.x, cfg.y] = Object.values(newPosition(base.window.getBounds(), cfg));
  }
  const n = prepareNote(cfg);
  notes.push(n);
  if (!showNotes) show(true);
  createWindow(n, true);
  selection.clear(); selection.add(n); paintSelection(); // born selected (its window paints on load)
  saveState();
  buildTrayMenu();
}

async function closeNote(n) {
  if (notes.length <= 1 || !notes.includes(n)) return; // at least one always remains
  const text = n.file.current?.text || '';
  if (!n.loaded.ok || text.trim()) {
    const { response } = await dialog.showMessageBox(n.window, {
      type: 'warning', title: 'Close note', message: 'Delete this note?',
      detail: n.loaded.ok ? 'Its text will be lost: no copy is kept.' : 'It could not be read and its file will be deleted.',
      buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (response !== 0 || !notes.includes(n)) return;
  }
  n.deleting = true;
  selection.delete(n);
  for (const t of [n.resizing, n.reshaping, n.moving]) clearInterval(t);
  notes.splice(notes.indexOf(n), 1);
  if (alive(n)) n.window.destroy();
  paintSelection();
  n.file.delete();
  saveState();
  buildTrayMenu();
}

function show(visible) {
  showNotes = visible;
  for (const n of notes) {
    if (!alive(n)) continue;
    if (visible) { n.window.showInactive(); keepOnScreen(n); } else { n.window.hide(); selection.delete(n); }
  }
  paintSelection();
  saveState();
  buildTrayMenu();
}

function resetSize(n) {
  Object.assign(n.cfg, { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, fontSize: FONT_SIZE });
  n.window.webContents.send('font-size', FONT_SIZE);
  preparePush(n, true);
  applyScale(n, 1);
  endPush(n);
  saveState();
}

function opacity(n) {
  openOpacityPanel({
    anchor: n.window.getBounds(), fromTray: false, value: n.cfg.opacity,
    change: (value, save) => {
      n.cfg.opacity = value;
      if (alive(n)) n.window.webContents.send('opacity', value);
      if (save) saveState();
    },
    close: saveState,
  });
}

// ------------------------------------------------------------------- menus ----

// Right-click on a note (header or background).
function noteMenu(n) {
  const c = n.cfg;
  return Menu.buildFromTemplate([
    { label: 'New note', click: () => newNote(n) },
    { type: 'separator' },
    { label: 'Background opacity…', click: () => opacity(n) },
    {
      label: 'Reset size',
      enabled: c.scale !== 1 || c.fontSize !== FONT_SIZE || c.width !== DEFAULT_WIDTH || c.height !== DEFAULT_HEIGHT,
      click: () => resetSize(n),
    },
    {
      label: 'Always on top', type: 'checkbox', checked: c.alwaysOnTop,
      click: () => { c.alwaysOnTop = !c.alwaysOnTop; applyAlwaysOnTop(n); saveState(); },
    },
    { type: 'separator' },
    { label: 'Close note', enabled: notes.length > 1, click: () => closeNote(n) },
  ]);
}

function buildTrayMenu() {
  if (!tray) return;
  tray.setToolTip(`Notes · ${notes.length === 1 ? '1 note' : `${notes.length} notes`}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'New note', click: () => newNote() },
    { label: 'Show notes', type: 'checkbox', checked: showNotes, click: () => show(!showNotes) },
    { type: 'separator' },
    ...menuExtras(),
    { type: 'separator' },
    { label: 'Quit', click: quit }, // only the notes (saved, not deleted); the usage widget keeps running
  ]));
}

// Tray icon: a sheet with two lines, in the same orange as the usage ring (premultiplied BGRA).
function trayIcon() {
  const n = 32, buf = Buffer.alloc(n * n * 4);
  const inside = (x, y) => x >= 6 && x <= 25 && y >= 3 && y <= 29 && !(x > 19 && y > 23 && x + y > 48);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let a = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
      const px = x + (sx + .5) / 4, py = y + (sy + .5) / 4;
      const border = inside(px, py) && (!inside(px - 1.8, py) || !inside(px + 1.8, py) || !inside(px, py - 1.8) || !inside(px, py + 1.8));
      const line = px >= 10 && px <= 21 && ((py >= 10 && py < 12) || (py >= 16 && py < 18));
      if (border || line) a++;
    }
    const k = a / 16, i = (y * n + x) * 4;
    buf[i] = Math.round(0x57 * k); buf[i + 1] = Math.round(0x77 * k);
    buf[i + 2] = Math.round(0xd9 * k); buf[i + 3] = Math.round(255 * k);
  }
  return nativeImage.createFromBitmap(buf, { width: n, height: n });
}

// --------------------------------------------------------------------- IPC ----

function registerIpc() {
  const noteOf = (e) => notes.find((n) => alive(n) && e.sender === n.window.webContents && e.senderFrame === n.window.webContents.mainFrame);
  ipcMain.handle('note:get', (e) => {
    const n = noteOf(e);
    if (!n) throw new Error('Unauthorized window.');
    return { ...n.loaded, view: view(n) };
  });
  ipcMain.on('note:save', (e, text) => {
    const n = noteOf(e);
    if (!n) { e.returnValue = { ok: false, error: 'Unauthorized window.' }; return; }
    try {
      const note = n.file.save(text);
      n.loaded = { ok: true, ...note };
      e.returnValue = { ok: true, updated: note.updated };
    } catch (error) {
      e.returnValue = { ok: false, error: error.message };
      tray?.setToolTip('Notes · Could not save');
    }
  });
  const withNote = (fn) => (e, ...args) => { const n = noteOf(e); if (n) fn(n, ...args); };
  ipcMain.on('note:menu', withNote((n) => noteMenu(n).popup({ window: n.window })));
  ipcMain.on('note:edit-state', withNote((n, state) => {
    n.edit = { undo: state?.undo === true, redo: state?.redo === true };
  }));
  ipcMain.on('note:resize', withNote((n, starts) => resize(n, starts === true)));
  ipcMain.on('note:move', withNote((n, starts, ctrl) => move(n, starts === true, ctrl === true)));
  ipcMain.on('note:select', withNote((n, ctrl) => select(n, ctrl === true))); // click on the text
  ipcMain.on('note:reshape', withNote((n, side, starts) => reshape(n, side, starts === true)));
  ipcMain.on('note:font-size', withNote((n, step) => {
    if (!Number.isFinite(step) || step === 0) return;
    n.cfg.fontSize = clamp(n.cfg.fontSize + Math.sign(step), 8, 48, FONT_SIZE);
    n.window.webContents.send('font-size', n.cfg.fontSize);
    scheduleSave();
  }));
}

// Once per process: IPC and global events (the module can be closed and reopened).
function prepare() {
  if (prepared) return;
  prepared = true;
  registerIpc();
  // The selection is cleared when focus leaves every piece. Selecting is done by the click (move/select), not by
  // focus: otherwise a Ctrl+click with nothing selected would add it on focus and remove it on press.
  app.on('browser-window-blur', () => setTimeout(() => {
    if (selection.size && !fromWindow(BrowserWindow.getFocusedWindow())) { selection.clear(); paintSelection(); }
  }, 50));
  const reposition = () => notes.forEach(keepOnScreen);
  screen.on('display-removed', reposition);
  screen.on('display-metrics-changed', reposition);
  // If Explorer restarts, it rebuilds the taskbar and puts the notes' buttons back.
  setInterval(() => notes.forEach((n) => { if (alive(n)) n.window.setSkipTaskbar(true); }), 60 * 1000).unref();
  app.on('before-quit', () => {
    quitting = true;
    if (!active) return;
    for (const n of notes) for (const t of [n.resizing, n.reshaping, n.moving]) clearInterval(t);
    saveState();
  });
}

// options (from main.js): others = usage widget bounds if visible (snapping and placing new notes);
// usage = the usage widget as a draggable piece; extras = tray menu entries; onQuit = notice when the module quits.
function start(options = {}) {
  if (active) return;
  if (options.others) otherWindows = options.others;
  if (options.usage) usagePiece = options.usage;
  if (options.extras) menuExtras = options.extras;
  if (options.onQuit) onQuit = options.onQuit;
  prepare();
  loadState();
  active = true;
  for (const n of notes) createWindow(n);
  tray = new Tray(trayIcon());
  tray.on('click', () => show(!showNotes));
  buildTrayMenu();
  saveState();
}

// "Quit" for the module: saves and closes every note (doesn't delete them) and removes its icon. Usage keeps running.
function quit() {
  if (!active) return;
  for (const n of notes) {
    for (const t of [n.resizing, n.reshaping, n.moving]) clearInterval(t);
    n.resizing = n.reshaping = n.moving = null;
  }
  saveState();
  active = false;
  for (const n of notes) if (alive(n)) n.window.destroy(); // destroy() skips 'close' (which ignores Alt+F4)
  notes.length = 0;
  tray?.destroy();
  tray = null;
  onQuit();
}

module.exports = {
  start, quit, rectangles, newNote, closeNote, show,
  drag: move, paintSelection, sliding: (m) => animations.has(m) || pushed.has(m),
  active: () => active, refreshMenu: () => buildTrayMenu(), list: () => notes,
};
