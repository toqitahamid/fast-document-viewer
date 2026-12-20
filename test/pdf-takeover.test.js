'use strict';
// PDF takeover in FollowPanel: early returns are logged, a dropped load retries once,
// a hung load stops blocking, and a PDF opened as an editor routes to the viewer.
const test = require('node:test');
const assert = require('node:assert/strict');
const { install } = require('./helpers/vscode-stub');

const vscode = install();
class TabInputText { constructor(uri) { this.uri = uri; } }
const logs = [];
const cfg = { 'pdf.enabled': true, 'followPanel.replaceTextTab': true, 'followPanel.autoOpen': true };
const closed = []; // tabs passed to tabGroups.close
const groups = { activeTabGroup: undefined, all: [], close: async (tabs) => { closed.push(...tabs); return true; } };
Object.assign(vscode, { TabInputText });
Object.assign(vscode.window, { tabGroups: groups, createOutputChannel: () => ({ appendLine: (l) => logs.push(l) }) });
Object.assign(vscode.workspace, { getConfiguration: () => ({ get: (k) => cfg[k] }), workspaceFolders: [] });

const { Manager } = require('../extension');

const PDF = vscode.Uri.file('/docs/paper.pdf');
const MD = vscode.Uri.file('/docs/notes.md');
const ctx = { extensionUri: vscode.Uri.file('/ext'), subscriptions: [] };
const tick = () => new Promise((r) => setImmediate(r));

// Make `uri` the active text tab of column 1.
function activate(uri) {
  const tab = { input: new TabInputText(uri), isDirty: false };
  groups.activeTabGroup = { viewColumn: 1, activeTab: tab, tabs: [tab] };
  groups.all = [groups.activeTabGroup];
}

// A follow panel with a live fake webview; `reads` counts file reads, `onRead` runs during each read.
function setup(onRead) {
  logs.length = 0;
  closed.length = 0;
  const F = new Manager(ctx).list[0];
  F.panel = { active: false, viewColumn: 1, title: '', reveal() {},
    webview: { options: { localResourceRoots: [vscode.Uri.file('/ext/media')] }, postMessage: async () => true } };
  const state = { reads: 0 };
  vscode.workspace.fs.stat = async () => ({ size: 1000 });
  vscode.workspace.fs.readFile = async () => { state.reads++; if (onRead) onRead(F, state.reads); return new Uint8Array(1000); };
  activate(PDF);
  return { F, state };
}
const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
const has = (re) => logs.some((l) => re.test(l));

test('a load dropped as stale retries once while the PDF text tab is still active', async () => {
  const { F, state } = setup((F, n) => { if (n === 1) F.begin(); }); // another show starts during the first read
  await F.showPdf(PDF, 1);
  await settle();
  assert.equal(state.reads, 2);
  assert.ok(has(/pdf paper\.pdf: dropped after read .*retrying once/));
  assert.equal(F.current && F.current.uri, PDF);
  assert.equal(F.pdfBusy.size, 0);
});

test('the retry never loops', async () => {
  const { F, state } = setup((F) => F.begin()); // every read goes stale
  await F.showPdf(PDF, 1);
  await settle();
  assert.equal(state.reads, 2);
  assert.ok(has(/dropped after read \(a newer show started\)$/), 'the retry is dropped without another retry');
});

test('no retry when the user switched to another tab', async () => {
  const { F, state } = setup((F, n) => { if (n === 1) { activate(MD); F.begin(); } });
  await F.showPdf(PDF, 1);
  await settle();
  assert.equal(state.reads, 1);
  assert.ok(has(/dropped after read \(a newer show started\)$/));
});

test('busy guard: a fresh load blocks and logs, one older than 20 s expires', async () => {
  const { F, state } = setup();
  F.pdfBusy.set(PDF.toString(), { at: Date.now() });
  await F.showPdf(PDF, 1);
  assert.equal(state.reads, 0);
  assert.ok(has(/pdf paper\.pdf: already loading, ignored/));
  F.pdfBusy.set(PDF.toString(), { at: Date.now() - 21000 });
  await F.showPdf(PDF, 1);
  assert.equal(state.reads, 1);
  assert.ok(has(/previous load stuck for 21 s, starting again/));
  assert.equal(F.pdfBusy.size, 0);
});

test('a duplicate event within 1.5 s is skipped while the panel shows the PDF', async () => {
  const { F, state } = setup();
  await F.showPdf(PDF, 1);
  activate(MD); // the panel is in front; the tab event is a late echo
  await F.showPdf(PDF, 1);
  assert.equal(state.reads, 1);
  assert.ok(has(/pdf paper\.pdf: shown \d+ ms ago, duplicate event skipped/));
});

test('a text tab reopened within 1.5 s (double-click) is closed again without a re-read', async () => {
  const { F, state } = setup();
  await F.showPdf(PDF, 1);
  closed.length = 0;
  activate(PDF);
  const tab = groups.activeTabGroup.activeTab;
  await F.showPdf(PDF, 1);
  assert.equal(state.reads, 1);
  assert.deepEqual(closed, [tab]);
  assert.ok(has(/pdf paper\.pdf: duplicate event, closing reopened text tab/));
});

test('switching back to a PDF within 1.5 s after another file was shown loads it again', async () => {
  const { F, state } = setup();
  await F.showPdf(PDF, 1);
  F.current = { kind: 'md', uri: MD };
  activate(PDF);
  await F.showPdf(PDF, 1);
  assert.equal(state.reads, 2);
  assert.equal(F.current.uri, PDF);
});

test('a PDF opened as a text editor routes to the viewer; with the tab event too it loads once', async () => {
  const { F, state } = setup();
  F.onEditorChange({ document: { uri: PDF }, viewColumn: 1 }); // the tab event was missed
  await settle();
  assert.equal(state.reads, 1);
  assert.equal(F.current && F.current.uri, PDF);
  F.onEditorChange({ document: { uri: PDF }, viewColumn: 1 });
  F.checkTabs(); // late tab event
  await settle();
  assert.equal(state.reads, 1);
});

test('with the PDF viewer off, checkTabs names the setting once per file', async () => {
  const { F, state } = setup();
  cfg['pdf.enabled'] = false;
  try {
    F.checkTabs();
    F.checkTabs();
    F.onEditorChange({ document: { uri: PDF }, viewColumn: 1 });
    await settle();
    assert.equal(state.reads, 0);
    assert.equal(logs.filter((l) => /pdf paper\.pdf: not taken over, the PDF viewer is off \(fastDocViewer\.pdf\.enabled is off\)/.test(l)).length, 1);
  } finally { cfg['pdf.enabled'] = true; }
});
