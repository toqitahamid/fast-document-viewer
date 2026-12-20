'use strict';
// Find in PDF: the pure text helpers of media/main.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('../media/main.js');

const it = (str, hasEOL) => ({ str, hasEOL: !!hasEOL });
// All matches of query in items, as [[{ item, from, to }, ...], ...].
function find(items, query) {
  const idx = v.searchIndex(items);
  const q = v.searchQuery(query);
  return v.findAll(idx.text, q).map((a) => v.hitRanges(idx, a, q.length));
}

test('case-insensitive match inside one item', () => {
  const idx = v.searchIndex([it('Hello World')]);
  assert.deepEqual(v.findAll(idx.text, v.searchQuery('WORLD')), [6]);
  assert.deepEqual(find([it('Hello World')], 'WORLD'), [[{ item: 0, from: 6, to: 11 }]]);
});

test('a match can span two items', () => {
  assert.deepEqual(find([it('deep lea'), it('rning')], 'learning'), [[{ item: 0, from: 5, to: 8 }, { item: 1, from: 0, to: 5 }]]);
});

test('a line end counts as a space and maps to no item', () => {
  assert.deepEqual(find([it('end of', true), it('line')], 'of line'), [[{ item: 0, from: 4, to: 6 }, { item: 1, from: 0, to: 4 }]]);
});

test('a word hyphenated at a line end matches the whole word', () => {
  assert.deepEqual(find([it('diffi-', true), it('culty')], 'difficulty'), [[{ item: 0, from: 0, to: 5 }, { item: 1, from: 0, to: 5 }]]);
});

test('a compound broken at its hyphen matches with or without the hyphen', () => {
  const items = [it('self-', true), it('supervised')];
  assert.equal(find(items, 'self-supervised').length, 1);
  assert.equal(find(items, 'selfsupervised').length, 1);
  assert.equal(find([it('a self-supervised model')], 'self-supervised').length, 1);
});

test('a hyphen that is not between letters is kept', () => {
  assert.equal(find([it('x - 1')], '- 1').length, 1);
  assert.equal(find([it('value -1 here')], '-1').length, 1);
  assert.equal(find([it('value 1 here')], '-1').length, 0);
});

test('soft hyphens are ignored', () => {
  assert.equal(find([it('hy\u00adphen')], 'hyphen').length, 1);
});

test('whitespace runs and nbsp collapse, in the text and the query', () => {
  assert.equal(find([it('a\u00a0\t  b')], 'a b').length, 1);
  assert.equal(find([it('a b')], '  a   b ').length, 1);
});

test('characters that grow when lower-cased do not shift later offsets', () => {
  assert.deepEqual(find([it('\u0130x foo')], 'foo'), [[{ item: 0, from: 3, to: 6 }]]);
});

test('ligatures fold (NFKC)', () => {
  assert.equal(find([it('\ufb01nd')], 'find').length, 1);
});

test('an empty or blank query finds nothing', () => {
  assert.equal(v.searchQuery(''), '');
  assert.equal(v.searchQuery('  \t '), '');
  assert.deepEqual(v.findAll('abc', ''), []);
});

test('regex metacharacters are literal', () => {
  assert.equal(find([it('a.b (x)')], 'a.b').length, 1);
  assert.equal(find([it('a.b (x)')], '(x)').length, 1);
  assert.equal(find([it('axb')], 'a.b').length, 0);
});

test('matches do not overlap and are capped', () => {
  assert.deepEqual(v.findAll('aaa', 'aa'), [0]);
  assert.deepEqual(v.findAll('aaaa', 'aa'), [0, 2]);
  assert.equal(v.findAll('a'.repeat(20), 'a', 5).length, 5);
  assert.equal(v.findAll('a'.repeat(v.MAX_HITS + 5), 'a').length, v.MAX_HITS);
});

test('empty items keep item indexes aligned with the text layer spans', () => {
  assert.deepEqual(find([it('foo'), it('', true), it('bar')], 'bar'), [[{ item: 2, from: 0, to: 3 }]]);
});

test('splitHits cuts a span into plain and highlighted pieces', () => {
  assert.deepEqual(v.splitHits('abcdef', [{ from: 4, to: 5, cur: true }, { from: 1, to: 3 }]), [
    { text: 'a', cls: '' }, { text: 'bc', cls: 'fdv-hl' }, { text: 'd', cls: '' }, { text: 'e', cls: 'fdv-hl cur' }, { text: 'f', cls: '' },
  ]);
  assert.deepEqual(v.splitHits('abc', [{ from: 1, to: 9 }, { from: 2, to: 3 }]), [{ text: 'a', cls: '' }, { text: 'bc', cls: 'fdv-hl' }]);
  assert.deepEqual(v.splitHits('abc', []), [{ text: 'abc', cls: '' }]);
});

test('stepHit wraps both ways', () => {
  assert.equal(v.stepHit(0, -1, 1), -1);
  assert.equal(v.stepHit(3, 2, 1), 0);
  assert.equal(v.stepHit(3, 0, -1), 2);
  assert.equal(v.stepHit(3, -1, 1), 0);
  assert.equal(v.stepHit(3, -1, -1), 2);
  assert.equal(v.stepHit(3, 1, 1), 2);
});

test('firstHitFrom starts at the current page and wraps', () => {
  const hits = [{ page: 1 }, { page: 4 }];
  assert.equal(v.firstHitFrom(hits, 3), 1);
  assert.equal(v.firstHitFrom(hits, 0), 0);
  assert.equal(v.firstHitFrom(hits, 9), 0);
  assert.equal(v.firstHitFrom([], 0), -1);
});

test('every webview has the find widget, including the Markdown custom editor', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'extension.js'), 'utf8');
  const line = src.split('\n').find((l) => l.includes('registerCustomEditorProvider('));
  assert.match(line, /webviewOptions: \{[^}]*enableFindWidget: true/);
  assert.equal((src.match(/createWebviewPanel\(/g) || []).length, (src.match(/enableFindWidget: true/g) || []).length - 1);
});
