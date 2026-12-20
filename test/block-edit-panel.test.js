'use strict';
// Inline block editor, extension side: the follow panel answers editStart, applies editBlock through a
// WorkspaceEdit, saves, and refuses unknown files and stale edits.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { install } = require('./helpers/vscode-stub');
const BE = require('../src/blockedit');

const vscode = install();
const logs = [];
const warnings = [];
let opened = 0;
const docs = new Map(); // uri string -> fake TextDocument

class Range { constructor(sl, sc, el, ec) { Object.assign(this, { sl, sc, el, ec }); } }
class WorkspaceEdit {
  constructor() { this.ops = []; }
  replace(uri, range, text) { this.ops.push({ uri, range, text }); }
}
const cfg = { 'followPanel.replaceTextTab': true, 'followPanel.autoOpen': true };
Object.assign(vscode, { Range, WorkspaceEdit, EndOfLine: { LF: 1, CRLF: 2 }, ViewColumn: { Beside: -2, Active: -1 },
  commands: { executeCommand: async () => undefined } });
Object.assign(vscode.window, {
  tabGroups: { all: [], close: async () => true },
  createOutputChannel: () => ({ appendLine: (l) => logs.push(l) }),
  showWarningMessage: async (msg) => { warnings.push(msg); return undefined; },
});
Object.assign(vscode.workspace, {
  getConfiguration: () => ({ get: (k) => cfg[k] }),
  workspaceFolders: [],
  textDocuments: [],
  openTextDocument: async (uri) => { opened++; return docs.get(uri.toString()); },
  applyEdit: async (edit) => {
    for (const op of edit.ops) {
      const d = docs.get(op.uri.toString());
      const r = op.range;
      d.text = BE.applyPlan(d.text, { range: [r.sl, r.sc, r.el, r.ec], insert: op.text });
      d.isDirty = true;
      d.version++;
    }
    return true;
  },
});

const { Manager, Provider } = require('../extension');

function fakeDoc(p, text) {
  const d = { uri: vscode.Uri.file(p), text, version: 1, isDirty: false, saves: 0, eol: /\r\n/.test(text) ? 2 : 1,
    getText() { return this.text; }, async save() { this.saves++; this.isDirty = false; return true; } };
  docs.set(d.uri.toString(), d);
  return d;
}

// A follow panel opened on `doc`, with a fake webview that records posts.
function setup(doc) {
  logs.length = 0; warnings.length = 0; opened = 0;
  const posts = [];
  let onMsg;
  const panel = { active: true, viewColumn: 1, title: '', reveal() {}, onDidDispose() {}, onDidChangeViewState() {},
    webview: { options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u) => u,
      postMessage: async (m) => { posts.push(m); return true; }, onDidReceiveMessage: (fn) => { onMsg = fn; } } };
  vscode.window.createWebviewPanel = () => panel;
  const ext = vscode.Uri.file(path.join(__dirname, '..'));
  // The roots the panel would have for this file, so show() does not wait for a webview reload.
  panel.webview.options.localResourceRoots = [vscode.Uri.joinPath(ext, 'media'), vscode.Uri.joinPath(doc.uri, '..')];
  const F = new Manager({ extensionUri: ext, subscriptions: [] }).list[0];
  F.open(doc, false, 1);
  return { F, panel, posts, send: (m) => onMsg(m) };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const sources = (posts) => posts.filter((m) => m.type === 'editSource');
const renders = (posts) => posts.filter((m) => m.type === 'render');

test('the first page is a Markdown page the editor may change', () => {
  const doc = fakeDoc('/w/a.md', '# A\n\npara\n');
  const { panel } = setup(doc);
  assert.match(panel.webview.html, /data-kind="md" data-editable="1"/);
  assert.match(panel.webview.html, /<p data-line-start="2" data-line-end="3">/);
});

test('editStart: the block source is read from the document, without trailing blank lines', async () => {
  const doc = fakeDoc('/w/b.md', '- a\n- b\n\nend\n');
  const { posts, send } = setup(doc);
  send({ type: 'editStart', req: 7, key: doc.uri.toString(), start: 0, end: 3 });
  await settle();
  assert.deepEqual(sources(posts), [{ type: 'editSource', req: 7, key: doc.uri.toString(), start: 0, end: 2, text: '- a\n- b' }]);
  send({ type: 'editStart', req: 8, key: doc.uri.toString(), start: 0, end: 99 });
  await settle();
  assert.equal(sources(posts)[1].error, 'range');
});

test('editBlock: applied, shown at once and saved once', async () => {
  const doc = fakeDoc('/w/c.md', '# A\n\npara\n\ntail\n');
  const { posts, send } = setup(doc);
  send({ type: 'editBlock', key: doc.uri.toString(), start: 2, end: 3, orig: 'para', text: 'new **text**' });
  await settle();
  assert.equal(doc.text, '# A\n\nnew **text**\n\ntail\n');
  assert.equal(doc.saves, 1);
  const r = renders(posts).pop();
  assert.ok(r && r.kind === 'md' && r.editable && r.html.includes('<strong>text</strong>'));
  assert.deepEqual(warnings, []);
});

