'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

function hash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

class NoteFile {
  // One file per note (name = note id + .json).
  constructor(directory, name) {
    this.file = path.join(directory, name);
    this.current = null;
  }

  load() {
    const files = [this.file, `${this.file}.tmp`];
    const valid = [];
    let exists = false;
    for (const file of files) {
      try {
        const content = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        exists = true;
        const note = JSON.parse(content);
        if (typeof note.text !== 'string' || !Number.isSafeInteger(note.revision) || note.revision < 0 ||
            !Number.isFinite(note.updated) || note.sha256 !== hash(note.text)) continue;
        valid.push({ file, note });
      } catch (error) {
        if (error.code !== 'ENOENT') exists = true;
      }
    }
    valid.sort((a, b) => b.note.revision - a.note.revision);
    if (!valid.length && exists) {
      throw new Error(`The note could not be read. Its files are kept in ${path.dirname(this.file)}.`);
    }
    const chosen = valid[0];
    this.current = chosen?.note ?? { text: '', revision: 0, updated: 0, sha256: hash('') };
    const recovered = Boolean(chosen && chosen.file !== this.file);
    if (recovered) writeAtomic(this.file, JSON.stringify(this.current, null, 2));
    return { ...this.current, recovered };
  }

  save(text) {
    if (typeof text !== 'string') throw new TypeError('The note must be text.');
    if (!this.current) throw new Error('The note must be loaded first.');
    if (text === this.current.text) return this.current;
    const next = {
      text, revision: this.current.revision + 1, updated: Date.now(), sha256: hash(text),
    };
    // The whole note is replaced, without keeping versions or backups.
    writeAtomic(this.file, JSON.stringify(next, null, 2));
    this.current = next;
    return next;
  }

  // Deletes the note and its temp file (when a note is closed from its menu).
  delete() {
    for (const file of [this.file, `${this.file}.tmp`]) fs.rmSync(file, { force: true });
  }
}

module.exports = { NoteFile, writeAtomic };
