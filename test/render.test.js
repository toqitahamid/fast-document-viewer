'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRenderer, slugify, headingId } = require('../src/render');

const render = createRenderer({ resolveImage: (s) => 'vscode-resource://x/' + s });

test('smoke: full document renders every feature', () => {
  const h = render('# Title A\n\nText $a^2$ and\n\n$$\\int_0^1 x\\,dx$$\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n![f](fig.png)\n\n```python\nprint(1)\n```\n\n- [x] done\n- [ ] todo\n\n[s](#title-a) <b>x</b> https://a.com\n');
  for (const k of ['id="h-title-a"', 'katex', '<table', 'vscode-resource://x/fig.png', 'hljs', 'task-list']) {
    assert.ok(h.includes(k), 'missing ' + k);
  }
});

test('GFM table', () => {
  const h = render('| a | b |\n|---|---|\n| 1 | 2 |\n');
  assert.match(h, /<table>[\s\S]*<th>a<\/th>[\s\S]*<td>2<\/td>/);
});

test('task list renders checkboxes, checked and unchecked', () => {
  const h = render('- [x] done\n- [ ] todo\n');
  assert.equal((h.match(/type="checkbox"/g) || []).length, 2);
  assert.equal((h.match(/checked=""/g) || []).length, 1);
});

test('KaTeX inline and block', () => {
  assert.match(render('x $a^2$ y'), /<span class="katex">/);
  const b = render('$$\n\\int_0^1 x\\,dx\n$$\n');
  assert.match(b, /katex-display/);
});

test('invalid math does not throw', () => {
  assert.doesNotThrow(() => render('$\\frac{$'));
});

test('highlight.js: known language highlighted, unknown falls back', () => {
  assert.match(render('```python\ndef f(): pass\n```\n'), /<pre class="hljs"><code>[\s\S]*hljs-keyword/);
  const u = render('```nosuchlang\n<b>x</b>\n```\n');
  assert.ok(u.includes('&lt;b&gt;'), 'code must be escaped');
  assert.ok(!u.includes('<b>x</b>'));
});

test('relative image src rewritten; absolute/data/anchor kept', () => {
  assert.ok(render('![a](img/a.png)').includes('src="vscode-resource://x/img/a.png"'));
  for (const s of ['https://e.com/a.png', 'data:image/png;base64,AAAA', 'vscode-webview://q/a.png']) {
    assert.ok(render(`![a](${s})`).includes(`src="${s}"`), s);
  }
});

test('resolveImage returning null keeps src; default renderer keeps src', () => {
  assert.ok(createRenderer({ resolveImage: () => null })('![a](a.png)').includes('src="a.png"'));
  assert.ok(createRenderer()('![a](a.png)').includes('src="a.png"'));
});

test('raw HTML is kept, linkify works', () => {
  const h = render('<b>x</b> and <div class="k">y</div> https://a.com\n');
  assert.ok(h.includes('<b>x</b>'));
  assert.ok(h.includes('<div class="k">y</div>'));
  assert.ok(h.includes('<a href="https://a.com">'));
});

test('heading ids: slug, duplicates get suffix, empty falls back to "section"', () => {
  const h = render('# Hello World\n\n# Hello World\n\n# !!!\n');
  assert.ok(h.includes('id="h-hello-world"'));
  assert.ok(h.includes('id="h-hello-world-1"'));
  assert.ok(h.includes('id="h-section"'));
});

test('slugify', () => {
  assert.equal(slugify('  Hello, World! '), 'hello-world');
  assert.equal(slugify('Ünï cödé 2'), 'ünï-cödé-2');
});

test('heading ids are prefixed so they cannot collide with viewer ids', () => {
  const h = render('# Content\n\n# PDF\n');
  assert.ok(h.includes('id="h-content"') && h.includes('id="h-pdf"'));
  assert.ok(!/id="(content|pdf)"/.test(h));
  assert.equal(headingId('x'), 'h-x');
});

