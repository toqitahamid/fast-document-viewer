'use strict';
// Pure helpers for the inline Markdown block editor (media/main.js). No vscode here, so tests run in plain node.
// Lines are 0-based. A block is the line range [start, end) of the source.

const MAX_EDIT_CHARS = 5 * 1024 * 1024; // a single edited block; larger messages are dropped

const isBlank = (s) => typeof s !== 'string' || /^[ \t]*$/.test(s);

// End of a block without its trailing blank lines (markdown-it lists include them). Keeps at least one line.
function trimBlankTail(lines, start, end) {
  let e = Math.min(end, lines.length);
  while (e > start + 1 && isBlank(lines[e - 1])) e--;
  return e;
}

const isLineNo = (n) => Number.isInteger(n) && n >= 0;

// Is [start, end) a valid block range of a document with `lineCount` lines?
function validRange(start, end, lineCount) {
  return isLineNo(start) && isLineNo(end) && start < end && end <= lineCount;
}

// Split document text into lines the way VS Code counts them (\r\n, \n or a lone \r).
const splitLines = (text) => String(text).split(/\r\n|\n|\r/);

/**
 * planBlockEdit(lines, start, end, orig, text, eol)
 * lines: the document now, split into lines. orig: the block text the editor opened with ('\n' joined).
 * text: the edited block. eol: '\n' or '\r\n' (the document's line ending).
 * Returns { error: 'range' | 'stale' }, { noop: true }, or { range: [sl, sc, el, ec], insert }:
 * replace that range (line/character positions) with `insert`.
 */
function planBlockEdit(lines, start, end, orig, text, eol) {
  if (!Array.isArray(lines) || typeof orig !== 'string' || typeof text !== 'string') return { error: 'range' };
  if (!validRange(start, end, lines.length)) return { error: 'range' };
  const nl = eol === '\r\n' ? '\r\n' : '\n';
  const cur = lines.slice(start, end).join('\n');
  // The lines must still be the ones the user saw; anything else means the file changed meanwhile.
  if (cur !== orig.replace(/\r\n?/g, '\n')) return { error: 'stale' };
  // Trailing newlines in the textarea are invisible: the blank line after the block is outside the range.
  const next = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (next === cur) return { noop: true };
  const out = (s) => s.replace(/\n/g, nl);
  if (end < lines.length) {
    // Whole lines, with their line breaks. An emptied block removes its lines entirely.
    return { range: [start, 0, end, 0], insert: next ? out(next) + nl : '' };
  }
  // The block ends on the last line, which has no line break after it.
  const last = lines[end - 1].length;
  if (!next && start > 0) return { range: [start - 1, lines[start - 1].length, end - 1, last], insert: '' };
  return { range: [start, 0, end - 1, last], insert: out(next) };
}

// Apply a plan to a string (tests, and a model of what the WorkspaceEdit does).
function applyPlan(text, plan) {
  const lines = splitLines(text);
  const breaks = [];
  const re = /\r\n|\n|\r/g;
  let m;
  while ((m = re.exec(text))) breaks.push(m.index + m[0].length);
  const off = (line, ch) => (line === 0 ? 0 : breaks[line - 1]) + Math.min(ch, lines[line].length);
  const [sl, sc, el, ec] = plan.range;
  return text.slice(0, off(sl, sc)) + plan.insert + text.slice(off(el, ec));
}

// Does a file read from disk match the open document the view was rendered from? Then there is nothing to reload.
function diskMatchesOpen(open, diskText) {
  return !!open && !open.isDirty && typeof diskText === 'string' && open.getText() === diskText.replace(/^\uFEFF/, '');
}

module.exports = { trimBlankTail, validRange, splitLines, planBlockEdit, applyPlan, diskMatchesOpen, MAX_EDIT_CHARS };
