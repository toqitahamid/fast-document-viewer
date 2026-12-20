'use strict';
// Find in Markdown and LaTeX previews: the pure text-node helpers of media/main.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('../media/main.js');

const nodes = (...strs) => strs.map((str) => ({ str, br: false }));

test('a match spanning several text nodes maps back to a range in each', () => {
  // "Deep <em>lea</em>rning": three text nodes in one paragraph.
  assert.deepEqual(v.findInTexts(nodes('Deep ', 'lea', 'rning'), 'learning'),
    [[{ item: 1, from: 0, to: 3 }, { item: 2, from: 0, to: 5 }]]);
  assert.deepEqual(v.findInTexts(nodes('a', 'b', 'c', 'd'), 'abcd'),
    [[{ item: 0, from: 0, to: 1 }, { item: 1, from: 0, to: 1 }, { item: 2, from: 0, to: 1 }, { item: 3, from: 0, to: 1 }]]);
});

test('whitespace runs collapse to one space, also across nodes', () => {
  assert.deepEqual(v.findInTexts(nodes('foo  ', '\n  bar'), 'foo bar'),
    [[{ item: 0, from: 0, to: 4 }, { item: 1, from: 3, to: 6 }]]);
  assert.deepEqual(v.findInTexts(nodes('foo\n\tbar'), 'foo   bar'), [[{ item: 0, from: 0, to: 8 }]]);
});

test('a block boundary counts as a space, so words of two blocks never run together', () => {
  const parts = [{ str: 'first', br: false }, { str: 'second', br: true }];
  assert.deepEqual(v.findInTexts(parts, 'firstsecond'), []);
  assert.deepEqual(v.findInTexts(parts, 'first second'), [[{ item: 0, from: 0, to: 5 }, { item: 1, from: 0, to: 6 }]]);
  assert.equal(v.textsIndex(parts).text, 'first second');
});

test('search is case-insensitive', () => {
  assert.deepEqual(v.findInTexts(nodes('Hello World'), 'WORLD'), [[{ item: 0, from: 6, to: 11 }]]);
  assert.deepEqual(v.findInTexts(nodes('HELLO'), 'hello'), [[{ item: 0, from: 0, to: 5 }]]);
});

test('no match, empty query and empty page give no hits', () => {
  assert.deepEqual(v.findInTexts(nodes('Hello'), 'xyz'), []);
  assert.deepEqual(v.findInTexts(nodes('Hello'), '   '), []);
  assert.deepEqual(v.findInTexts([], 'a'), []);
  assert.deepEqual(v.findInTexts(nodes(''), 'a'), []);
});

test('every match is found, without overlap, in document order', () => {
  const hits = v.findInTexts(nodes('aa', 'aa a'), 'aa');
  assert.deepEqual(hits, [[{ item: 0, from: 0, to: 2 }], [{ item: 1, from: 0, to: 2 }]]);
});

test('the number of matches is capped', () => {
  const many = nodes('ab '.repeat(50));
  assert.equal(v.findInTexts(many, 'ab', 7).length, 7);
  assert.equal(v.findInTexts(many, 'ab').length, 50);
  const idx = v.textsIndex(nodes('x'.repeat(v.MAX_HITS + 5)));
  assert.equal(v.textHits(idx, 'x').length, v.MAX_HITS);
});

test('textHits searches one index again and again (the page is indexed once)', () => {
  const idx = v.textsIndex(nodes('Fast ', 'Document', ' Viewer'));
  assert.deepEqual(v.textHits(idx, v.searchQuery('document viewer')), [[{ item: 1, from: 0, to: 8 }, { item: 2, from: 0, to: 7 }]]);
  assert.deepEqual(v.textHits(idx, v.searchQuery('FAST')), [[{ item: 0, from: 0, to: 4 }]]);
});

test('the highlight names main.js paints are styled in paper.css', () => {
  const fs = require('fs');
  const path = require('path');
  const js = fs.readFileSync(path.join(__dirname, '..', 'media', 'main.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'paper.css'), 'utf8');
  for (const name of ['fdv-find', 'fdv-find-cur']) {
    assert.ok(js.includes(`CSS.highlights.set('${name}'`), name + ' painted');
    assert.ok(css.includes(`::highlight(${name})`), name + ' styled');
  }
});

test('zero-width spaces (KaTeX puts one in each subscript) do not break a match', () => {
  // x_i rendered by KaTeX: "x", then the subscript "i" next to a zero-width-space strut.
  assert.deepEqual(v.findInTexts(nodes('x', 'i', '\u200b'), 'xi'), [[{ item: 0, from: 0, to: 1 }, { item: 1, from: 0, to: 1 }]]);
  assert.deepEqual(v.findInTexts(nodes('a\u200bb'), 'ab'), [[{ item: 0, from: 0, to: 3 }]]);
});
