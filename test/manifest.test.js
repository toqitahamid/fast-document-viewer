'use strict';
// Contributions in package.json that the code relies on.
const test = require('node:test');
const assert = require('node:assert/strict');
const pkg = require('../package.json');

test('"Edit as Text" title-bar button: hidden for Markdown in the follow panel, kept for LaTeX and HTML', () => {
  const entries = pkg.contributes.menus['editor/title'].filter((m) => m.command === 'fastDocViewer.openAsText');
  assert.equal(entries.length, 1);
  const when = entries[0].when;
  assert.match(when, /activeWebviewPanelId == 'fastDocViewer\.html'/);
  assert.match(when, /activeWebviewPanelId == 'fastDocViewer\.follow' && fastDocViewer\.panelKind != 'md'/);
});

test('"Edit as Text" stays a command in the Command Palette', () => {
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'fastDocViewer.openAsText'));
  const palette = (pkg.contributes.menus.commandPalette || []).filter((m) => m.command === 'fastDocViewer.openAsText');
  for (const m of palette) assert.ok(!m.when || !/false/.test(m.when), 'not hidden from the palette');
});

test('npm run check covers src/blockedit.js', () => {
  assert.match(pkg.scripts.check, /node --check src\/blockedit\.js/);
});
