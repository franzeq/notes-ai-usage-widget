'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Channels prefixed with "note:" so they don't clash with the usage widget's (same process).
contextBridge.exposeInMainWorld('bridge', {
  get: () => ipcRenderer.invoke('note:get'),
  // No debounce or timer: when each input returns, the change is already written to disk.
  save: (text) => ipcRenderer.sendSync('note:save', text),
  resize: (starts) => ipcRenderer.send('note:resize', starts),
  move: (starts, ctrl) => ipcRenderer.send('note:move', starts, ctrl),
  select: (ctrl) => ipcRenderer.send('note:select', ctrl),
  onSelection: (fn) => ipcRenderer.on('selection', (_e, state) => fn(state)),
  reshape: (side, starts) => ipcRenderer.send('note:reshape', side, starts),
  changeFontSize: (step) => ipcRenderer.send('note:font-size', step),
  onFontSize: (fn) => ipcRenderer.on('font-size', (_e, size) => fn(size)),
  menu: () => ipcRenderer.send('note:menu'),
  editState: (undo, redo) => ipcRenderer.send('note:edit-state', { undo, redo }),
  onEdit: (fn) => ipcRenderer.on('edit', (_e, action) => fn(action)),
  onView: (fn) => ipcRenderer.on('view', (_e, view) => fn(view)),
  onGripChange: (fn) => ipcRenderer.on('grip', (_e, corner) => fn(corner)),
  onOpacityChange: (fn) => ipcRenderer.on('opacity', (_e, value) => fn(value)),
});
