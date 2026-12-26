const { contextBridge, ipcRenderer } = require('electron');

// Note: no global function in the page may be called "bridge".
contextBridge.exposeInMainWorld('bridge', {
  get: () => ipcRenderer.invoke('get'),
  onData: (fn) => ipcRenderer.on('data', (_e, d) => fn(d)),
  setSize: (width, height) => ipcRenderer.send('size', { width, height }),
  resize: (starts) => ipcRenderer.send('resize', starts),
  move: (starts, ctrl) => ipcRenderer.send('move', starts, ctrl),
  // Selection together with the notes: '' | 'single' | 'group' (orange border; in a group, no zoom grip).
  onSelection: (fn) => ipcRenderer.on('selection', (_e, state) => fn(state)),
  onGripChange: (fn) => ipcRenderer.on('grip', (_e, corner) => fn(corner)),
  menu: () => ipcRenderer.send('menu'),
  // Exact window size in CSS px, so the background fills it completely.
  onFill: (fn) => ipcRenderer.on('fill', (_e, r) => fn(r)),
  // Opacity panel: save = false while dragging the slider, true on release.
  changeOpacity: (value, save) => ipcRenderer.send('opacity', { value, save }),
  onOpacityChange: (fn) => ipcRenderer.on('opacity', (_e, v) => fn(v)),
});
