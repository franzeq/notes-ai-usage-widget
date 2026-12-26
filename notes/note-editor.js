'use strict';
// The file keeps plain text with **bold** marks. Only text nodes and <strong> are created.
class NoteEditor {
  constructor(element, onChange) {
    this.element = element;
    this.text = '';
    this.undoStack = [];
    this.redoStack = [];
    this.onChange = onChange;
    element.addEventListener('beforeinput', e => {
      this.before = this.snapshot();
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
        e.preventDefault(); this.history(e.inputType === 'historyRedo');
      } else if (e.inputType === 'insertText' && e.data !== null && !e.isComposing) {
        e.preventDefault(); this.insert(e.data);
      } else if (['deleteContentBackward', 'deleteContentForward'].includes(e.inputType)) {
        e.preventDefault(); this.delete(e.inputType === 'deleteContentForward');
      } else if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') {
        e.preventDefault(); this.insert('\n');
      }
    });
    element.addEventListener('input', e => {
      if (e.isComposing) { onChange(); return; }
      this.input();
    });
    element.addEventListener('compositionend', () => this.input());
    element.addEventListener('paste', e => {
      e.preventDefault(); this.insert(e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n'));
    });
    element.addEventListener('drop', e => e.preventDefault());
    // Cut goes through insert('') so that, like deleting, a fully selected bold run takes its ** with it.
    element.addEventListener('cut', e => {
      const s = this.selection();
      if (s.start === s.end) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', this.text.slice(s.start, s.end));
      this.insert('', s);
    });
    element.addEventListener('keydown', e => {
      if (!e.isComposing && !e.ctrlKey && !e.altKey && !e.metaKey && ['Backspace', 'Delete'].includes(e.key)) {
        e.preventDefault(); this.delete(e.key === 'Delete'); return;
      }
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault(); this.insert('\n'); return;
      }
      if ((e.ctrlKey || e.metaKey) && ['z', 'y'].includes(e.key.toLowerCase())) {
        e.preventDefault(); this.history(e.key.toLowerCase() === 'y' || e.shiftKey);
      }
    });
  }
  selection() {
    const s = window.getSelection();
    if (!s.rangeCount || !this.element.contains(s.anchorNode) || !this.element.contains(s.focusNode)) return { start: this.text.length, end: this.text.length };
    const r = s.getRangeAt(0), a = document.createRange(), b = document.createRange();
    a.selectNodeContents(this.element); a.setEnd(r.startContainer, r.startOffset);
    b.selectNodeContents(this.element); b.setEnd(r.endContainer, r.endOffset);
    return { start: a.toString().length, end: b.toString().length };
  }
  snapshot() { return { text: this.text, ...this.selection() }; }
  trimHistory(list) {
    let total = list.reduce((n, v) => n + v.text.length, 0);
    while (list.length > 1 && (list.length > 100 || total > 1000000)) total -= list.shift().text.length;
  }
  input() {
    const text = this.element.textContent;
    if (text === this.text) return;
    const selection = this.selection();
    this.undoStack.push(this.before || this.snapshot());
    this.trimHistory(this.undoStack); this.redoStack = [];
    this.text = text; this.before = null;
    this.paint(selection); this.onChange();
  }
  // A selection covering the whole content of a bold run also takes its (hidden) **: deleting it doesn't leave
  // stray "****". Selecting only part of it, or typing over it, keeps the bold.
  withMarks({ start, end }) {
    for (const m of this.text.matchAll(/\*\*([^\n]+?)\*\*/g)) {
      const from = m.index, to = m.index + m[0].length;
      if (start <= from + 2 && end >= to - 2 && start < to && end > from) {
        start = Math.min(start, from); end = Math.max(end, to);
      }
    }
    return { start, end };
  }
  // Clicking or moving with End/arrows to the end (or start) of a bold run leaves the caret inside the <strong>,
  // next to the hidden **. Whatever is typed there goes outside the bold: after the closing mark or before the
  // opening one. Otherwise the added text would be bold, and an Enter (bold runs don't span lines) would break it,
  // leaving the ** visible. Typing in the middle of the word still extends it.
  outsideBold(position) {
    for (const m of this.text.matchAll(/\*\*([^\n]+?)\*\*/g)) {
      if (position === m.index + m[0].length - 2) return position + 2;
      if (position === m.index + 2) return m.index;
    }
    return position;
  }
  insert(text, selection = this.selection()) {
    if (text === '' && selection.start !== selection.end) selection = this.withMarks(selection);
    if (text !== '' && selection.start === selection.end) {
      const position = this.outsideBold(selection.start);
      selection = { start: position, end: position };
    }
    this.undoStack.push(this.snapshot()); this.trimHistory(this.undoStack); this.redoStack = [];
    this.text = this.text.slice(0, selection.start) + text + this.text.slice(selection.end);
    this.before = null;
    this.paint({ start: selection.start + text.length, end: selection.start + text.length });
    this.onChange();
  }
  delete(forward) {
    const selection = this.selection();
    if (selection.start === selection.end) {
      // Mouse and arrows can leave the caret inside <strong>, right before/after the hidden marks.
      // At that boundary the formatting is opened before deleting letters, just like when the ** were
      // finished being typed.
      const bold = [...this.text.matchAll(/\*\*([^\n]+?)\*\*/g)].find(m =>
        selection.start === m.index + (forward ? 2 : m[0].length - 2));
      if (bold) {
        selection.start = bold.index + (forward ? 0 : bold[0].length - 1);
        selection.end = selection.start + 1;
      } else if (forward) selection.end += (Array.from(this.text.slice(selection.end))[0] || '').length;
      else selection.start -= (Array.from(this.text.slice(0, selection.start)).pop() || '').length;
    }
    if (selection.start !== selection.end) this.insert('', selection);
  }
  history(redo) {
    const from = redo ? this.redoStack : this.undoStack, to = redo ? this.undoStack : this.redoStack;
    if (!from.length) return;
    to.push(this.snapshot()); this.trimHistory(to);
    const state = from.pop(); this.text = state.text; this.before = null;
    this.paint(state); this.onChange();
  }
  load(text) { this.text = text; this.undoStack = []; this.redoStack = []; this.paint(); }
  paint(selection) {
    const fragment = document.createDocumentFragment();
    const pattern = /\*\*([^\n]+?)\*\*/g;
    let from = 0;
    for (const match of this.text.matchAll(pattern)) {
      fragment.append(document.createTextNode(this.text.slice(from, match.index)));
      const open = document.createElement('span'), strong = document.createElement('strong'), close = document.createElement('span');
      open.className = close.className = 'mark'; open.textContent = close.textContent = '**';
      strong.textContent = match[1]; fragment.append(open, strong, close);
      from = match.index + match[0].length;
    }
    fragment.append(document.createTextNode(this.text.slice(from)));
    if (this.text.endsWith('\n')) fragment.append(document.createElement('br'));
    const scroll = this.element.scrollTop;
    this.element.replaceChildren(fragment);
    if (selection && document.activeElement === this.element) {
      const position = offset => {
        const walker = document.createTreeWalker(this.element, NodeFilter.SHOW_TEXT);
        let node, lastNode;
        while ((node = walker.nextNode())) {
          lastNode = node;
          if (offset <= node.length) {
            if (node.parentElement.classList.contains('mark')) {
              const mark = node.parentElement;
              return [mark.parentNode, Array.prototype.indexOf.call(mark.parentNode.childNodes, mark) + (offset > 0 ? 1 : 0)];
            }
            return [node, offset];
          }
          offset -= node.length;
        }
        return lastNode ? [lastNode, lastNode.length] : [this.element, 0];
      };
      const range = document.createRange();
      range.setStart(...position(selection.start)); range.setEnd(...position(selection.end));
      window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
    }
    this.element.scrollTop = scroll;
    // While typing or deleting, scrolling follows the caret if it leaves the visible area (repainting doesn't do it
    // by itself). When not editing, the user's scroll position is kept.
    if (selection && document.activeElement === this.element) this.showCaret(selection.end);
  }
  showCaret(end) {
    const e = this.element, box = e.getBoundingClientRect();
    // After a trailing line break the caret has no box of its own (it's on the <br>): at the end, go to the bottom.
    if (end >= this.text.length) { e.scrollTop = e.scrollHeight; return; }
    const s = window.getSelection();
    if (!s.rangeCount) return;
    const r = s.getRangeAt(0).cloneRange();
    r.collapse(false);
    const c = r.getClientRects()[0] || r.getBoundingClientRect();
    if (!c || (!c.height && !c.top)) return;
    if (c.bottom > box.bottom) e.scrollTop += c.bottom - box.bottom + 2;
    else if (c.top < box.top) e.scrollTop -= box.top - c.top;
  }
}
window.NoteEditor = NoteEditor;
