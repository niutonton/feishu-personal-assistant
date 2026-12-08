/**
 * Incremental Markdown-to-speech adapter. This is not a visual Markdown renderer:
 * it keeps prose, suppresses destinations/markup, and replaces fenced code with
 * a short cue. Incomplete syntax is held across tokens, before phrase splitting.
 */
export class MarkdownSpeech {
  constructor() {
    this.buffer = ''; this.lineStart = true; this.mode = 'text';
    this.previous = ''; this.previousNonSpace = ''; this.fence = ''; this.inlineTicks = 0;
    this.destinationDepth = 0; this.labelDepth = 0; this.table = false;
  }

  push(value, final = false) {
    this.buffer += value;
    let output = '';
    const take = count => { const text = this.buffer.slice(0, count); this.buffer = this.buffer.slice(count); return text; };
    const emit = text => {
      output += text;
      if (text) this.previous = text.at(-1);
      if (text.trim()) this.previousNonSpace = text.trim().at(-1);
    };
    while (this.buffer) {
      if (this.mode === 'fence') {
        const end = this.buffer.indexOf('\n');
        if (end < 0 && !final) {
          // Code lines can be huge; retain only a possible closing fence.
          if (this.buffer.length > 1024) { this.buffer = ''; this.mode = 'fence-tail'; }
          break;
        }
        const line = take(end < 0 ? this.buffer.length : end + 1);
        if (line.trim().startsWith(this.fence) && /^(`{3,}|~{3,})\s*$/.test(line.trim())) {
          this.mode = 'text'; this.lineStart = true;
        }
        continue;
      }
      if (this.mode === 'fence-tail') {
        const end = this.buffer.indexOf('\n');
        if (end < 0) { this.buffer = ''; break; }
        take(end + 1); this.mode = 'fence'; continue;
      }
      if (this.mode === 'destination') {
        const char = take(1);
        if (char === '\\') { this.mode = 'destination-escape'; continue; }
        if (char === '(') this.destinationDepth++;
        if (char === ')' && --this.destinationDepth === 0) this.mode = 'text';
        continue;
      }
      if (this.mode === 'destination-escape') { take(1); this.mode = 'destination'; continue; }
      if (this.mode === 'reference') {
        if (take(1) === ']') this.mode = 'text';
        continue;
      }
      if (this.mode === 'after-label') {
        if (this.buffer[0] === '(') { take(1); this.mode = 'destination'; this.destinationDepth = 1; continue; }
        if (this.buffer[0] === '[') { take(1); this.mode = 'reference'; continue; }
        this.mode = 'text'; continue;
      }
      if (this.mode === 'url') {
        const match = /^[^\s<>，。！？；）)]+/u.exec(this.buffer);
        if (match) take(match[0].length);
        if (!this.buffer) break;
        this.mode = 'text'; continue;
      }
      if (this.lineStart && !this.inlineTicks) {
        const newline = this.buffer.indexOf('\n');
        const line = this.buffer.slice(0, newline < 0 ? undefined : newline);
        const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fence) {
          if (newline < 0 && !final && line.length < 1024) break;
          take(newline < 0 ? line.length : newline + 1);
          this.fence = fence[1]; this.mode = newline < 0 && !final ? 'fence-tail' : 'fence';
          emit('代码请查看屏幕。\n'); continue;
        }
        // Hold only an ambiguous structural prefix, never the entire paragraph.
        if (newline < 0 && !final && /^[ \t]*(?:[>#*+`~_\-=|\[\]xX: \t]*|\d{1,9}[.)]?[ \t]*)$/.test(line) && line.length < 128) break;
        if (/^\s*(?:[-*_]\s*){3,}$/.test(line) || /^\s*\|?[ :\-|]+\|?\s*$/.test(line) && line.includes('|')) {
          if (newline < 0 && !final) break;
          take(newline < 0 ? line.length : newline + 1); continue;
        }
        const definition = /^\s{0,3}\[[^\]]+\]:/.exec(line);
        if (definition) {
          if (newline < 0 && !final && line.length < 4096) break;
          take(newline < 0 ? line.length : newline + 1); continue;
        }
        if (newline < 0 && !final && /^\s{0,3}\[[^\]]*\]?$/.test(line) && line.length < 512) break;
        const prefix = /^[ \t]*(?:(?:>\s*)+|#{1,6}(?:[ \t]+|$)|[-+*][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,9}[.)][ \t]+)/.exec(this.buffer);
        if (prefix) { take(prefix[0].length); continue; }
        this.table = /^\s*\|/.test(this.buffer);
        this.lineStart = false;
      }
      const char = this.buffer[0];
      if (char === '\n') {
        take(1); emit('\n'); this.lineStart = true; this.table = false; continue;
      }
      if (char === '`') {
        const ticks = /^`+/.exec(this.buffer)[0];
        if (ticks.length === this.buffer.length && !final) break;
        take(ticks.length);
        if (!this.inlineTicks) this.inlineTicks = ticks.length;
        else if (this.inlineTicks === ticks.length) this.inlineTicks = 0;
        continue;
      }
      if (this.inlineTicks) { emit(take(1)); continue; }
      if (char === '\\') {
        if (this.buffer.length === 1 && !final) break;
        take(1); emit(take(1)); continue;
      }
      if (/^(?:https?:\/\/|www\.)/i.test(this.buffer)) {
        emit('链接'); this.mode = 'url'; continue;
      }
      if (!final && /^(?:h|ht|htt|http|https|https?:|https?:\/|w|ww|www)$/i.test(this.buffer)) break;
      if (char === '<') {
        const end = this.buffer.indexOf('>');
        if (end < 0 && !final && this.buffer.length < 2048) break;
        if (end >= 0) {
          const tag = this.buffer.slice(1, end);
          if (/^https?:\/\//i.test(tag)) { take(end + 1); emit('链接'); continue; }
          if (/^\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?$/.test(tag)) {
            take(end + 1);
            if (/^\/?(?:br|p|div)\b/i.test(tag)) emit('\n');
            continue;
          }
        }
      }
      if (char === '&') {
        const entity = /^&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/i.exec(this.buffer);
        if (entity) {
          take(entity[0].length);
          const key = entity[1].toLowerCase();
          const number = key.startsWith('#x') ? parseInt(key.slice(2), 16) : key.startsWith('#') ? Number(key.slice(1)) : undefined;
          emit(number !== undefined ? (number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : '')
            : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[key]);
          continue;
        }
        if (!final && /^&[#a-z0-9]*$/i.test(this.buffer) && this.buffer.length < 16) break;
      }
      if (char === '!' && this.buffer.length === 1 && !final) break;
      if (char === '!' && this.buffer[1] === '[') { take(1); continue; }
      if (char === '[') {
        // Footnotes and standalone task checkboxes have no spoken content.
        const note = /^\[(?:\^[^\]]+|[ xX])\]/.exec(this.buffer);
        if (note) { take(note[0].length); continue; }
        if (!final && /^\[(?:\^[^\]]*|[ xX]?)$/.test(this.buffer)) break;
        take(1); this.labelDepth++; continue;
      }
      if (char === ']') {
        take(1);
        if (this.labelDepth) { this.labelDepth--; this.mode = 'after-label'; }
        continue;
      }
      if (char === '*' || char === '_' || char === '~') {
        const run = new RegExp(`^\\${char}+`).exec(this.buffer)[0];
        if (run.length === this.buffer.length && !final) break;
        const next = this.buffer[run.length] ?? '';
        if (char === '*' && run.length === 1 && /\d/.test(this.previousNonSpace)) {
          const right = this.buffer.slice(1);
          if (!final && /^\s*$/.test(right)) break;
          if (/^\s*\d/.test(right)) { take(1); emit('乘'); continue; }
        }
        take(run.length);
        // Keep identifiers and arithmetic rather than deleting meaningful symbols.
        if (run.length === 1 && /[\p{L}\p{N}]/u.test(this.previous) && /[\p{L}\p{N}]/u.test(next)) emit(run);
        continue;
      }
      if (char === '#' && /\s/.test(this.previous)) {
        const closing = /^#{1,6}[ \t]*(?=\n|$)/.exec(this.buffer);
        if (closing) {
          if (!final && closing[0].length === this.buffer.length) break;
          take(closing[0].length); continue;
        }
      }
      if (char === '|') { take(1); emit('，'); continue; }
      emit(take(1));
    }
    if (final) { this.buffer = ''; this.mode = 'text'; }
    return output;
  }
}

export function markdownToSpeech(text) {
  return new MarkdownSpeech().push(String(text), true).replace(/[ \t]+/g, ' ').trim();
}
