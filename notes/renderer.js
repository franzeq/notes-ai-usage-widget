'use strict';
const note = document.getElementById('note');
const status = document.getElementById('status');
let saved = null;
let retry = null;
const editor = new window.NoteEditor(note, () => { updateCounter(); save(); });
Object.defineProperty(note, 'value', { get: () => note.textContent });
Object.defineProperty(note, 'disabled', { get: () => note.contentEditable !== 'true', set: v => { note.contentEditable = v ? 'false' : 'true'; } });
function updateCounter() {
  document.getElementById('counter').textContent = String(Array.from(note.value).length);
  window.bridge.editState(editor.undoStack.length > 0, editor.redoStack.length > 0);
}

function showStatus(text, error = false, detail = '') {
  status.textContent = error ? text : '';
  status.title = detail || text;
  status.parentElement.hidden = !error;
  document.body.classList.toggle('error', error);
}

function save() {
  if (note.disabled || note.value === saved) return;
  clearTimeout(retry);
  try {
    const result = window.bridge.save(note.value);
    if (!result.ok) throw new Error(result.error);
    saved = note.value;
    showStatus('');
  } catch (error) {
    showStatus('Could not save · retrying', true, error.message);
    retry = setTimeout(save, 2000);
  }
}

function applyView(view) {
  document.body.dataset.grip = view.grip;
  document.documentElement.style.setProperty('--opacity', view.opacity);
  document.documentElement.style.setProperty('--font-size', `${view.fontSize}px`);
}

note.addEventListener('blur', save);
document.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || e.deltaY === 0) return;
  e.preventDefault();
  window.bridge.changeFontSize(e.deltaY < 0 ? 1 : -1);
}, { passive: false });
document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });
window.addEventListener('beforeunload', save);
note.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
  if (e.key === 'Tab') {
    e.preventDefault();
    editor.insert('    ');
  }
});
document.addEventListener('contextmenu', (e) => {
  if (note.contains(e.target)) return;
  e.preventDefault();
  window.bridge.menu();
});

const root = document.getElementById('root');
root.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('#note, .edge, #grip')) return;
  e.preventDefault();
  root.setPointerCapture(e.pointerId);
  window.bridge.move(true, e.ctrlKey);
});
root.addEventListener('pointerup', (e) => {
  if (root.hasPointerCapture(e.pointerId)) root.releasePointerCapture(e.pointerId);
});
root.addEventListener('lostpointercapture', () => window.bridge.move(false));
root.addEventListener('pointercancel', () => window.bridge.move(false));

const grip = document.getElementById('grip');
grip.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  grip.setPointerCapture(e.pointerId);
  window.bridge.resize(true);
});
grip.addEventListener('pointerup', (e) => {
  if (grip.hasPointerCapture(e.pointerId)) grip.releasePointerCapture(e.pointerId);
});
grip.addEventListener('lostpointercapture', () => window.bridge.resize(false));
grip.addEventListener('pointercancel', () => window.bridge.resize(false));
for (const edge of document.querySelectorAll('.edge')) {
  edge.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    edge.setPointerCapture(e.pointerId);
    window.bridge.reshape(edge.dataset.side, true);
  });
  edge.addEventListener('pointerup', (e) => {
    if (edge.hasPointerCapture(e.pointerId)) edge.releasePointerCapture(e.pointerId);
  });
  edge.addEventListener('lostpointercapture', () => window.bridge.reshape(null, false));
  edge.addEventListener('pointercancel', () => window.bridge.reshape(null, false));
}
// Selection (decided by the main process): '' | 'single' (orange border and handles) | 'group' (border only).
window.bridge.onSelection((state) => {
  document.body.classList.toggle('active', state !== '');
  document.body.classList.toggle('group', state === 'group');
});
note.addEventListener('pointerdown', (e) => { if (e.button === 0) window.bridge.select(e.ctrlKey); });
window.addEventListener('blur', () => {
  window.bridge.move(false);
  window.bridge.resize(false);
  window.bridge.reshape(null, false);
});
window.bridge.onGripChange((corner) => { document.body.dataset.grip = corner; });
window.bridge.onOpacityChange((value) => document.documentElement.style.setProperty('--opacity', value));
window.bridge.onView(applyView);
window.bridge.onFontSize((size) => document.documentElement.style.setProperty('--font-size', `${size}px`));
window.bridge.onEdit((action) => editor.history(action === 'redo'));
window.bridge.get().then((result) => {
  applyView(result.view);
  if (!result.ok) throw new Error(result.error);
  editor.load(result.text);
  saved = note.value;
  note.disabled = false;
  updateCounter();
  showStatus('');
}).catch((error) => showStatus('Could not open the note', true, error.message));