test('CRLF file: the edit keeps \\r\\n line endings', async () => {
  const doc = fakeDoc('/w/crlf.md', 'a\r\n\r\nb\r\n');
  const { send } = setup(doc);
  send({ type: 'editBlock', key: doc.uri.toString(), start: 2, end: 3, orig: 'b', text: 'b1\nb2' });
  await settle();
  assert.equal(doc.text, 'a\r\n\r\nb1\r\nb2\r\n');
});

test('a file with other unsaved edits gets the edit but is not saved', async () => {
  const doc = fakeDoc('/w/d.md', 'x\n');
  doc.isDirty = true;
  const { send } = setup(doc);
  send({ type: 'editBlock', key: doc.uri.toString(), start: 0, end: 1, orig: 'x', text: 'y' });
  await settle();
  assert.equal(doc.text, 'y\n');
  assert.equal(doc.saves, 0);
});

test('stale edit: nothing written, the user is told and can copy the text', async () => {
  const doc = fakeDoc('/w/e.md', 'a\n\nchanged meanwhile\n');
  const { send } = setup(doc);
  send({ type: 'editBlock', key: doc.uri.toString(), start: 2, end: 3, orig: 'old text', text: 'mine' });
  await settle();
  assert.equal(doc.text, 'a\n\nchanged meanwhile\n');
  assert.equal(doc.saves, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /changed while you were editing/);
});

test('a key this panel did not show as Markdown is ignored (the webview never names a file)', async () => {
  const doc = fakeDoc('/w/f.md', 'a\n');
  const other = fakeDoc('/w/other.md', 'secret\n');
  const tex = fakeDoc('/w/g.tex', 'x\n');
  const { send } = setup(doc);
  for (const key of [other.uri.toString(), tex.uri.toString(), 'file:///etc/passwd', 42]) {
    send({ type: 'editBlock', key, start: 0, end: 1, orig: 'secret', text: 'pwned' });
    send({ type: 'editStart', req: 1, key, start: 0, end: 1 });
  }
  await settle();
  assert.equal(opened, 0);
  assert.equal(other.text, 'secret\n');
});

test('oversized or malformed edits are dropped', async () => {
  const doc = fakeDoc('/w/h.md', 'a\n');
  const { send } = setup(doc);
  send({ type: 'editBlock', key: doc.uri.toString(), start: 0, end: 1, orig: 'a', text: 'x'.repeat(BE.MAX_EDIT_CHARS + 1) });
  send({ type: 'editBlock', key: doc.uri.toString(), start: 0, end: 1, orig: 'a', text: { toString: () => 'x' } });
  send({ type: 'editStart', req: 'x', key: doc.uri.toString(), start: 0, end: 1 });
  await settle();
  assert.equal(doc.text, 'a\n');
  assert.equal(opened, 0);
});

test('after our own save, the disk poll does not render the same Markdown again', async () => {
  const doc = fakeDoc('/w/poll.md', 'a\n');
  const { F, posts } = setup(doc);
  vscode.workspace.textDocuments = [doc];
  vscode.workspace.fs.readFile = async () => Buffer.from('a\n');
  try {
    const before = renders(posts).length;
    assert.equal(await F.reloadFile({ own: 'panel', uri: doc.uri, kind: 'md' }), 'done');
    await settle();
    assert.equal(renders(posts).length, before);
    vscode.workspace.fs.readFile = async () => Buffer.from('changed by another program\n');
    await F.reloadFile({ own: 'panel', uri: doc.uri, kind: 'md' });
    await settle();
    assert.equal(renders(posts).length, before + 1, 'a real change on disk still reloads');
  } finally { vscode.workspace.textDocuments = []; }
});

test('custom editor (Provider): has the "Edit as text" button, and block edits work there too', async () => {
  const doc = fakeDoc('/w/tab.md', 'one\n\ntwo\n');
  logs.length = 0; warnings.length = 0;
  const posts = [];
  let onMsg;
  const panel = { onDidDispose() {}, webview: { options: {}, html: '', cspSource: 'vscode-resource:', asWebviewUri: (u) => u,
    postMessage: async (m) => { posts.push(m); return true; }, onDidReceiveMessage: (fn) => { onMsg = fn; } } };
  const subs = [];
  vscode.workspace.onDidChangeTextDocument = (fn) => { subs.push(fn); return { dispose() {} }; };
  new Provider({ extensionUri: vscode.Uri.file(path.join(__dirname, '..')), subscriptions: [] }).resolveCustomTextEditor(doc, panel);
  assert.ok(panel.webview.html.includes('id="edit-btn"'));
  assert.match(panel.webview.html, /data-key="file:\/\/\/w\/tab\.md" data-kind="md" data-editable="1"/);
  onMsg({ type: 'editStart', req: 1, key: doc.uri.toString(), start: 2, end: 3 });
  onMsg({ type: 'editBlock', key: doc.uri.toString(), start: 2, end: 3, orig: 'two', text: 'TWO' });
  onMsg({ type: 'editBlock', key: 'file:///w/other.md', start: 0, end: 1, orig: 'one', text: 'x' });
  await settle();
  assert.equal(sources(posts)[0].text, 'two');
  assert.equal(doc.text, 'one\n\nTWO\n');
  assert.equal(doc.saves, 1);
  assert.ok(renders(posts).some((r) => r.key === doc.uri.toString() && r.html.includes('TWO')));
});
