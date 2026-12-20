(function () {
  // ---- Pure helpers (no DOM). Exported for tests when loaded under Node. ----
  const MAX_PDF_BYTES = 512 * 1024 * 1024;
  const PAGE_WINDOW = 3; // keep canvases for this many pages either side of the current page
  const FIG_CACHE_MAX = 40;

  // The message channel may deliver bytes as ArrayBuffer, a typed array, a serialized Node
  // Buffer ({type:'Buffer', data:[...]}), an array, or an object with numeric keys.
  // Turn any of them into a Uint8Array. Sizes are capped; anything else is rejected.
  function toBytes(d, max) {
    const cap = max || MAX_PDF_BYTES;
    const tooBig = () => new Error('PDF data is too large');
    if (!d || typeof d !== 'object') throw new Error('no PDF data received');
    if (d instanceof Uint8Array) { if (d.length > cap) throw tooBig(); return d; }
    if (d instanceof ArrayBuffer) { if (d.byteLength > cap) throw tooBig(); return new Uint8Array(d); }
    if (ArrayBuffer.isView(d)) { if (d.byteLength > cap) throw tooBig(); return new Uint8Array(d.buffer, d.byteOffset, d.byteLength); }
    if (Array.isArray(d)) { if (d.length > cap) throw tooBig(); return Uint8Array.from(d); }
    if (d.type === 'Buffer' && Array.isArray(d.data)) { if (d.data.length > cap) throw tooBig(); return Uint8Array.from(d.data); }
    const n = d.length;
    if (!Number.isInteger(n) || n < 0 || n > cap) throw new Error('unexpected PDF data');
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = d[i];
    return out;
  }

  // Messages from a frame INSIDE the page (a child or deeper descendant frame, such as an iframe in a
  // Markdown file) must not drive the viewer. Everything else is the host: VS Code relays host
  // messages through its own frames, which differ between editor versions, so they are accepted.
  function isHostMessage(e, self) {
    if (!e || !e.data || typeof e.data !== 'object') return false;
    let w = e.source;
    for (let i = 0; w && i < 32; i++) {
      let up;
      try { up = w.parent; } catch (err) { return false; } // cross-origin access denied: treat as foreign
      if (!up || up === w) return true; // reached a top window without passing through this one
      if (up === self) return false; // this frame lies inside our own window
      w = up;
    }
    return true;
  }

  // Indices of rendered pages that should lose their canvas: outside the window around the
  // current page and not intersecting the observer's margin.
  function pagesToEvict(rendered, cur, win, visible) {
    return rendered.filter((i) => Math.abs(i - cur) > win && !(visible && visible.has(i)));
  }

  // Map-based LRU. onEvict(value, key) runs for entries dropped by the cap or by delete/clear.
  function createLru(max, onEvict) {
    const m = new Map();
    const drop = (k) => { const v = m.get(k); m.delete(k); if (onEvict) onEvict(v, k); };
    return {
      get(k) { if (!m.has(k)) return undefined; const v = m.get(k); m.delete(k); m.set(k, v); return v; },
      set(k, v) {
        if (m.has(k)) drop(k);
        m.set(k, v);
        while (m.size > max) drop(m.keys().next().value);
      },
      delete(k) { if (m.has(k)) drop(k); },
      clear() { for (const k of Array.from(m.keys())) drop(k); },
      keys() { return Array.from(m.keys()); },
      get size() { return m.size; },
    };
  }

  // A figure URL is its own cache key (a ?v= stamp added by the host makes a changed file a new key).
  const figKey = (url) => String(url).split('#')[0];
  const figVersioned = (key) => /[?&]v=/.test(key);

  function safeDecode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }

  // In-page "#anchor": generated heading ids carry a prefix, so try that first. Only elements
  // inside the document count, so a link can never land on the viewer's own elements.
  function resolveAnchor(raw, byId, inContent) {
    const id = safeDecode(raw);
    for (const c of ['h-' + id, id]) {
      if (!c) continue;
      const el = byId(c);
      if (el && inContent(el)) return el;
    }
    return null;
  }

  // PDF link policy: only these schemes leave the webview (the host checks again).
  function isAllowedPdfUrl(s) {
    if (typeof s !== 'string' || !s || s.length > 2048) return false;
    if (/[\u0000-\u001f\u007f-\u009f\s]/.test(s)) return false;
    return /^(https?|mailto):/i.test(s);
  }

  // Link rectangle (PDF user space, as returned by pdf.js) to percentages of the page box.
  // vpRect is the result of viewport.convertToViewportRectangle; its corners may be in any order.
  function linkBox(vpRect, width, height) {
    if (!Array.isArray(vpRect) || vpRect.length < 4 || !(width > 0) || !(height > 0)) return null;
    const [x1, y1, x2, y2] = vpRect.map(Number);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    const l = Math.min(x1, x2), r = Math.max(x1, x2), tp = Math.min(y1, y2), b = Math.max(y1, y2);
    if (r - l < 0.5 || b - tp < 0.5) return null;
    const pct = (v, d) => Math.max(0, Math.min(100, (v / d) * 100));
    const left = pct(l, width), top = pct(tp, height);
    return { left, top, width: Math.min(100 - left, pct(r - l, width)), height: Math.min(100 - top, pct(b - tp, height)) };
  }

  // Internal destination (named string or explicit array) to { page: 0-based index, top: fraction
  // of the page height to scroll to, 0 = page top }. Returns null when it cannot be resolved.
  async function resolvePdfDest(doc, dest, pageH) {
    try {
      let d = dest;
      if (typeof d === 'string') d = await doc.getDestination(d);
      if (!Array.isArray(d) || !d.length) return null;
      const ref = d[0];
      let page = -1;
      if (Number.isInteger(ref)) page = ref;
      else if (ref && typeof ref === 'object') page = await doc.getPageIndex(ref);
      if (!Number.isInteger(page) || page < 0 || page >= doc.numPages) return null;
      let top = 0;
      const name = d[1] && d[1].name;
      const y = name === 'XYZ' ? d[3] : (name === 'FitH' || name === 'FitBH') ? d[2] : null;
      if (typeof y === 'number' && Number.isFinite(y) && pageH > 0) top = Math.max(0, Math.min(1, (pageH - y) / pageH));
      return { page, top };
    } catch (e) { return null; }
  }

  // Named actions that move within the document, as 0-based page index (or null).
  function namedActionPage(action, cur, count) {
    switch (action) {
      case 'NextPage': return cur + 1 < count ? cur + 1 : null;
      case 'PrevPage': return cur > 0 ? cur - 1 : null;
      case 'FirstPage': return 0;
      case 'LastPage': return count > 0 ? count - 1 : null;
      default: return null;
    }
  }

  // ---- PDF search (pure) ----
  const MAX_HITS = 10000;
  const HYPH = /[-\u2010\u2011]/;
  const isLetter = (c) => !!c && /\p{L}/u.test(c);
  // Dropped from text and query: soft hyphen, zero-width space (KaTeX puts one in every subscript and
  // superscript), word joiner, byte order mark.
  const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/;

  // Searchable text of one page from its text items ([{ str, hasEOL }]): case-folded (NFKC,
  // lower case), whitespace runs as one space, a line end as a space, INVISIBLE characters dropped, and a
  // hyphen between two letters dropped (with the line end after it), so "diffi-" + line end +
  // "culty" matches "difficulty". si[j] / so[j]: item index (-1 for a line end) and offset in
  // item.str of text[j].
  function searchIndex(items) {
    const raw = [];
    (items || []).forEach((it, i) => {
      const s = String((it && it.str) || '');
      for (let o = 0; o < s.length; o++) if (!INVISIBLE.test(s[o])) raw.push({ ch: s[o], i, o });
      if (it && it.hasEOL) raw.push({ ch: ' ', i: -1, o: 0, eol: true });
    });
    let text = '';
    const si = [], so = [];
    for (let j = 0; j < raw.length; j++) {
      const r = raw[j];
      if (HYPH.test(r.ch) && isLetter(raw[j - 1] && raw[j - 1].ch)) {
        const n = raw[j + 1] && raw[j + 1].eol ? j + 2 : j + 1;
        if (raw[n] && isLetter(raw[n].ch)) { j = n - 1; continue; }
      }
      if (/\s/.test(r.ch)) {
        if (!text || text.endsWith(' ')) continue;
        text += ' '; si.push(r.i); so.push(r.o);
        continue;
      }
      for (const c of r.ch.normalize('NFKC').toLowerCase()) { text += c; si.push(r.i); so.push(r.o); }
    }
    return { text, si, so };
  }
  const searchQuery = (q) => searchIndex([{ str: String(q || '') }]).text.trim();

  // Start offsets of non-overlapping matches of q in text (at most max).
  function findAll(text, q, max) {
    const out = [];
    if (!q) return out;
    const cap = max || MAX_HITS;
    for (let a = text.indexOf(q); a >= 0 && out.length < cap; a = text.indexOf(q, a + q.length)) out.push(a);
    return out;
  }

  // A match [start, start + len) of the searchable text as ranges of item text: [{ item, from, to }].
  function hitRanges(idx, start, len) {
    const out = [];
    for (let j = start; j < start + len && j < idx.si.length; j++) {
      const i = idx.si[j], o = idx.so[j];
      if (i < 0) continue;
      const l = out[out.length - 1];
      if (l && l.item === i && o >= l.from) l.to = Math.max(l.to, o + 1);
      else out.push({ item: i, from: o, to: o + 1 });
    }
    return out;
  }

  // One text span's string cut into plain and highlighted pieces. ranges: [{ from, to, cur }].
  function splitHits(str, ranges) {
    const out = [];
    let at = 0;
    for (const r of [...ranges].sort((a, b) => a.from - b.from)) {
      const f = Math.max(r.from, at), t = Math.min(r.to, str.length);
      if (t <= f) continue;
      if (f > at) out.push({ text: str.slice(at, f), cls: '' });
      out.push({ text: str.slice(f, t), cls: r.cur ? 'fdv-hl cur' : 'fdv-hl' });
      at = t;
    }
    if (at < str.length) out.push({ text: str.slice(at), cls: '' });
    return out;
  }

  // Next (dir 1) or previous (dir -1) match index, wrapping; -1 when there are none.
  function stepHit(n, cur, dir) {
    if (!n) return -1;
    const from = cur < 0 ? (dir > 0 ? -1 : 0) : cur;
    return (((from + dir) % n) + n) % n;
  }

  // First match on or after a page, else the first match; -1 when there are none.
  function firstHitFrom(hits, page) {
    if (!hits.length) return -1;
    const k = hits.findIndex((h) => h.page >= page);
    return k < 0 ? 0 : k;
  }

  // ---- Find in rendered pages (Markdown, LaTeX preview): the same text rules over DOM text nodes ----
  // parts: [{ str, br }], one per text node in document order; br: a block boundary or <br> comes before
  // the node, so it counts as a line end (a space) and words of two blocks never run together.
  function textsIndex(parts) {
    const ps = parts || [];
    return searchIndex(ps.map((p, i) => ({ str: p && p.str, hasEOL: !!(ps[i + 1] && ps[i + 1].br) })));
  }
  // Matches of an already normalized query q (see searchQuery) in such an index, each as ranges of
  // node text [{ item, from, to }] (item: index into parts). At most max matches; none is ever empty.
  function textHits(idx, q, max) {
    return findAll(idx.text, q, max || MAX_HITS).map((a) => hitRanges(idx, a, q.length)).filter((rs) => rs.length);
  }
  const findInTexts = (parts, query, max) => textHits(textsIndex(parts), searchQuery(query), max);

  // Should a click on rendered Markdown open the block editor? Only a plain, still, single left click on a
  // block, outside links and controls; a drag or a double click selects text instead.
  function shouldEditClick(c) {
    return !!c && !!c.editable && c.mode === 'md' && !c.editing && c.button === 0 && c.detail === 1 &&
      !c.mods && !(c.moved > 4) && !c.inControl && !!c.hasBlock;
  }

  if (typeof module === 'object' && module && module.exports) {
    module.exports = { shouldEditClick, toBytes, isHostMessage, pagesToEvict, createLru, figKey, figVersioned, resolveAnchor, safeDecode, isAllowedPdfUrl, linkBox, resolvePdfDest, namedActionPage,
      searchIndex, searchQuery, findAll, hitRanges, splitHits, stepHit, firstHitFrom, textsIndex, textHits, findInTexts, MAX_PDF_BYTES, PAGE_WINDOW, FIG_CACHE_MAX, MAX_HITS };
  }
  if (typeof acquireVsCodeApi !== 'function') return;

  const vscode = acquireVsCodeApi();
  if (document.body.dataset.theme === 'auto') document.body.classList.add('fdv-follow-theme');
  const scriptNonce = document.currentScript && document.currentScript.nonce;
  const content = document.getElementById('content');
  const t = { origin: performance.timeOrigin, dom: Date.now() };
  window.addEventListener('load', () => {
    t.load = Date.now();
    requestAnimationFrame(() => { t.paint = Date.now(); vscode.postMessage({ type: 'timing', t }); });
  });
  const btn = document.getElementById('edit-btn');
  if (btn) btn.addEventListener('click', () => vscode.postMessage({ type: 'edit' }));

  // Follow panel: remember the scroll position of each document it has shown.
  const scrolls = new Map();
  let currentKey = document.body.dataset.key || '';
  let mode = 'md';
  let kind = document.body.dataset.kind || ''; // 'md' | 'tex' | '' of the rendered page
  let editable = document.body.dataset.editable === '1'; // Markdown: click a block to edit it
  const pdfEl = document.getElementById('pdf');
  const bar = document.getElementById('pdfbar');
  const pageLabel = document.getElementById('pdf-page');

  // Names for assistive technology (the page template only sets titles).
  const label = (id, text, role) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('aria-label', text);
    if (role) el.setAttribute('role', role);
  };
  content.setAttribute('role', 'document');
  label('edit-btn', 'Edit as text');
  label('pdfbar', 'PDF controls', 'toolbar');
  label('pdf-out', 'Zoom out');
  label('pdf-in', 'Zoom in');
  label('pdf-fit', 'Fit page width');
  label('pdf-100', 'Actual size, 100 percent');
  label('pdf', 'PDF pages', 'document');
  // "Edit as text" opens the source of Markdown and LaTeX (blocks can also be edited in place); a PDF has no text.
  function syncBtn() { if (btn) btn.style.display = mode === 'pdf' ? 'none' : ''; }
  syncBtn();
  content.classList.toggle('fdv-editable', editable);
  const html = document.getElementById('htmlframe');
  if (html) html.remove(); // the HTML-in-frame view was removed; nothing sends it any more

  // ---- PDF viewer (pdf.js is loaded on the first PDF) ----
  const pdfState = new Map(); // key -> { frac, zoom }
  let libPromise = null;
  let seq = 0; // bumps on every mode or file change; stale async work checks it
  let pdf = null; // { doc, key, name, zoom, fit, gen, vis, pages: [{div, canvas, page, tl, tlNew, tlTask, gen, task, w, h}], io }
  let shownSent = 0;

  function loadLib() {
    if (libPromise) return libPromise;
    const script = new Promise((res, rej) => {
      const s = document.createElement('script');
      if (scriptNonce) s.nonce = scriptNonce;
      s.src = document.body.dataset.pdfjs;
      s.onload = () => res(window.pdfjsLib);
      s.onerror = () => rej(new Error('could not load pdf.js'));
      document.head.appendChild(s);
    });
    const worker = fetch(document.body.dataset.pdfworker).then((r) => r.text());
    libPromise = Promise.all([script, worker]).then(([lib, txt]) => {
      lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([txt], { type: 'text/javascript' }));
      return lib;
    });
    libPromise.catch(() => { libPromise = null; });
    return libPromise;
  }

  function setMode(m) {
    mode = m;
    const isPdf = m === 'pdf';
    document.documentElement.classList.toggle('pdf-mode', isPdf);
    content.style.display = isPdf ? 'none' : '';
    pdfEl.hidden = !isPdf;
    bar.hidden = !isPdf;
    if (!isPdf) closeFind();
    syncBtn();
  }

  function savePdfState() {
    if (!pdf) return;
    const h = document.documentElement.scrollHeight;
    pdfState.set(pdf.key, { frac: h ? window.scrollY / h : 0, zoom: pdf.zoom, fit: !!pdf.fit });
  }

  // Stop the page's canvas render and text-layer build; drop a half-built text layer.
  function cancelPage(pg) {
    if (pg.task) { try { pg.task.cancel(); } catch (e) { /* ignore */ } pg.task = null; }
    if (pg.tlTask) { try { pg.tlTask.cancel(); } catch (e) { /* ignore */ } pg.tlTask = null; }
    if (pg.tlNew) { pg.tlNew.remove(); pg.tlNew = null; }
  }

  // Free a page's canvas and text layer (a 16 Mpx canvas is ~64 MB). It is redrawn when the
  // page comes back into view: gen = 0 makes renderPage run again.
  function evictPage(pg) {
    cancelPage(pg);
    pg.gen = 0;
    if (pg.canvas) { pg.canvas.width = 0; pg.canvas.height = 0; pg.canvas.remove(); pg.canvas = null; }
    if (pg.tl) { pg.tl.remove(); pg.tl = null; }
    pg.tlDivs = null; pg.tlStrs = null; pg.hl = null;
    if (pg.al) { pg.al.remove(); pg.al = null; }
    if (pg.page) { try { pg.page.cleanup(); } catch (e) { /* ignore */ } pg.page = null; }
  }

  function evictFar(cur) {
    const p = pdf;
    const rendered = [];
    p.pages.forEach((pg, i) => { if (pg.canvas || pg.gen) rendered.push(i); });
    for (const i of pagesToEvict(rendered, cur, PAGE_WINDOW, p.vis)) evictPage(p.pages[i]);
  }

  function closePdf() {
    if (!pdf) return;
    const p = pdf; pdf = null;
    if (p.io) p.io.disconnect();
    for (const pg of p.pages) { cancelPage(pg); pg.page = null; }
    pdfEl.textContent = '';
    if (p.doc) p.doc.destroy();
  }

  const fitWidth = () => Math.max(100, document.documentElement.clientWidth - 32);

  // Zoom is absolute: 1 = 100% (1 PDF point = 4/3 CSS px, as in pdf.js and Acrobat).
  const CSS_PER_PT = 4 / 3;
  const fitZoom = () => fitWidth() / (pdf.pages[0].w * CSS_PER_PT);

  function sizePage(pg) {
    const w = (pg.w || pdf.pages[0].w) * CSS_PER_PT * pdf.zoom;
    const ratio = (pg.h || pdf.pages[0].h) / (pg.w || pdf.pages[0].w);
    pg.div.style.width = w + 'px';
    pg.div.style.height = w * ratio + 'px';
    if (pg.canvas) { pg.canvas.style.width = '100%'; pg.canvas.style.height = '100%'; }
    // The text layer sizes its spans from --scale-factor, so it follows zoom at once.
    if (pg.tl) pg.tl.style.setProperty('--scale-factor', String(CSS_PER_PT * pdf.zoom));
  }

  async function renderPage(p, i) {
    const pg = p.pages[i];
    if (pg.gen === p.gen) return;
    pg.gen = p.gen;
    const gen = p.gen;
    try {
      const page = await p.doc.getPage(i + 1);
      if (pdf !== p || p.gen !== gen || pg.gen !== gen) return;
      const base = page.getViewport({ scale: 1 });
      if (pg.w !== base.width || pg.h !== base.height) {
        // A page of another size changes the layout. If it sits above the reading position,
        // shift the scroll by the same amount so the text on screen does not jump.
        const before = pg.div.offsetHeight;
        const above = pg.div.offsetTop + before <= window.scrollY;
        pg.w = base.width; pg.h = base.height; sizePage(pg);
        if (above) window.scrollBy(0, pg.div.offsetHeight - before);
      }
      const cssW = base.width * CSS_PER_PT * p.zoom;
      const vp = page.getViewport({ scale: cssW / base.width });
      let dpr = window.devicePixelRatio || 1;
      const maxPx = 16e6;
      if (vp.width * vp.height * dpr * dpr > maxPx) dpr = Math.sqrt(maxPx / (vp.width * vp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      const task = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null, background: 'rgb(255,255,255)' });
      pg.task = task;
      await task.promise;
      pg.task = null;
      if (pdf !== p || p.gen !== gen || pg.gen !== gen) { canvas.width = 0; canvas.height = 0; return; }
      if (pg.canvas) pg.canvas.remove();
      pg.canvas = canvas;
      pg.page = page;
      pg.div.insertBefore(canvas, pg.div.firstChild); // the text layer stays above the canvas
      if (shownSent) {
        vscode.postMessage({ type: 'pdfShown', key: p.key, name: p.name, pages: p.doc.numPages, sent: shownSent, at: Date.now() });
        shownSent = 0;
      }
      await buildTextLayer(p, pg, page, vp, gen, i);
      await buildLinkLayer(p, pg, page, vp, gen, i);
    } catch (e) {
      if (pg.gen === gen) pg.gen = -1; // allow a retry
      if (!(e && e.name === 'RenderingCancelledException')) vscode.postMessage({ type: 'pdfError', message: 'page ' + (i + 1) + ': ' + (e && e.message) });
    }
  }

  // Selectable, invisible text over the canvas (pdf.js 3.11 renderTextLayer). A new layer
  // replaces the old one only when it is complete, so a selection is not lost half-way.
  // textDivs[k] is the span of textContent.items[k] (pdf.js 3.11 pushes both for every item
  // with a str); search highlights rely on that.
  async function buildTextLayer(p, pg, page, vp, gen, i) {
    const lib = window.pdfjsLib;
    if (!lib || !lib.renderTextLayer) return;
    let tl = null;
    try {
      let tc = p.tc[i] || await page.getTextContent();
      if (pdf !== p || p.gen !== gen || pg.gen !== gen) return;
      if (p.tc[i]) tc = p.tc[i]; else p.tc[i] = tc; // one copy per page, shared with search
      tl = document.createElement('div');
      tl.className = 'textLayer';
      tl.style.setProperty('--scale-factor', String(vp.scale));
      pg.tlNew = tl;
      pg.div.appendChild(tl);
      const divs = [], strs = [];
      const task = lib.renderTextLayer({ textContentSource: tc, container: tl, viewport: vp, textDivs: divs, textContentItemsStr: strs });
      pg.tlTask = task;
      await task.promise;
      pg.tlTask = null;
      if (pdf !== p || p.gen !== gen || pg.gen !== gen) { tl.remove(); return; }
      pg.tlNew = null;
      if (pg.tl) pg.tl.remove();
      pg.tl = tl;
      // Without one span per item, highlights would land on the wrong text: show none.
      const aligned = divs.length === tc.items.length;
      pg.tlDivs = aligned ? divs : null; pg.tlStrs = aligned ? strs : null; pg.hl = null;
      paintHits(p, i);
      if (p.find && p.find.pending === i) { p.find.pending = -1; scrollToCur(p); }
    } catch (e) {
      if (tl) tl.remove();
      pg.tlNew = null; pg.tlTask = null;
      // A cancelled build is normal (zoom changed); a failed one only costs selection on this page.
    }
  }


  // Clickable links over the page (Link annotations). Positions are percentages of the page box,
  // so the layer follows zoom at once and is rebuilt on the next render. Anchors carry no
  // navigation of their own: the click handler routes them (see linkInfo).
  const linkInfo = new WeakMap();
  async function buildLinkLayer(p, pg, page, vp, gen, index) {
    if (typeof page.getAnnotations !== 'function') return;
    try {
      const anns = await page.getAnnotations({ intent: 'display' });
      if (pdf !== p || p.gen !== gen || pg.gen !== gen) return;
      const layer = document.createElement('div');
      layer.className = 'annotationLayer';
      for (const a of anns) {
        if (!a || a.subtype !== 'Link' || !a.rect) continue;
        const box = linkBox(vp.convertToViewportRectangle(a.rect), vp.width, vp.height);
        if (!box) continue;
        let info = null;
        if (typeof a.url === 'string' && a.url) {
          if (!isAllowedPdfUrl(a.url)) continue;
          info = { url: a.url };
        } else if (a.dest) info = { dest: a.dest };
        else if (typeof a.action === 'string' && namedActionPage(a.action, index, p.doc.numPages) !== null) info = { action: a.action, from: index };
        if (!info) continue;
        const el = document.createElement('a');
        el.setAttribute('href', info.url || '#');
        el.rel = 'noopener noreferrer';
        el.style.left = box.left + '%'; el.style.top = box.top + '%';
        el.style.width = box.width + '%'; el.style.height = box.height + '%';
        linkInfo.set(el, info);
        layer.appendChild(el);
      }
      if (pg.al) pg.al.remove();
      pg.al = layer;
      pg.div.appendChild(layer);
    } catch (e) { /* links are optional */ }
  }

  async function followPdfLink(info) {
    if (!pdf) return;
    const p = pdf;
    if (info.url) {
      if (isAllowedPdfUrl(info.url)) vscode.postMessage({ type: 'pdfLink', href: info.url });
      return;
    }
    let target = null;
    if (info.action) {
      const page = namedActionPage(info.action, info.from, p.doc.numPages);
      if (page !== null) target = { page, top: 0 };
    } else if (info.dest) {
      const first = p.pages[0];
      target = await resolvePdfDest(p.doc, info.dest, 0);
      if (target && target.top === 0) {
        const pg = p.pages[target.page];
        const h = (pg && pg.h) || (first && first.h) || 0;
        const again = await resolvePdfDest(p.doc, info.dest, h);
        if (again) target = again;
      }
    }
    if (!target || pdf !== p) return;
    const pg = p.pages[target.page];
    if (!pg) return;
    window.scrollTo(window.scrollX, Math.max(0, pg.div.offsetTop + target.top * pg.div.offsetHeight - 8));
  }

  // ---- Find bar. One bar for both modes: in a PDF it searches the text of every page (cached on
  // the document, so a new or reloaded PDF starts fresh), not only the rendered ones, and highlights
  // matches in the text layers of rendered pages. p.find = { q, hits: [{ page, start }], cur, pending, done }.
  // In Markdown and LaTeX previews it searches #content (see "Find in the rendered page" below). ----
  const make = (tag, props) => Object.assign(document.createElement(tag), props);
  const findBtn = make('button', { type: 'button', id: 'pdf-find', title: 'Find in PDF (Ctrl/Cmd+F)', textContent: 'Find' });
  findBtn.setAttribute('aria-label', 'Find in PDF');
  bar.insertBefore(findBtn, pageLabel);
  const findBar = make('div', { id: 'pdffind', hidden: true });
  findBar.setAttribute('role', 'search');
  const findInput = make('input', { type: 'text', placeholder: 'Find in PDF', spellcheck: false, autocomplete: 'off' });
  findInput.setAttribute('aria-label', 'Find in PDF');
  const findCount = make('span', { id: 'pdffind-count' });
  findCount.setAttribute('aria-live', 'polite');
  findBar.append(findInput, findCount, ...[
    ['\u2191', 'Previous match (Shift+Enter)', () => stepFind(-1)],
    ['\u2193', 'Next match (Enter)', () => stepFind(1)],
    ['\u00d7', 'Close (Esc)', () => closeFind()],
  ].map(([text, title, fn]) => {
    const b = make('button', { type: 'button', textContent: text, title });
    b.setAttribute('aria-label', title);
    b.addEventListener('click', fn);
    return b;
  }));
  document.body.appendChild(findBar);
  let findTimer;

  function openFind() {
    if (mode === 'pdf' && !pdf) return;
    const name = mode === 'pdf' ? 'Find in PDF' : 'Find';
    findInput.placeholder = name;
    findInput.setAttribute('aria-label', name);
    findBar.hidden = false;
    findInput.focus();
    findInput.select();
    const q = searchQuery(findInput.value);
    const s = mode === 'pdf' ? pdf.find : mdFind;
    if (findInput.value && !(s && s.q === q)) runSearch();
  }

  function closeFind() {
    clearTimeout(findTimer);
    findBar.hidden = true;
    findCount.textContent = '';
    if (mdFind) { mdFind = null; paintMd(); }
    if (!pdf) return;
    const p = pdf;
    p.find = null;
    p.pages.forEach((pg, i) => paintHits(p, i));
  }

  function setCount(s) {
    const n = s.hits.length;
    const total = n >= MAX_HITS ? MAX_HITS + '+' : String(n);
    findCount.textContent = !n ? (s.done ? 'No results' : '\u2026') : (s.cur + 1) + ' / ' + total + (s.done ? '' : '\u2026');
  }

  // quiet: a reloaded PDF. Count and highlight, but keep the reading position.
  async function runSearch(quiet) {
    clearTimeout(findTimer);
    if (mode !== 'pdf') { runMdSearch(quiet); return; }
    const p = pdf;
    if (!p) return;
    const q = searchQuery(findInput.value);
    const s = { q, hits: [], cur: -1, pending: -1, done: false };
    p.find = s; // any older search of this document sees p.find !== its own and stops
    p.pages.forEach((pg, i) => paintHits(p, i));
    if (!q) { findCount.textContent = ''; return; }
    setCount(s);
    const from = p.cur || 0;
    for (let i = 0; i < p.pages.length && s.hits.length < MAX_HITS; i++) {
      let idx = p.idx[i];
      if (!idx) {
        let tc = null;
        if (!p.tc[i]) {
          try { tc = await (await p.doc.getPage(i + 1)).getTextContent(); } catch (e) { tc = null; }
          if (pdf !== p || p.find !== s) return;
          if (tc && !p.tc[i]) p.tc[i] = tc;
        }
        // Always index the cached copy: the text layer is built from it too, so item k is span k.
        if (p.tc[i]) idx = p.idx[i] = searchIndex(p.tc[i].items);
        else idx = searchIndex([]); // unreadable page: no matches, try again on the next search
      }
      for (const a of findAll(idx.text, q, MAX_HITS - s.hits.length)) s.hits.push({ page: i, start: a });
      paintHits(p, i);
      if (s.cur < 0 && i >= from && quiet !== true) {
        const k = firstHitFrom(s.hits, from);
        if (k >= 0 && s.hits[k].page >= from) { goToHit(p, k); continue; }
      }
      setCount(s);
    }
    s.done = true;
    if (s.cur < 0 && s.hits.length && quiet !== true) goToHit(p, 0); else setCount(s);
  }

  // Highlight this page's matches in its text layer (or clear them when there is no search).
  function paintHits(p, i) {
    const pg = p.pages[i];
    if (!pg || !pg.tlDivs) return;
    for (const k of pg.hl || []) if (pg.tlDivs[k]) pg.tlDivs[k].textContent = pg.tlStrs[k];
    pg.hl = [];
    const s = p.find, idx = p.idx[i];
    if (!s || !s.q || !idx) return;
    const byItem = new Map();
    s.hits.forEach((h, n) => {
      if (h.page !== i) return;
      for (const r of hitRanges(idx, h.start, s.q.length)) {
        if (!byItem.has(r.item)) byItem.set(r.item, []);
        byItem.get(r.item).push({ from: r.from, to: r.to, cur: n === s.cur });
      }
    });
    for (const [k, ranges] of byItem) {
      const d = pg.tlDivs[k], str = pg.tlStrs[k];
      if (!d || typeof str !== 'string') continue;
      d.textContent = '';
      for (const seg of splitHits(str, ranges)) {
        d.append(seg.cls ? make('span', { className: seg.cls, textContent: seg.text }) : seg.text);
      }
      pg.hl.push(k);
    }
  }

  function scrollToCur(p) {
    const s = p.find, h = s && s.hits[s.cur];
    if (!h) return;
    const el = p.pages[h.page].div.querySelector('.fdv-hl.cur');
    if (el) el.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  // Make match n current. A page without a text layer yet is scrolled into view first; the
  // match is centred once its text layer is built (see buildTextLayer).
  function goToHit(p, n) {
    const s = p.find;
    if (!s || n < 0 || n >= s.hits.length) return;
    const old = s.hits[s.cur];
    s.cur = n;
    const h = s.hits[n];
    if (old && old.page !== h.page) paintHits(p, old.page);
    paintHits(p, h.page);
    setCount(s);
    const pg = p.pages[h.page];
    if (pg.tlDivs) { s.pending = -1; scrollToCur(p); }
    else { s.pending = h.page; window.scrollTo(window.scrollX, Math.max(0, pg.div.offsetTop - 8)); }
  }

  function stepFind(dir) {
    if (mode !== 'pdf') { stepMd(dir); return; }
    const p = pdf;
    if (!p) return;
    const s = p.find;
    if (!s || s.q !== searchQuery(findInput.value)) { runSearch(); return; } // typed text not searched yet
    goToHit(p, s.cur < 0 && dir > 0 ? firstHitFrom(s.hits, p.cur || 0) : stepHit(s.hits.length, s.cur, dir));
  }

  // ---- Find in the rendered page (Markdown and LaTeX previews, both shown in #content with mode 'md').
  // VS Code's own find widget does nothing in Cursor, so the find bar above serves these pages too.
  // The text nodes are indexed once per page (again after any change to it); matches are painted with
  // the CSS Custom Highlight API, which leaves the DOM alone: the inline block editor relies on the
  // data-line-* blocks. Without that API the current match is only selected and scrolled to.
  // mdFind = { q, ix (the index searched), hits: [[{ item, from, to }]], ranges: [Range], cur, done }.
  const HAS_HL = typeof CSS !== 'undefined' && !!CSS && !!CSS.highlights && typeof Highlight === 'function';
  const SKIP_SEL = 'script, style, noscript, template, textarea, select, .katex-mathml, .fdv-block-edit';
  const BLOCK_SEL = 'p, div, li, ul, ol, dl, dt, dd, h1, h2, h3, h4, h5, h6, pre, blockquote, table, thead, tbody, tfoot, tr, td, th, caption, figure, figcaption, section, article, header, footer, details, summary, hr';
  let mdIx = null; // { nodes: [Text], idx } of the page shown; null once the page changes
  let mdFind = null;
  const mdObserver = new MutationObserver(() => { mdIx = null; });
  mdObserver.observe(content, { childList: true, subtree: true, characterData: true });

  function mdIndex() {
    if (mdIx) return mdIx;
    mdObserver.takeRecords(); // changes made so far are in the index built now
    const nodes = [], parts = [];
    let block = null, brk = false;
    const w = document.createTreeWalker(content, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 3) return NodeFilter.FILTER_ACCEPT;
        // Skipped: code that is not shown, KaTeX's MathML copy of each formula, the open block editor
        // and the block it hides.
        if (n.matches(SKIP_SEL) || n.hidden || (n.style && n.style.display === 'none')) return NodeFilter.FILTER_REJECT;
        return n.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.nodeType !== 3) { brk = true; continue; } // <br>
      const b = n.parentElement && n.parentElement.closest(BLOCK_SEL);
      parts.push({ str: n.data, br: brk || (nodes.length > 0 && b !== block) });
      nodes.push(n);
      block = b; brk = false;
    }
    mdIx = { nodes, idx: textsIndex(parts) };
    return mdIx;
  }

  // One Range from the first to the last piece of a match (text in skipped nodes between is hidden).
  function nodeRange(nodes, rs) {
    try {
      const r = document.createRange();
      r.setStart(nodes[rs[0].item], rs[0].from);
      r.setEnd(nodes[rs[rs.length - 1].item], rs[rs.length - 1].to);
      return r;
    } catch (e) { return null; }
  }

  function paintMd(all) {
    if (!HAS_HL) return;
    const s = mdFind;
    if (all !== false) {
      if (s && s.ranges.length) {
        const h = new Highlight();
        for (const r of s.ranges) h.add(r);
        CSS.highlights.set('fdv-find', h);
      } else CSS.highlights.delete('fdv-find');
    }
    const c = s && s.ranges[s.cur];
    if (c) {
      const h = new Highlight(c);
      h.priority = 1; // paint over fdv-find
      CSS.highlights.set('fdv-find-cur', h);
    } else CSS.highlights.delete('fdv-find-cur');
  }

  const hasBox = (rect) => rect.width > 0 || rect.height > 0;

  // First match that is not above the top of the window (where reading continues), else the first.
  function firstVisible(ranges) {
    for (let k = 0; k < ranges.length; k++) {
      const rect = ranges[k].getBoundingClientRect();
      if (hasBox(rect) && rect.bottom > 0) return k;
    }
    return ranges.length ? 0 : -1;
  }

  // Centre a match in the window, and inside any sideways scroller it sits in (code, wide math, tables).
  function revealRange(r) {
    let rect = r.getBoundingClientRect();
    for (let el = r.startContainer.parentElement; el && el !== content && content.contains(el); el = el.parentElement) {
      if (el.scrollWidth <= el.clientWidth + 1) continue;
      const b = el.getBoundingClientRect();
      if (rect.left < b.left || rect.right > b.right) {
        el.scrollLeft += rect.left - b.left - Math.max(0, (b.width - rect.width) / 2);
        rect = r.getBoundingClientRect();
      }
    }
    if (!hasBox(rect)) { const el = r.startContainer.parentElement; if (el) el.scrollIntoView({ block: 'center', inline: 'nearest' }); return; }
    window.scrollTo(window.scrollX, Math.max(0, window.scrollY + rect.top + rect.height / 2 - window.innerHeight / 2));
  }

  function goToMd(n) {
    const s = mdFind;
    if (!s || n < 0 || n >= s.ranges.length) return;
    s.cur = n;
    paintMd(false);
    setCount(s);
    const r = s.ranges[n];
    if (!HAS_HL) {
      const sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(r); }
    }
    revealRange(r);
  }

  // quiet: the page was rendered again (an edit, a save). Count and paint, keep the position.
  function runMdSearch(quiet) {
    clearTimeout(findTimer);
    const old = mdFind;
    const q = searchQuery(findInput.value);
    if (!q) { mdFind = null; paintMd(); findCount.textContent = ''; return; }
    const ix = mdIndex();
    const hits = [], ranges = [];
    for (const rs of textHits(ix.idx, q, MAX_HITS)) {
      const r = nodeRange(ix.nodes, rs);
      if (r) { hits.push(rs); ranges.push(r); }
    }
    const s = { q, ix, hits, ranges, cur: -1, done: true };
    mdFind = s;
    paintMd();
    if (!hits.length) { setCount(s); return; }
    if (quiet === true) {
      if (old && old.cur >= 0) s.cur = Math.min(old.cur, hits.length - 1);
      paintMd(false);
      setCount(s);
      return;
    }
    // Typing more of the word: go on from the current match, as a browser does.
    const at = old && old.ix === ix && old.hits[old.cur] ? old.hits[old.cur][0] : null;
    const k = at ? hits.findIndex((h) => h[0].item > at.item || (h[0].item === at.item && h[0].from >= at.from)) : firstVisible(ranges);
    goToMd(Math.max(0, k));
  }

  function stepMd(dir) {
    const s = mdFind;
    if (!s || s.q !== searchQuery(findInput.value)) { runMdSearch(); return; } // typed text not searched yet
    if (!s.ranges.length) return;
    goToMd(s.cur < 0 && dir > 0 ? firstVisible(s.ranges) : stepHit(s.ranges.length, s.cur, dir));
  }

  findBtn.addEventListener('click', openFind);
  findInput.addEventListener('input', () => { clearTimeout(findTimer); findTimer = setTimeout(runSearch, 150); });
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
  });

  function observe() {
    if (!pdf) return;
    const p = pdf;
    if (p.io) p.io.disconnect();
    // Render the visible pages plus about one screen ahead (and a little behind).
    p.io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const i = Number(en.target.dataset.i);
        if (en.isIntersecting) { p.vis.add(i); renderPage(p, i); } else p.vis.delete(i);
      }
    }, { rootMargin: '50% 0px 100% 0px' });
    for (const pg of p.pages) p.io.observe(pg.div);
  }

  // Re-layout at the current zoom and window width, keeping the reading position.
  function relayout() {
    if (!pdf) return;
    const h = document.documentElement.scrollHeight;
    const frac = h ? window.scrollY / h : 0;
    pdf.gen++;
    for (const pg of pdf.pages) {
      cancelPage(pg);
      sizePage(pg);
    }
    window.scrollTo(window.scrollX, frac * document.documentElement.scrollHeight);
    observe();
    updatePage();
  }

  function updatePage() {
    if (!pdf) return;
    const probe = window.scrollY + window.innerHeight / 3;
    let cur = 0;
    for (let i = 0; i < pdf.pages.length; i++) {
      if (pdf.pages[i].div.offsetTop <= probe) cur = i; else break;
    }
    pdf.cur = cur;
    pageLabel.textContent = 'Page ' + (cur + 1) + ' of ' + pdf.pages.length + ', ' + Math.round(pdf.zoom * 100) + '%';
    evictFar(cur);
  }

  // fit: this zoom was chosen with "Fit"; the window width then keeps driving it.
  function setZoom(z, fit) {
    if (!pdf) return;
    pdf.zoom = Math.min(5, Math.max(0.25, z));
    pdf.fit = !!fit;
    relayout();
  }

  // A re-show of the same key (a recompiled PDF) keeps the old pages on screen until the new
  // document is loaded, then swaps them at once and restores zoom and reading position.
  async function showPdf(m) {
    const my = ++seq;
    let doc = null;
    const same = mode === 'pdf' && !!pdf && currentKey === m.key;
    if (mode === 'md') scrolls.set(currentKey, window.scrollY); else savePdfState();
    if (!same) {
      closePdf();
      closeFind();
      currentKey = m.key;
      setMode('pdf');
      pageLabel.textContent = 'Loading PDF\u2026';
      window.scrollTo(0, 0);
    }
    try {
      const lib = await loadLib();
      if (my !== seq) return;
      doc = await lib.getDocument({ data: toBytes(m.data), isEvalSupported: false }).promise;
      if (my !== seq) { doc.destroy(); return; }
      const first = await doc.getPage(1);
      if (my !== seq) { doc.destroy(); return; }
      const v = first.getViewport({ scale: 1 });
      const saved = pdfState.get(m.key) || { frac: 0, zoom: 1 };
      const p = { doc, key: m.key, name: m.name, zoom: saved.zoom, fit: !!saved.fit, gen: 1, pages: [], vis: new Set(), io: null, tc: [], idx: [], find: null, cur: 0 };
      const frag = document.createDocumentFragment();
      for (let i = 0; i < doc.numPages; i++) {
        const div = document.createElement('div');
        div.className = 'pdf-page';
        div.dataset.i = String(i);
        div.setAttribute('role', 'group');
        div.setAttribute('aria-label', 'Page ' + (i + 1) + ' of ' + doc.numPages);
        p.pages.push({ div, canvas: null, page: null, tl: null, tlNew: null, tlDivs: null, tlStrs: null, hl: null, al: null, tlTask: null, gen: 0, task: null, w: i === 0 ? v.width : 0, h: i === 0 ? v.height : 0 });
        frag.appendChild(div);
      }
      const old = same ? pdf : null;
      const oldCanvases = old ? old.pages.map((pg) => pg.canvas) : [];
      if (old) closePdf();
      pdf = p;
      doc = null; // owned by the viewer now; closePdf destroys it
      shownSent = m.sent || 0;
      if (p.fit) p.zoom = fitZoom();
      for (const pg of p.pages) sizePage(pg);
      pdfEl.appendChild(frag);
      // Show the old page images until the new ones are drawn (no blank flash).
      oldCanvases.forEach((c, i) => { if (c && p.pages[i]) { p.pages[i].div.appendChild(c); p.pages[i].canvas = c; } });
      window.scrollTo(0, saved.frac * document.documentElement.scrollHeight);
      observe();
      updatePage();
      if (!findBar.hidden) runSearch(true); // a reloaded PDF: search its new text, do not jump
    } catch (e) {
      if (doc) { try { doc.destroy(); } catch (e2) { /* ignore */ } }
      if (my === seq) {
        if (!same) { pageLabel.textContent = ''; pdfEl.textContent = 'This PDF could not be opened. It may be damaged or still being written. Save it again and reopen it.'; }
        vscode.postMessage({ type: 'pdfError', message: String(e && e.message) });
      }
    }
  }

  // ---- PDF figures in LaTeX previews (.tex-pdffig). Separate from the PDF viewer: own queue, own documents. ----
  // key (see figKey) -> { src (blob URL), pxW, ratio, cssW }. Capped; blob URLs are revoked on eviction.
  const figCache = createLru(FIG_CACHE_MAX, (c) => { if (c && c.src) URL.revokeObjectURL(c.src); });
  const figQueue = [];
  let figBusy = false;
  let figIo = null;

  function figShow(el, c) {
    const img = document.createElement('img');
    img.alt = '';
    img.style.aspectRatio = String(c.ratio);
    img.src = c.src;
    el.textContent = '';
    el.appendChild(img);
    el.classList.add('done');
    if (!el.dataset.w) el.style.width = c.cssW + 'px';
  }

  async function renderFig(el) {
    const url = el.dataset.src;
    const key = figKey(url);
    const hint = !!el.dataset.w;
    const container = content.clientWidth || 800;
    const target = hint && el.clientWidth > 20 ? el.clientWidth : 0; // 0: natural width
    const dpr = window.devicePixelRatio || 1;
    let c = figCache.get(key);
    if (c && (!target || c.pxW >= target * dpr * 0.9)) { figShow(el, c); return; }
    let doc = null;
    try {
      const lib = await loadLib();
      try { doc = await lib.getDocument({ url, isEvalSupported: false }).promise; }
      catch (e1) {
        const buf = await (await fetch(url)).arrayBuffer();
        doc = await lib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false }).promise;
      }
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const cssW = Math.max(40, Math.min(target || base.width * 4 / 3, container));
      let d = dpr;
      if (cssW * (base.height / base.width) * cssW * d * d > 16e6) d = Math.sqrt(16e6 / (cssW * cssW * base.height / base.width));
      const vp = page.getViewport({ scale: (cssW * d) / base.width });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp, background: 'rgb(255,255,255)' }).promise;
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      if (!blob) throw new Error('could not encode the figure');
      c = { src: URL.createObjectURL(blob), pxW: canvas.width, ratio: canvas.width / canvas.height, cssW: Math.round(cssW) };
      figCache.set(key, c); // replacing an entry revokes the old blob URL
      figShow(el, c);
    } catch (e) {
      el.classList.add('done');
      vscode.postMessage({ type: 'pdfError', message: 'figure ' + url.split('/').pop() + ': ' + (e && e.message) });
      el.textContent = 'This figure could not be shown.';
    } finally {
      if (doc) { try { doc.destroy(); } catch (e2) { /* ignore */ } }
    }
  }

  async function figPump() {
    if (figBusy) return;
    figBusy = true;
    try {
      while (figQueue.length) {
        const el = figQueue.shift();
        if (el.isConnected && !el.classList.contains('done')) await renderFig(el);
      }
    } finally { figBusy = false; }
  }

  function processPdfFigs() {
    const els = content.querySelectorAll('.tex-pdffig:not(.done)');
    if (figIo) { figIo.disconnect(); figIo = null; }
    figQueue.length = 0;
    if (!els.length) return;
    figIo = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) { figIo.unobserve(en.target); figQueue.push(en.target); }
      figPump();
    }, { rootMargin: '300px 0px' });
    for (const el of els) {
      const c = figCache.get(figKey(el.dataset.src));
      if (c) figShow(el, c); else figIo.observe(el);
    }
  }

  document.getElementById('pdf-out').addEventListener('click', () => setZoom(pdf ? pdf.zoom / 1.2 : 1));
  document.getElementById('pdf-in').addEventListener('click', () => setZoom(pdf ? pdf.zoom * 1.2 : 1));
  document.getElementById('pdf-fit').addEventListener('click', () => setZoom(pdf ? fitZoom() : 1, true));
  document.getElementById('pdf-100').addEventListener('click', () => setZoom(1));

  // Trackpad pinch (and Ctrl + mouse wheel) arrive as wheel events with ctrlKey.
  // Resize the pages at once, keep the point under the fingers fixed, and
  // redraw the canvases sharply when the gesture pauses.
  let pinchTimer;
  window.addEventListener('wheel', (e) => {
    if (mode !== 'pdf' || !pdf || !e.ctrlKey) return;
    e.preventDefault();
    const old = pdf.zoom;
    const z = Math.min(5, Math.max(0.25, old * Math.exp(-e.deltaY * 0.01)));
    if (z === old) return;
    const docX = window.scrollX + e.clientX;
    const docY = window.scrollY + e.clientY;
    pdf.zoom = z;
    pdf.fit = false;
    for (const pg of pdf.pages) sizePage(pg);
    const r = z / old;
    window.scrollTo(docX * r - e.clientX, docY * r - e.clientY);
    updatePage();
    clearTimeout(pinchTimer);
    const p = pdf;
    pinchTimer = setTimeout(() => {
      if (pdf !== p) return;
      pdf.gen++;
      for (const pg of pdf.pages) cancelPage(pg);
      observe();
    }, 200);
  }, { passive: false });
  let rsTimer; let lastW = document.documentElement.clientWidth;
  window.addEventListener('resize', () => {
    clearTimeout(rsTimer);
    rsTimer = setTimeout(() => {
      const w = document.documentElement.clientWidth;
      // Only a page-width fit depends on the window; other zooms keep their canvases.
      if (mode === 'pdf' && w !== lastW && pdf) { if (pdf.fit) setZoom(fitZoom(), true); else updatePage(); }
      lastW = w;
    }, 150);
  });
  let scrollQueued = false;
  window.addEventListener('scroll', () => {
    if (mode !== 'pdf' || scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => { scrollQueued = false; updatePage(); });
  }, { passive: true });

  // ---- Banner over the page (compile errors, "Compiling...") ----
  let bannerEl = null;
  function setBanner(text, level) {
    if (!text) { if (bannerEl) bannerEl.hidden = true; return; }
    const isInfo = level === 'info';
    if (!bannerEl) {
      bannerEl = document.createElement('div');
      bannerEl.id = 'paper-banner';
      const x = document.createElement('button');
      x.type = 'button'; x.className = 'paper-banner-x'; x.textContent = '\u00d7';
      x.title = 'Dismiss'; x.setAttribute('aria-label', 'Dismiss message');
      x.addEventListener('click', () => { bannerEl.hidden = true; });
      const body = document.createElement('div');
      body.className = 'paper-banner-body';
      bannerEl.append(x, body);
      document.body.appendChild(bannerEl);
    }
    bannerEl.hidden = false;
    bannerEl.className = 'paper-banner ' + (isInfo ? 'info' : 'error');
    bannerEl.setAttribute('role', isInfo ? 'status' : 'alert');
    // An icon and a word, so the level never depends on colour alone.
    bannerEl.lastChild.textContent = (isInfo ? '\u2139 ' : '\u26a0 Problem: ') + text;
  }

  window.addEventListener('message', (e) => {
    if (!isHostMessage(e, window)) return;
    const m = e.data;
    if (m.type === 'banner') { setBanner(typeof m.text === 'string' ? m.text : '', m.level); return; }
    if (m.type === 'editSource') { onEditSource(m); return; }
    if (m.type === 'pdf') { pendingRender = null; commitEdit(); showPdf(m); return; }
    if (m.type !== 'render' || typeof m.html !== 'string') return;
    if (editor) {
      // Never replace the page under an open editor: keep the newest render of this file for the commit.
      if ((m.key || currentKey) === editor.key) { pendingRender = m; return; }
      pendingRender = null;
      commitEdit(); // another file is shown: save this block first
    }
    pendingRender = null;
    applyRender(m);
  });

  function applyRender(m) {
    seq++;
    if (mode === 'pdf') { savePdfState(); closePdf(); setMode('md'); }
    const key = m.key || currentKey;
    const sameDoc = key === currentKey;
    if (!sameDoc) { scrolls.set(currentKey, window.scrollY); figCache.clear(); }
    else for (const k of figCache.keys()) if (!figVersioned(k)) figCache.delete(k); // may have changed on disk
    const y = sameDoc ? window.scrollY : (scrolls.get(key) || 0);
    content.innerHTML = m.html;
    currentKey = key;
    window.scrollTo(0, y);
    processPdfFigs();
    if (!sameDoc) { clearTimeout(clickTimer); asked = null; }
    kind = m.kind || 'md';
    editable = !!m.editable && kind === 'md';
    content.classList.toggle('fdv-editable', editable);
    syncBtn();
    mdIx = null; // the observer would only say so after this task
    if (!findBar.hidden) { if (sameDoc) runMdSearch(true); else closeFind(); }
    if (m.sent) requestAnimationFrame(() => vscode.postMessage({ type: 'rendered', sent: m.sent, at: Date.now() }));
  }

  // ---- Selection and copy (md, LaTeX preview, PDF text layers) ----
  const selText = () => { const s = window.getSelection(); return s ? s.toString() : ''; };
  const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent || '');
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !findBar.hidden) { e.preventDefault(); closeFind(); return; }
    // Our own find bar: in a PDF, VS Code's find widget only sees the few pages that are rendered, and
    // in Cursor it does nothing at all. stopPropagation keeps VS Code's webview key handler (on window)
    // from opening it too. Ctrl+F in the block editor on macOS stays the text box's "forward one character".
    const inTa = e.target && e.target.tagName === 'TEXTAREA';
    if ((mode === 'md' || pdf) && (e.metaKey || (e.ctrlKey && !(inTa && IS_MAC))) && !e.altKey) {
      const fk = (e.key || '').toLowerCase();
      if (fk === 'f' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); openFind(); return; }
      if (fk === 'g' && !findBar.hidden) { e.preventDefault(); e.stopPropagation(); stepFind(e.shiftKey ? -1 : 1); return; }
    }
    if (mode === 'pdf' && pdf && (e.metaKey || e.ctrlKey) && !e.altKey) {
      const zk = e.key;
      if (zk === '+' || zk === '=') { e.preventDefault(); setZoom(pdf.zoom * 1.2); return; }
      if (zk === '-' || zk === '_') { e.preventDefault(); setZoom(pdf.zoom / 1.2); return; }
      if (zk === '0') { e.preventDefault(); setZoom(1); return; }
    }
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const k = (e.key || '').toLowerCase();
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (k === 'a') {
      const root = mode === 'pdf' ? pdfEl : mode === 'md' ? content : null;
      if (!root) return;
      e.preventDefault();
      const sel = window.getSelection();
      const r = document.createRange();
      r.selectNodeContents(root);
      sel.removeAllRanges();
      sel.addRange(r);
    } else if (k === 'c') {
      const text = selText();
      if (!text) return;
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      if (ok) return;
      e.preventDefault();
      const fallback = () => vscode.postMessage({ type: 'copyText', text });
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(fallback);
        else fallback();
      } catch (err) { fallback(); }
    }
  });

  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault(); // always: the webview must never navigate by itself
    const sel = window.getSelection();
    // A drag that ended on this link made a selection: do not follow the link.
    if (sel && !sel.isCollapsed && sel.containsNode(a, true)) return;
    if (pdfEl && pdfEl.contains(a)) {
      const info = linkInfo.get(a);
      if (info) followPdfLink(info);
      return; // PDF anchors never reach the generic branch
    }
    const href = a.getAttribute('href');
    if (href.startsWith('#')) {
      const el = href.length > 1 && resolveAnchor(href.slice(1), (id) => document.getElementById(id), (n) => content.contains(n));
      if (el) el.scrollIntoView();
      else if (href === '#') window.scrollTo(0, 0);
    } else {
      vscode.postMessage({ type: 'link', href });
    }
  });

  // ---- Inline Markdown block editor ----
  // Click a block: the extension sends its source lines, which replace the block in a textarea.
  // Esc, clicking away, leaving the panel or Cmd/Ctrl+S commits; the extension applies the edit and saves.
  // The text only ever goes through textarea.value and postMessage, never innerHTML.
  let editor = null; // { key, start, end, orig, block, host, ta } while a block is open
  let pendingRender = null; // newest render of the edited file that arrived meanwhile
  let asked = null; // { req, key, block } waiting for its source
  let editReq = 0;
  let clickTimer = 0;
  let downAt = null;
  const CONTROLS = 'a[href], button, input, textarea, select, summary, label, iframe, video, audio, .fdv-block-edit';

  content.addEventListener('mousedown', (e) => { downAt = { x: e.clientX, y: e.clientY }; });
  content.addEventListener('click', (e) => {
    clearTimeout(clickTimer);
    const el = e.target && e.target.closest ? e.target : null;
    const block = el && el.closest('[data-line-start]');
    const ok = shouldEditClick({
      editable, mode, editing: !!editor, button: e.button, detail: e.detail,
      mods: e.metaKey || e.ctrlKey || e.shiftKey || e.altKey,
      moved: downAt ? Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) : 0,
      inControl: !!(el && el.closest(CONTROLS)), hasBlock: !!block && content.contains(block),
    });
    downAt = null; // a drag that starts outside the page is caught by the selection check below
    if (!ok) return;
    const key = currentKey;
    // Wait a moment: a second click (double-click to select a word) or a selection cancels it.
    clickTimer = setTimeout(() => {
      const sel = window.getSelection();
      if ((sel && !sel.isCollapsed) || editor || key !== currentKey || !block.isConnected || !editable) return;
      const start = Number(block.dataset.lineStart);
      const end = Number(block.dataset.lineEnd);
      if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return;
      asked = { req: ++editReq, key, block };
      vscode.postMessage({ type: 'editStart', req: asked.req, key, start, end });
    }, 220);
  });

  function onEditSource(m) {
    const a = asked;
    asked = null;
    if (!a || m.req !== a.req || m.key !== currentKey || editor || mode !== 'md' || !a.block.isConnected) return;
    if (m.error || typeof m.text !== 'string' || !Number.isInteger(m.start) || !Number.isInteger(m.end)) return;
    const block = a.block;
    const host = document.createElement(block.tagName === 'LI' ? 'li' : 'div');
    host.className = 'fdv-block-edit';
    const ta = document.createElement('textarea');
    ta.value = m.text;
    ta.spellcheck = false;
    ta.setAttribute('aria-label', 'Markdown source of this block. Escape or click outside to save.');
    host.appendChild(ta);
    block.before(host);
    block.style.display = 'none';
    editor = { key: m.key, start: m.start, end: m.end, orig: m.text, block, host, ta };
    const grow = () => { ta.style.height = 'auto'; ta.style.height = (ta.scrollHeight + 2) + 'px'; };
    ta.addEventListener('input', grow);
    ta.addEventListener('keydown', (e) => {
      const save = (e.metaKey || e.ctrlKey) && !e.altKey && (e.key || '').toLowerCase() === 's';
      if (e.key === 'Escape' || save) {
        // stopPropagation: VS Code's own key handler must not also run (find bar, Save on the panel).
        e.preventDefault();
        e.stopPropagation();
        commitEdit();
      }
    });
    ta.addEventListener('blur', () => commitEdit());
    grow();
    ta.focus({ preventScroll: true });
  }

  function commitEdit() {
    if (!editor) return;
    const ed = editor;
    editor = null;
    const text = ed.ta.value;
    // Trailing newlines are dropped on write (the blank line after a block is not part of it).
    const changed = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '') !== ed.orig;
    const restore = () => { if (ed.host.isConnected) ed.host.remove(); ed.block.style.display = ''; };
    if (changed) {
      vscode.postMessage({ type: 'editBlock', key: ed.key, start: ed.start, end: ed.end, orig: ed.orig, text });
      // Keep the edited text on screen until the new render replaces the page (or the edit fails).
      ed.ta.readOnly = true;
      ed.host.classList.add('fdv-saving');
      setTimeout(restore, 3000);
    } else {
      restore();
    }
    if (pendingRender) { const r = pendingRender; pendingRender = null; applyRender(r); }
  }

  document.addEventListener('visibilitychange', () => { if (document.hidden) commitEdit(); });
  window.addEventListener('pagehide', () => commitEdit());
})();