test('raw HTML <img> relative src is resolved; absolute kept; attrs escaped', () => {
  const h = render('<img src="a/b.png" width="10">\n\ntext <img alt="q" src=\'c.png\'> more\n');
  assert.ok(h.includes('src="vscode-resource://x/a/b.png"'));
  assert.ok(h.includes('src="vscode-resource://x/c.png"'));
  for (const s of ['https://e.com/a.png', 'data:image/png;base64,AAAA', 'vscode-webview://q/a.png']) {
    assert.ok(render(`<img src="${s}">`).includes(`src="${s}"`), s);
  }
  const evil = createRenderer({ resolveImage: () => 'x" onerror="alert(1)' })('<img src="a.png">');
  assert.ok(!evil.includes('onerror="alert'), evil);
  assert.ok(render('<p>no image here</p>').includes('<p>no image here</p>'));
});

// ---- Source lines for the inline block editor (createRenderer({ sourceLines: true })) ----
const lined = createRenderer({ sourceLines: true });
const at = (h, tag) => [...h.matchAll(new RegExp(`<${tag}\\b[^>]*data-line-start="(\\d+)" data-line-end="(\\d+)"`, 'g'))].map((m) => [+m[1], +m[2]]);

test('sourceLines: top-level blocks carry their 0-based [start, end) source lines', () => {
  const h = lined('# A\n\npara one\nline two\n\n> q\n> more\n\n---\n');
  assert.ok(h.includes('<h1 id="h-a" data-line-start="0" data-line-end="1">'));
  assert.deepEqual(at(h, 'p'), [[2, 4]], 'the paragraph inside the blockquote has no lines of its own');
  assert.deepEqual(at(h, 'blockquote'), [[5, 7]]);
  assert.deepEqual(at(h, 'hr'), [[8, 9]]);
});

test('sourceLines: lists and every list item, without the trailing blank line', () => {
  const h = lined('- a\n- [ ] b\n  - nested\n\n> q\n\n1. one\n\n2. two\n\nend\n');
  assert.deepEqual(at(h, 'ul'), [[0, 3]]);
  assert.deepEqual(at(h, 'li'), [[0, 1], [1, 3], [2, 3], [6, 7], [8, 9]]);
  assert.deepEqual(at(h, 'ol'), [[6, 9]]);
  assert.deepEqual(at(h, 'blockquote'), [[4, 5]]);
});

test('sourceLines: fences, math, code, tables carry lines on their outer tag', () => {
  const h = lined('```python\nx = 1\n```\n\n```\nplain\n```\n\n```math\nz\n```\n\n$$\na\n$$\n\n$$b$$\n\n    code\n\n| a | b |\n|---|---|\n| 1 | 2 |\n');
  assert.match(h, /<pre data-line-start="0" data-line-end="3" class="hljs">/);
  assert.match(h, /<pre data-line-start="4" data-line-end="7"><code>plain/);
  assert.match(h, /<pre data-line-start="8" data-line-end="11"><code class="language-math">/);
  assert.match(h, /<p data-line-start="12" data-line-end="15" class="katex-block">/);
  assert.match(h, /<p data-line-start="16" data-line-end="17" class="katex-block">/);
  assert.match(h, /<pre data-line-start="18" data-line-end="19"><code>code/);
  assert.match(h, /<table data-line-start="20" data-line-end="23">/);
  assert.ok(!/<code[^>]*data-line/.test(h), 'no duplicate attributes on <code>');
});

test('sourceLines: raw HTML blocks are left alone (not editable)', () => {
  const h = lined('<div class="k">y</div>\n\npara\n');
  assert.ok(h.includes('<div class="k">y</div>'));
  assert.deepEqual(at(h, 'p'), [[2, 3]]);
});

test('sourceLines: line numbers are those of the original file (front matter, CRLF)', () => {
  assert.deepEqual(at(lined('---\ntitle: x\n---\n\n# H\n'), 'h1'), [[4, 5]]);
  const crlf = lined('a\r\n\r\n# H\r\n\r\nb\r\n');
  assert.deepEqual(at(crlf, 'p'), [[0, 1], [4, 5]]);
  assert.deepEqual(at(crlf, 'h1'), [[2, 3]]);
});

test('sourceLines is off by default', () => {
  assert.ok(!render('# A\n\n- x\n\n```js\n1\n```\n').includes('data-line'));
});
