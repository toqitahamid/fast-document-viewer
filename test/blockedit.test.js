'use strict';
// Inline Markdown block editor: line ranges and the edit plan (src/blockedit.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const BE = require('../src/blockedit');

// Edit lines [start, end) of `text` from `orig` to `next`, the way the extension does.
function edit(text, start, end, orig, next, eol) {
  const plan = BE.planBlockEdit(BE.splitLines(text), start, end, orig, next, eol || '\n');
  return plan.range ? BE.applyPlan(text, plan) : plan;
}

test('trimBlankTail drops trailing blank and whitespace-only lines, keeps at least one line', () => {
  const lines = ['- a', '- b', '', '  ', '> q'];
  assert.equal(BE.trimBlankTail(lines, 0, 4), 2);
  assert.equal(BE.trimBlankTail(lines, 0, 2), 2);
  assert.equal(BE.trimBlankTail(['', ''], 0, 2), 1);
  assert.equal(BE.trimBlankTail(['a'], 0, 9), 1, 'clamped to the line count');
});

test('splitLines counts \\r\\n, \\n and a lone \\r like VS Code', () => {
  assert.deepEqual(BE.splitLines('a\r\nb\nc\rd'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(BE.splitLines('a\n'), ['a', '']);
});

test('replace a middle paragraph, other lines untouched', () => {
  assert.equal(edit('# A\n\npara\n\ntail', 2, 3, 'para', 'new\ntext'), '# A\n\nnew\ntext\n\ntail');
});

test('multi-line block, one line becomes three and back', () => {
  const t = 'x\n\n- a\n- b\n\ny\n';
  const out = edit(t, 2, 4, '- a\n- b', '- a\n- b\n- c');
  assert.equal(out, 'x\n\n- a\n- b\n- c\n\ny\n');
  assert.equal(edit(out, 2, 5, '- a\n- b\n- c', '- a'), 'x\n\n- a\n\ny\n');
});

test('CRLF document: new line breaks are written as \\r\\n', () => {
  const t = '# A\r\n\r\npara\r\n\r\ntail\r\n';
  assert.equal(edit(t, 2, 3, 'para', 'one\ntwo', '\r\n'), '# A\r\n\r\none\r\ntwo\r\n\r\ntail\r\n');
  // A textarea value with \r\n is normalized too.
  assert.equal(edit(t, 2, 3, 'para', 'one\r\ntwo', '\r\n'), '# A\r\n\r\none\r\ntwo\r\n\r\ntail\r\n');
});

test('block on the last line without a final newline', () => {
  assert.equal(edit('a\n\nlast', 2, 3, 'last', 'LAST\nmore'), 'a\n\nLAST\nmore');
  const p = BE.planBlockEdit(['a', '', 'last'], 2, 3, 'last', 'x', '\n');
  assert.deepEqual(p.range, [2, 0, 2, 4]);
  assert.equal(p.insert, 'x');
});

test('trailing newlines in the textarea are dropped, so the blank line after the block stays single', () => {
  assert.equal(edit('a\n\nb\n\nc', 2, 3, 'b', 'B\n\n\n'), 'a\n\nB\n\nc');
});

test('an emptied block deletes its lines', () => {
  assert.equal(edit('a\n\nb\nb2\n\nc', 2, 4, 'b\nb2', ''), 'a\n\n\nc');
  assert.equal(edit('a\n\nb', 2, 3, 'b', ''), 'a\n', 'at the end, the line break before it goes too');
  assert.equal(edit('only', 0, 1, 'only', ''), '');
});

test('stale: the lines no longer hold what the editor opened with', () => {
  assert.deepEqual(edit('a\n\nchanged\n', 2, 3, 'b', 'x'), { error: 'stale' });
  assert.deepEqual(edit('inserted\na\n\nb\n', 2, 3, 'b', 'x'), { error: 'stale' });
  // The same block in a CRLF file still matches (orig is '\n'-joined).
  assert.ok(BE.planBlockEdit(BE.splitLines('p\r\nq\r\n'), 0, 2, 'p\nq', 'z', '\r\n').range);
});

test('no change, or only trailing newlines, is a no-op', () => {
  assert.deepEqual(edit('a\n\nb\n', 2, 3, 'b', 'b'), { noop: true });
  assert.deepEqual(edit('a\n\nb\n', 2, 3, 'b', 'b\n\n'), { noop: true });
});

test('bad ranges and inputs are rejected', () => {
  const L = ['a', 'b'];
  for (const [s, e] of [[-1, 1], [1, 1], [2, 1], [0, 3], [0.5, 1], ['0', '1'], [null, 1], [0, NaN]]) {
    assert.deepEqual(BE.planBlockEdit(L, s, e, 'a', 'x', '\n'), { error: 'range' }, `${s}-${e}`);
  }
  assert.deepEqual(BE.planBlockEdit(L, 0, 1, 1, 'x', '\n'), { error: 'range' });
  assert.deepEqual(BE.planBlockEdit(L, 0, 1, 'a', { x: 1 }, '\n'), { error: 'range' });
  assert.deepEqual(BE.planBlockEdit('a\nb', 0, 1, 'a', 'x', '\n'), { error: 'range' });
  assert.ok(BE.validRange(0, 2, 2));
  assert.ok(!BE.validRange(0, 3, 2));
});

test('diskMatchesOpen: only a clean open document with the same text', () => {
  const doc = (text, isDirty) => ({ isDirty: !!isDirty, getText: () => text });
  assert.ok(BE.diskMatchesOpen(doc('a\n'), 'a\n'));
  assert.ok(BE.diskMatchesOpen(doc('a\n'), '\uFEFFa\n'), 'a BOM on disk is not a change');
  assert.ok(!BE.diskMatchesOpen(doc('a\n'), 'b\n'));
  assert.ok(!BE.diskMatchesOpen(doc('a\n', true), 'a\n'));
  assert.ok(!BE.diskMatchesOpen(undefined, 'a\n'));
});
