'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const squash = s => s.replace(/\s+/g, ' ').trim();

const XLINK_NS = 'http://www.w3.org/1999/xlink';
const EPUB_NS = 'http://www.idpf.org/2007/ops';
const COLORS = ['yellow', 'green', 'blue', 'pink'];
const SIZES = [14, 15, 16, 17, 18, 19, 20, 22, 24, 26, 28, 32];
const DEFAULTS = {
  size: 19,
  font: 'serif',
  leading: '1.65',
  spread: 'auto',
  justify: 'false',
  theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
};
const STRIP = 'script, iframe, object, embed, form, input, button, textarea, select, link, meta, style, base, noscript';
const DROP_PROPS = ['color', 'background', 'background-color', 'background-image', 'font-family', 'line-height',
  'columns', 'column-count', 'column-width', 'column-gap', 'position', 'top', 'right', 'bottom', 'left', 'z-index',
  'height', 'min-height', 'max-height', 'overflow', 'overflow-x', 'overflow-y'];
const DROP_ROOT = ['margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'padding', 'padding-top',
  'padding-right', 'padding-bottom', 'padding-left', 'width', 'max-width', 'min-width', 'font-size'];

const el = Object.fromEntries([
  'stage', 'pagewrap', 'viewport', 'content', 'ribbon', 'loading', 'prevBtn', 'nextBtn',
  'bookTitle', 'chapterTitle', 'notesBadge', 'bookmarkBtn', 'settingsBtn', 'helpBtn',
  'progress', 'progressFill', 'footLeft', 'footMid', 'footRight',
  'panel', 'panelClose', 'toc', 'annList', 'bmList', 'notesFilter',
  'searchForm', 'searchInput', 'searchMeta', 'searchList',
  'settings', 'sizeOut', 'selbar', 'noteTip',
  'noteDialog', 'noteForm', 'noteQuote', 'noteMeta', 'noteText', 'noteSwatches', 'noteDelete', 'noteCancel',
  'helpDialog', 'toast', 'toastText', 'toastAction',
  'ink', 'drawbar', 'drawBtn', 'inkUndo', 'inkClear', 'inkDone',
  'exportEpub', 'finishedRow', 'finishedBox', 'finishedNote', 'clubBtn', 'clubBadge', 'clubPop', 'showOthers', 'liveMode', 'people', 'livePill', 'mineFilter',
].map(id => [id, document.getElementById(id)]));

const book = { info: null, spine: [], titles: [], before: [], total: 1 };
let data = null;

const R = {
  index: -1,
  page: 0,
  pages: 1,
  step: 1,
  cols: 1,
  W: 1,
  H: 1,
  nodes: [],
  starts: [],
  text: '',
  pageMarks: [],
  pageStart: 0,
  pageEnd: 1,
  busy: false,
  pending: null,
};

const docCache = new Map();
const cssLoaded = new Set();

/* ---------- book files ---------- */

const CFG = Object.assign({
  book: '/api/book',
  state: '/api/state',
  notes: '/api/notes.md',
  files: '/book/',
  home: null,
  export: '/api/export.epub',
  finished: null,
  club: null,
}, window.READER_CONFIG || {});

const bookUrl = path => CFG.files + path.split('/').map(encodeURIComponent).join('/');
const docBase = path => new URL(bookUrl(path), location.origin);

function pathFromUrl(u) {
  if (u.origin !== location.origin || !u.pathname.startsWith(CFG.files)) return null;
  return u.pathname.slice(CFG.files.length).split('/').map(decodeURIComponent).join('/');
}

const spineIndexOf = path => book.spine.findIndex(s => s.href === path);
const currentHref = () => book.spine[R.index]?.href;

function loadDoc(path) {
  if (!docCache.has(path)) {
    const p = fetch(bookUrl(path))
      .then(r => { if (!r.ok) throw new Error(`${r.status} for ${path}`); return r.text(); })
      .then(t => prepareDoc(t, path))
      .catch(e => { docCache.delete(path); throw e; });
    docCache.set(path, p);
  }
  return docCache.get(path);
}

function prepareDoc(text, path) {
  let doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
  if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(text, 'text/html');
  const base = docBase(path);
  const css = [];
  for (const node of doc.querySelectorAll('link, style')) {
    if (node.localName === 'link') {
      if (/stylesheet/i.test(node.getAttribute('rel') || '') && node.getAttribute('href')) {
        css.push({ path: pathFromUrl(new URL(node.getAttribute('href'), base)) });
      }
    } else {
      css.push({ text: node.textContent, key: `${path}#style${css.length}` });
    }
  }
  const body = doc.body || doc.querySelector('body') || doc.documentElement;
  body.querySelectorAll(STRIP).forEach(n => n.remove());
  for (const n of body.querySelectorAll('*')) {
    for (const a of [...n.attributes]) if (/^on/i.test(a.name)) n.removeAttribute(a.name);
  }
  for (const img of body.querySelectorAll('img[src]')) {
    img.setAttribute('src', new URL(img.getAttribute('src'), base).href);
  }
  for (const im of body.querySelectorAll('image')) {
    const v = im.getAttributeNS(XLINK_NS, 'href') || im.getAttribute('href');
    if (v) {
      const abs = new URL(v, base).href;
      im.setAttributeNS(XLINK_NS, 'xlink:href', abs);
      im.setAttribute('href', abs);
    }
  }
  for (const a of body.querySelectorAll('a[href]')) {
    const raw = a.getAttribute('href').trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      a.setAttribute('data-external', '');
      continue;
    }
    const u = new URL(raw, base);
    const target = pathFromUrl(u);
    a.removeAttribute('href');
    if (target) a.setAttribute('data-goto', target + (u.hash || ''));
  }
  return { body, css, text: body.textContent };
}

async function ensureCss(doc) {
  const jobs = [];
  for (const c of doc.css) {
    if (c.path) {
      if (!c.path || cssLoaded.has(c.path)) continue;
      cssLoaded.add(c.path);
      jobs.push(fetch(bookUrl(c.path)).then(r => r.ok ? r.text() : '').then(t => addScopedCss(t, c.path, c.path)).catch(() => {}));
    } else if (!cssLoaded.has(c.key)) {
      cssLoaded.add(c.key);
      addScopedCss(c.text, c.key.split('#')[0], c.key);
    }
  }
  await Promise.all(jobs);
}

function addScopedCss(text, basePath, key) {
  if (!text) return;
  const sheet = new CSSStyleSheet();
  try { sheet.replaceSync(text); } catch { return; }
  const base = docBase(basePath);
  const out = [...sheet.cssRules].map(r => scopeRule(r, base)).filter(Boolean).join('\n');
  const style = document.createElement('style');
  style.dataset.bookCss = key;
  style.textContent = out;
  const first = document.head.querySelector('link[href$="style.css"]');
  document.head.insertBefore(style, first);
}

const fixUrls = (css, base) => css.replace(/url\((['"]?)(.*?)\1\)/g, (m, q, u) => {
  try { return `url("${new URL(u, base).href}")`; } catch { return m; }
});

function scopeRule(rule, base) {
  if (rule instanceof CSSStyleRule) {
    const selectors = rule.selectorText.split(',').map(s => {
      const rest = s.trim().replace(/^html\b\s*/i, '').replace(/^body\b\s*/i, '').trim();
      return rest ? `.book ${rest}` : '.book';
    });
    const style = rule.style;
    const floats = style.getPropertyValue('float') && style.getPropertyValue('float') !== 'none';
    for (const p of DROP_PROPS) if (!(floats && p === 'line-height')) style.removeProperty(p);
    if (selectors.includes('.book')) for (const p of DROP_ROOT) style.removeProperty(p);
    const css = style.cssText.trim();
    return css ? `${selectors.join(', ')} { ${fixUrls(css, base)} }` : '';
  }
  if (rule instanceof CSSMediaRule) {
    const inner = [...rule.cssRules].map(r => scopeRule(r, base)).filter(Boolean).join('\n');
    return inner ? `@media ${rule.conditionText} {\n${inner}\n}` : '';
  }
  if (typeof CSSSupportsRule !== 'undefined' && rule instanceof CSSSupportsRule) {
    const inner = [...rule.cssRules].map(r => scopeRule(r, base)).filter(Boolean).join('\n');
    return inner ? `@supports ${rule.conditionText} {\n${inner}\n}` : '';
  }
  if (rule instanceof CSSFontFaceRule) return fixUrls(rule.cssText, base);
  return '';
}

/* ---------- titles & progress ---------- */

const SMALL_WORDS = new Set('a an and as at but by for from in into nor of on or per the to vs via with'.split(' '));

function prettyLabel(s) {
  if (!s || /\p{Ll}/u.test(s)) return s || '';
  let n = 0;
  return s.toLowerCase().replace(/[\p{L}\p{N}][\p{L}\p{N}’']*/gu, (w, off, all) => {
    const first = n++ === 0;
    const afterBreak = /[:—–.?!]\s*$/.test(all.slice(0, off));
    if (!first && !afterBreak && SMALL_WORDS.has(w)) return w;
    if (/^(i|ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii)$/.test(w) && !first) return w.toUpperCase();
    return w[0].toUpperCase() + w.slice(1);
  });
}

function buildTitles() {
  const first = new Map();
  const walk = items => {
    for (const e of items) {
      if (e.href) {
        const p = e.href.split('#')[0];
        if (!first.has(p)) first.set(p, prettyLabel(e.label));
      }
      walk(e.children);
    }
  };
  walk(book.info.toc);
  let cur = '';
  book.titles = book.spine.map(s => (cur = first.get(s.href) ?? cur));
  let acc = 0;
  book.before = book.spine.map(s => { const b = acc; acc += s.size; return b; });
  book.total = Math.max(1, acc);
}

function printedPage(offset) {
  while (offset < R.text.length && /\s/.test(R.text[offset])) offset++;
  let label = null;
  for (const m of R.pageMarks) {
    if (m.offset <= offset) label = m.label;
    else break;
  }
  if (label) return label;
  for (let j = R.index - 1; j >= 0; j--) if (book.spine[j].lastPage) return book.spine[j].lastPage;
  return null;
}

function collectPageMarks() {
  R.pageMarks = [];
  for (const n of el.content.querySelectorAll('[id], [title], [role]')) {
    const type = n.getAttributeNS(EPUB_NS, 'type') || n.getAttribute('epub:type') || '';
    if (!/\bpagebreak\b/.test(type) && n.getAttribute('role') !== 'doc-pagebreak') continue;
    const label = n.getAttribute('title') || squash(n.textContent) || (n.id || '').replace(/^page_?/i, '');
    if (label) R.pageMarks.push({ offset: offsetOf(n, 0), label });
  }
  R.pageMarks.sort((a, b) => a.offset - b.offset);
}

/* ---------- text index & geometry ---------- */

function buildIndex() {
  R.nodes = [];
  R.starts = [];
  const parts = [];
  let pos = 0;
  const w = document.createTreeWalker(el.content, NodeFilter.SHOW_TEXT | 8);
  for (let n; (n = w.nextNode());) {
    R.nodes.push(n);
    R.starts.push(pos);
    parts.push(n.data);
    pos += n.data.length;
  }
  R.text = parts.join('');
}

function nodeIndexAt(offset) {
  let lo = 0, hi = R.starts.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (R.starts[mid] <= offset) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function offsetOf(node, off) {
  if (node.nodeType === Node.TEXT_NODE || node.nodeType === 4) {
    const k = R.nodes.indexOf(node);
    if (k >= 0) return R.starts[k] + off;
  }
  const r = document.createRange();
  r.setStart(el.content, 0);
  r.setEnd(node, off);
  return r.toString().length;
}

const contentLeft = () => el.content.getBoundingClientRect().left;
const contentTop = () => el.content.getBoundingClientRect().top;
const pageOfX = x => clamp(Math.floor((x + 2) / R.step), 0, R.pages - 1);

function visibleChar(offset) {
  if (!R.nodes.length) return null;
  const range = document.createRange();
  for (let k = nodeIndexAt(Math.max(0, offset)); k < R.nodes.length; k++) {
    const node = R.nodes[k];
    const from = Math.max(0, offset - R.starts[k]);
    const len = node.data.length;
    for (let i = from; i < Math.min(len, from + 80); i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const rects = range.getClientRects();
      if (rects.length && (rects[0].width > 0 || rects[0].height > 0)) return { offset: R.starts[k] + i, rect: rects[0] };
    }
  }
  return null;
}

const charRect = offset => visibleChar(offset)?.rect || null;

function pageOfOffset(offset) {
  const r = charRect(offset);
  if (r) return pageOfX(r.left - contentLeft());
  return offset <= 0 ? 0 : R.pages - 1;
}

function lastCharRect() {
  const range = document.createRange();
  for (let k = R.nodes.length - 1; k >= 0; k--) {
    const node = R.nodes[k];
    for (let i = node.data.length - 1; i >= 0 && i >= node.data.length - 80; i--) {
      if (/\s/.test(node.data[i])) continue;
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const rects = range.getClientRects();
      if (rects.length) return rects[rects.length - 1];
    }
  }
  return null;
}

function computePages() {
  const left = contentLeft();
  let maxX = 0;
  const r = lastCharRect();
  if (r) maxX = r.left - left;
  for (const m of el.content.querySelectorAll('img, svg, video, table, hr')) {
    const b = m.getBoundingClientRect();
    if (b.width || b.height) maxX = Math.max(maxX, b.left - left);
  }
  return Math.max(1, Math.floor((maxX + 2) / R.step) + 1);
}

function firstOffsetOfPage(p) {
  if (p <= 0) return 0;
  let lo = 0, hi = R.text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pageOfOffset(mid) >= p) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/* ---------- layout & rendering ---------- */

function settings() { return data.settings; }

function touchSettings() { data.settingsAt = Date.now(); }

function computeLayout() {
  const s = settings();
  const stageW = el.stage.clientWidth;
  const side = Math.round(clamp(stageW * 0.06, 64, 120));
  const avail = Math.max(200, stageW - 2 * side);
  let cols = s.spread === 'single' ? 1 : s.spread === 'double' ? 2 : (avail >= 940 ? 2 : 1);
  if (avail < 520) cols = 1;
  const gap = cols === 2 ? Math.round(clamp(avail * 0.06, 48, 96)) : 48;
  const measure = Math.round(s.size * 36);
  let W = Math.floor(cols === 1 ? Math.min(avail, measure) : Math.min(avail, 2 * measure + gap));
  if (cols === 2 && (W - gap) % 2) W -= 1;
  el.pagewrap.style.width = `${W}px`;
  const H = Math.floor(el.viewport.clientHeight);
  return { W, H, cols, gap };
}

function layoutNow() {
  if (R.index < 0) return;
  const { W, H, cols, gap } = computeLayout();
  R.cols = cols;
  R.step = W + gap;
  R.W = W;
  R.H = H;
  const st = el.content.style;
  st.width = `${W}px`;
  st.height = `${H}px`;
  st.columnCount = cols;
  st.columnWidth = `${(W - (cols - 1) * gap) / cols}px`;
  st.columnGap = `${gap}px`;
  st.setProperty('--page-h', `${H}px`);
  R.pages = computePages();
  renderInk();
}

function relayout() {
  if (R.index < 0 || R.busy) return;
  const keep = R.pageStart;
  layoutNow();
  goToPage(pageOfOffset(keep), { save: false });
}

let relayoutTimer = null;
function scheduleRelayout() {
  clearTimeout(relayoutTimer);
  relayoutTimer = setTimeout(relayout, 120);
}

function waitImages() {
  const imgs = $$('img', el.content).filter(i => !i.complete);
  if (!imgs.length) return Promise.resolve();
  const all = Promise.all(imgs.map(i => new Promise(res => {
    i.addEventListener('load', res, { once: true });
    i.addEventListener('error', res, { once: true });
  })));
  return Promise.race([all, sleep(3000)]);
}

async function renderChapter(i) {
  const item = book.spine[i];
  const doc = await loadDoc(item.href);
  await ensureCss(doc);
  const frag = document.createDocumentFragment();
  for (const n of doc.body.childNodes) frag.append(document.importNode(n, true));
  el.content.style.transform = 'translateX(0)';
  el.ink.style.transform = 'translateX(0)';
  el.content.replaceChildren(frag);
  R.index = i;
  R.page = 0;
  buildIndex();
  const imageOnly = !R.text.trim() && !!el.content.querySelector('img, svg');
  el.content.classList.toggle('image-page', imageOnly);
  for (const img of $$('img', el.content)) {
    img.draggable = false;
    if (!img.complete) img.addEventListener('load', scheduleRelayout, { once: true });
  }
  collectPageMarks();
  for (const a of data.annotations) if (a.href === item.href && anchorAnnotation(a)) paint(a);
  paintOthersHere();
  await waitImages();
  layoutNow();
  updateChrome();
  for (const j of [i + 1, i - 1, i + 2]) {
    const s = book.spine[j];
    if (s) loadDoc(s.href).then(ensureCss).catch(() => {});
  }
}

async function openChapter(i, opts = {}) {
  if (i < 0 || i >= book.spine.length) return;
  if (R.busy) { R.pending = [i, opts]; return; }
  R.busy = true;
  hideSelbar();
  try {
    if (i !== R.index || opts.reload) await renderChapter(i);
    else unpaint('__search');
    let p = 0;
    if (opts.page === 'last') p = R.pages - 1;
    else if (typeof opts.page === 'number') p = opts.page;
    else if (opts.offset != null) p = pageOfOffset(opts.offset);
    else if (opts.fraction != null) p = pageOfOffset(Math.floor(opts.fraction * R.text.length));
    else if (opts.anchor) {
      const t = el.content.querySelector(`[id="${CSS.escape(opts.anchor)}"], [name="${CSS.escape(opts.anchor)}"]`);
      if (t) p = pageOfX(t.getBoundingClientRect().left - contentLeft());
    }
    if (opts.hit) {
      wrapRange(opts.hit[0], opts.hit[1], () => {
        const m = document.createElement('mark');
        m.className = 'search-hit';
        m.dataset.id = '__search';
        return m;
      });
      buildIndex();
    }
    R.busy = false;
    goToPage(p, { broadcast: !opts.remote });
    if (opts.flash) flash(opts.flash);
    if (opts.flashOther) flashOther(opts.flashOther);
  } catch (e) {
    console.error(e);
    toast(`Couldn't open that part of the book (${e.message})`);
  } finally {
    R.busy = false;
    el.loading.hidden = true;
  }
  if (R.pending) {
    const [pi, po] = R.pending;
    R.pending = null;
    openChapter(pi, po);
  }
}

function goToPage(p, { save = true, broadcast = true } = {}) {
  R.page = clamp(p, 0, R.pages - 1);
  el.content.style.transform = `translateX(${-R.page * R.step}px)`;
  el.ink.style.transform = el.content.style.transform;
  R.pageStart = firstOffsetOfPage(R.page);
  R.pageEnd = R.page + 1 < R.pages ? firstOffsetOfPage(R.page + 1) : R.text.length + 1;
  if (save) {
    data.position = { href: currentHref(), offset: R.pageStart, at: Date.now() };
    data.progress = Math.round(bookFraction() * 1000) / 1000;
    scheduleSave(1500);
    if (broadcast) broadcastPage();
    if (R.index === book.spine.length - 1 && R.page === R.pages - 1) offerFinished();
  }
  const sel = getSelection();
  if (sel.rangeCount && !sel.isCollapsed && el.content.contains(sel.anchorNode)) sel.removeAllRanges();
  hideSelbar();
  hideTip();
  updateFooter();
  updateBookmarkState();
}

function next() {
  if (R.busy || R.index < 0) return;
  if (R.page < R.pages - 1) goToPage(R.page + 1);
  else if (R.index < book.spine.length - 1) openChapter(R.index + 1, { page: 0 });
}

function prev() {
  if (R.busy || R.index < 0) return;
  if (R.page > 0) goToPage(R.page - 1);
  else if (R.index > 0) openChapter(R.index - 1, { page: 'last' });
}

function goHref(href) {
  if (!href) return;
  const [path, frag] = href.split('#');
  const i = spineIndexOf(path);
  if (i < 0) return toast('That link points outside the book’s reading order');
  openChapter(i, frag ? { anchor: decodeURIComponent(frag) } : { page: 0 });
}

function chapterStep(dir) {
  const here = book.titles[R.index];
  let i = R.index + dir;
  if (dir > 0) while (i < book.spine.length - 1 && book.titles[i] === here) i++;
  else {
    while (i > 0 && book.titles[i] === here) i--;
    const t = book.titles[i];
    while (i > 0 && book.titles[i - 1] === t) i--;
  }
  if (i >= 0 && i < book.spine.length && i !== R.index) openChapter(i, { page: 0 });
}

/* ---------- chrome ---------- */

function updateChrome() {
  el.chapterTitle.textContent = book.titles[R.index] || '';
  updateTocCurrent();
}

function bookFraction() {
  const i = R.index;
  if (i < 0) return 0;
  if (i === book.spine.length - 1 && R.page === R.pages - 1) return 1;
  const frac = R.text.length ? R.pageStart / R.text.length : 0;
  return (book.before[i] + frac * book.spine[i].size) / book.total;
}

function updateFooter() {
  const i = R.index;
  const atEnd = i === book.spine.length - 1 && R.page === R.pages - 1;
  const pct = bookFraction();
  el.footLeft.textContent = book.titles[i] || '';
  el.footMid.textContent = R.pages > 1 ? `Page ${R.page + 1} of ${R.pages}` : '';
  const pp = printedPage(R.pageStart);
  el.footRight.textContent = `${pp ? `p. ${pp}  ·  ` : ''}${Math.floor(pct * 100)}%`;
  el.progressFill.style.width = `${pct * 100}%`;
  el.prevBtn.disabled = i === 0 && R.page === 0;
  el.nextBtn.disabled = atEnd;
}

function updateBadge() {
  const mine = data.annotations.length;
  const others = club.on && settings().showOthers ? club.anns.length : 0;
  const n = mine + others;
  el.notesBadge.hidden = !n;
  el.notesBadge.textContent = n > 99 ? '99+' : String(n);
  const btn = el.notesBadge.parentElement;
  btn.title = others
    ? `Highlights & notes (N): ${mine} yours · ${others} from others`
    : 'Highlights & notes (N)';
}

/* ---------- highlights ---------- */

function wrapRange(start, end, make) {
  const targets = [];
  for (let k = 0; k < R.nodes.length; k++) {
    const n = R.nodes[k];
    const s = R.starts[k];
    const e = s + n.data.length;
    if (e <= start) continue;
    if (s >= end) break;
    if (!n.data.trim() && isBlockish(n.parentElement)) continue;
    if (n.parentElement?.closest('svg')) continue;
    targets.push([n, Math.max(0, start - s), Math.min(n.data.length, end - s)]);
  }
  const marks = [];
  for (const [n, a, b] of targets) {
    if (b <= a) continue;
    let t = n;
    if (a > 0) t = t.splitText(a);
    if (b - a < t.data.length) t.splitText(b - a);
    const m = make();
    t.parentNode.insertBefore(m, t);
    m.append(t);
    marks.push(m);
  }
  return marks;
}

function isBlockish(node) {
  if (!node) return true;
  const d = getComputedStyle(node).display;
  return !d.startsWith('inline') && d !== 'contents' && d !== 'ruby';
}

const marksOf = id => $$(`mark[data-id="${CSS.escape(id)}"]`, el.content);
const annById = id => data.annotations.find(a => a.id === id);

function anchorAnnotation(a) {
  if (a.text && R.text.slice(a.start, a.end) === a.text) { delete a.orphan; return true; }
  if (a.text) {
    let best = -1;
    for (let i = R.text.indexOf(a.text); i !== -1; i = R.text.indexOf(a.text, i + 1)) {
      if (best < 0 || Math.abs(i - a.start) < Math.abs(best - a.start)) best = i;
    }
    if (best >= 0) {
      a.start = best;
      a.end = best + a.text.length;
      delete a.orphan;
      return true;
    }
  }
  a.orphan = true;
  return false;
}

function paint(a, reindex = true) {
  const marks = wrapRange(a.start, a.end, () => {
    const m = document.createElement('mark');
    m.dataset.id = a.id;
    return m;
  });
  decorate(a, marks);
  if (reindex) buildIndex();
}

function decorate(a, marks = marksOf(a.id)) {
  marks.forEach((m, k) => {
    m.className = `hl c-${a.color}${a.note ? ' has-note' : ''}${k === marks.length - 1 ? ' last' : ''}`;
  });
}

function unpaint(id) {
  const marks = marksOf(id);
  if (!marks.length) return;
  const parents = new Set();
  for (const m of marks) {
    parents.add(m.parentNode);
    m.replaceWith(...m.childNodes);
  }
  parents.forEach(p => p.normalize());
  buildIndex();
}

function flash(id) {
  const marks = marksOf(id);
  marks.forEach(m => m.classList.remove('flash'));
  void el.content.offsetWidth;
  marks.forEach(m => m.classList.add('flash'));
  setTimeout(() => marks.forEach(m => m.classList.remove('flash')), 1500);
}

function trimmedOffsets(range) {
  let start = offsetOf(range.startContainer, range.startOffset);
  let end = offsetOf(range.endContainer, range.endOffset);
  while (start < end && /\s/.test(R.text[start])) start++;
  while (end > start && /\s/.test(R.text[end - 1])) end--;
  return [start, end];
}

function createAnnotation(color, withNote = false) {
  if (!sel || sel.mode !== 'new') return;
  const [start, end] = sel.offsets;
  if (end <= start) return;
  const a = {
    id: uid(),
    href: currentHref(),
    start,
    end,
    text: R.text.slice(start, end),
    color,
    note: '',
    chapter: book.titles[R.index] || '',
    page: printedPage(start),
    created: Date.now(),
    updated: Date.now(),
  };
  data.annotations.push(a);
  paint(a);
  getSelection().removeAllRanges();
  hideSelbar();
  changed();
  if (withNote) openNoteEditor(a, true);
  return a;
}

function setColor(a, color) {
  a.color = color;
  a.updated = Date.now();
  decorate(a);
  changed();
}

function deleteAnnotation(a) {
  const idx = data.annotations.indexOf(a);
  if (idx < 0) return;
  data.annotations.splice(idx, 1);
  tombstone(a.id);
  if (a.href === currentHref()) unpaint(a.id);
  hideSelbar();
  changed();
  toast(a.note ? 'Highlight and note removed' : 'Highlight removed', 'Undo', () => {
    revive(a);
    data.annotations.splice(Math.min(idx, data.annotations.length), 0, a);
    if (a.href === currentHref() && anchorAnnotation(a)) paint(a);
    changed();
  });
}

function changed() {
  updateBadge();
  if (!el.panel.hidden && currentTab === 'notes') renderNotes();
  scheduleSave(300);
}

/* ---------- selection toolbar ---------- */

let sel = null;

function selectionRange() {
  const s = getSelection();
  if (!s.rangeCount || s.isCollapsed) return null;
  const r = s.getRangeAt(0);
  if (!el.content.contains(r.startContainer) || !el.content.contains(r.endContainer)) return null;
  if (!r.toString().trim()) return null;
  return r;
}

function placeBar(rect) {
  const bar = el.selbar;
  bar.hidden = false;
  const bw = bar.offsetWidth;
  const bh = bar.offsetHeight;
  const x = clamp(rect.left + rect.width / 2 - bw / 2, 8, innerWidth - bw - 8);
  let y = rect.top - bh - 10;
  if (y < 56) y = rect.bottom + 10;
  bar.style.left = `${x}px`;
  bar.style.top = `${Math.min(y, innerHeight - bh - 8)}px`;
}

function showSelbarForRange(range) {
  const offsets = trimmedOffsets(range);
  if (offsets[1] <= offsets[0]) return hideSelbar();
  clearActive();
  sel = { mode: 'new', offsets };
  $$('.sw', el.selbar).forEach(b => b.classList.remove('on'));
  $('[data-act="delete"]', el.selbar).hidden = true;
  $('[data-act="note"] span', el.selbar).textContent = 'Note';
  const rects = [...range.getClientRects()].filter(r => r.width > 0);
  placeBar(rects.length ? unionRect(rects) : range.getBoundingClientRect());
}

function showSelbarForAnn(a) {
  if (!a) return hideSelbar();
  clearActive();
  sel = { mode: 'ann', a };
  const marks = marksOf(a.id);
  marks.forEach(m => m.classList.add('active'));
  $$('.sw', el.selbar).forEach(b => b.classList.toggle('on', b.dataset.color === a.color));
  $('[data-act="delete"]', el.selbar).hidden = false;
  $('[data-act="note"] span', el.selbar).textContent = a.note ? 'Edit note' : 'Note';
  hideTip();
  placeBar(unionRect(marks.flatMap(m => [...m.getClientRects()])));
}

function unionRect(rects) {
  const vis = rects.filter(r => r.right > 0 && r.left < innerWidth);
  const list = vis.length ? vis : rects;
  const left = Math.min(...list.map(r => r.left));
  const right = Math.max(...list.map(r => r.right));
  const top = Math.min(...list.map(r => r.top));
  const bottom = Math.max(...list.map(r => r.bottom));
  return { left, right, top, bottom, width: right - left, height: bottom - top };
}

function clearActive() {
  $$('mark.hl.active', el.content).forEach(m => m.classList.remove('active'));
}

function hideSelbar() {
  el.selbar.hidden = true;
  sel = null;
  clearActive();
}

function selAction(act) {
  if (!sel) return;
  if (sel.mode === 'new') {
    if (act === 'note') createAnnotation('yellow', true);
    else if (act === 'copy') {
      copyText(R.text.slice(...sel.offsets));
      getSelection().removeAllRanges();
      hideSelbar();
    }
    return;
  }
  const a = sel.a;
  if (act === 'note') { hideSelbar(); openNoteEditor(a); }
  else if (act === 'copy') { copyText(a.text); hideSelbar(); }
  else if (act === 'delete') deleteAnnotation(a);
}

function copyText(t) {
  navigator.clipboard.writeText(squash(t)).then(() => toast('Copied'), () => toast('Couldn’t copy'));
}

/* ---------- note tooltip ---------- */

function showTip(a, mark) {
  if (!a?.note || (sel?.mode === 'ann' && sel.a === a)) return;
  showTipText(a.note, mark);
}

function showTipText(text, mark) {
  el.noteTip.textContent = text;
  el.noteTip.hidden = false;
  const r = mark.getBoundingClientRect();
  const w = el.noteTip.offsetWidth;
  const h = el.noteTip.offsetHeight;
  el.noteTip.style.left = `${clamp(r.left, 8, innerWidth - w - 8)}px`;
  el.noteTip.style.top = `${r.bottom + h + 12 < innerHeight ? r.bottom + 8 : r.top - h - 8}px`;
}

function hideTip() { el.noteTip.hidden = true; }

/* ---------- note dialog ---------- */

let editing = null;

function openNoteEditor(a, isNew = false) {
  editing = { a, color: a.color, isNew };
  el.noteQuote.textContent = squash(a.text);
  el.noteMeta.textContent = [a.chapter, a.page && `p. ${a.page}`].filter(Boolean).join('  ·  ');
  el.noteText.value = a.note || '';
  el.noteDialog.dataset.color = a.color;
  $$('.sw', el.noteSwatches).forEach(b => b.classList.toggle('on', b.dataset.color === a.color));
  el.noteDelete.hidden = isNew;
  el.noteDialog.showModal();
  el.noteText.focus();
  el.noteText.setSelectionRange(el.noteText.value.length, el.noteText.value.length);
}

function closeNoteEditor(saveIt) {
  if (!editing) return;
  const { a, color, isNew } = editing;
  editing = null;
  if (el.noteDialog.open) el.noteDialog.close();
  if (saveIt) {
    a.note = el.noteText.value.trim();
    a.color = color;
    a.updated = Date.now();
    if (a.href === currentHref()) decorate(a);
    changed();
  } else if (isNew && !a.note) {
    const idx = data.annotations.indexOf(a);
    if (idx >= 0) data.annotations.splice(idx, 1);
    tombstone(a.id);
    if (a.href === currentHref()) unpaint(a.id);
    changed();
  }
}

/* ---------- bookmarks ---------- */

const bookmarksHere = () => data.bookmarks.filter(b =>
  b.href === currentHref() && b.offset >= R.pageStart && b.offset < R.pageEnd);

function toggleBookmark() {
  if (R.index < 0) return;
  const here = bookmarksHere();
  if (here.length) {
    data.bookmarks = data.bookmarks.filter(b => !here.includes(b));
    here.forEach(b => tombstone(b.id));
    toast('Bookmark removed');
  } else {
    data.bookmarks.push({
      id: uid(),
      href: currentHref(),
      offset: R.pageStart,
      chapter: book.titles[R.index] || '',
      page: printedPage(R.pageStart),
      snippet: squash(R.text.slice(R.pageStart, R.pageStart + 200)).slice(0, 160),
      created: Date.now(),
      updated: Date.now(),
    });
    toast('Page bookmarked');
  }
  updateBookmarkState();
  if (!el.panel.hidden && currentTab === 'bookmarks') renderBookmarks();
  scheduleSave(300);
}

function updateBookmarkState() {
  const on = bookmarksHere().length > 0;
  el.bookmarkBtn.classList.toggle('on', on);
  el.ribbon.hidden = !on;
}

/* ---------- panel ---------- */

let currentTab = 'toc';
let notesFilter = 'all';

function openPanel(tab) {
  closeSettings();
  el.panel.hidden = false;
  setTab(tab);
}

function closePanel() { el.panel.hidden = true; }

function togglePanel(tab) {
  if (!el.panel.hidden && currentTab === tab) closePanel();
  else openPanel(tab);
}

function setTab(tab) {
  currentTab = tab;
  $$('[data-tab]', el.panel).forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $$('[data-body]', el.panel).forEach(b => b.classList.toggle('on', b.dataset.body === tab));
  if (tab === 'notes') renderNotes();
  if (tab === 'bookmarks') renderBookmarks();
  if (tab === 'toc') $('#toc a.current')?.scrollIntoView({ block: 'center' });
  if (tab === 'search') { el.searchInput.focus(); el.searchInput.select(); }
}

function renderToc() {
  const build = items => {
    const ol = document.createElement('ol');
    for (const e of items) {
      const li = document.createElement('li');
      if (e.children.length) li.className = 'part';
      const a = document.createElement('a');
      a.href = '#';
      a.textContent = prettyLabel(e.label);
      a.dataset.href = e.href || '';
      a.dataset.index = e.href ? spineIndexOf(e.href.split('#')[0]) : -1;
      li.append(a);
      if (e.children.length) li.append(build(e.children));
      ol.append(li);
    }
    return ol;
  };
  const toc = book.info.toc.length ? book.info.toc
    : book.spine.map((s, i) => ({ label: `Section ${i + 1}`, href: s.href, children: [] }));
  el.toc.replaceChildren(build(toc));
}

function updateTocCurrent() {
  let best = null;
  for (const a of $$('#toc a')) {
    a.classList.remove('current');
    const i = Number(a.dataset.index);
    if (i >= 0 && i <= R.index && (!best || i >= Number(best.dataset.index))) best = a;
  }
  best?.classList.add('current');
}

function spineOrder() { return new Map(book.spine.map((s, i) => [s.href, i])); }

function sortedAnnotations() {
  const order = spineOrder();
  return [...data.annotations].sort((x, y) => ((order.get(x.href) ?? 1e9) - (order.get(y.href) ?? 1e9)) || x.start - y.start);
}

function iconButton(icon, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.title = title;
  b.innerHTML = `<svg><use href="#${icon}"/></svg>`;
  b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
  return b;
}

function emptyState(text) {
  const li = document.createElement('li');
  li.className = 'empty';
  li.textContent = text;
  return li;
}

function renderNotes() {
  $$('button', el.notesFilter).forEach(b => b.classList.toggle('on', b.dataset.filter === notesFilter));
  const order = spineOrder();
  const others = club.on && settings().showOthers && notesFilter !== 'mine' ? club.anns : [];
  const list = [...sortedAnnotations(), ...others]
    .filter(a => notesFilter !== 'notes' || a.note)
    .sort((x, y) => ((order.get(x.href) ?? 1e9) - (order.get(y.href) ?? 1e9)) || x.start - y.start);
  if (!list.length) {
    el.annList.replaceChildren(emptyState(notesFilter === 'all'
      ? 'No highlights yet. Select text in the book to highlight it or add a note.'
      : 'No notes yet. Click a highlight and choose “Note”.'));
    return;
  }
  el.annList.replaceChildren(...list.map(a => {
    if (a.key) return otherItem(a);
    const li = document.createElement('li');
    li.className = `ann c-${a.color}${a.orphan ? ' orphan' : ''}`;
    const head = document.createElement('div');
    head.className = 'ann-head';
    const where = document.createElement('span');
    where.className = 'where';
    where.textContent = [a.chapter, a.page && `p. ${a.page}`].filter(Boolean).join('  ·  ');
    const actions = document.createElement('span');
    actions.className = 'ann-actions';
    actions.append(
      iconButton('i-pen', a.note ? 'Edit note' : 'Add note', () => openNoteEditor(a)),
      iconButton('i-copy', 'Copy', () => copyText(a.text + (a.note ? `\n\n${a.note}` : ''))),
      iconButton('i-trash', 'Delete', () => deleteAnnotation(a)),
    );
    head.append(where, actions);
    const q = document.createElement('div');
    q.className = 'ann-quote';
    q.textContent = squash(a.text);
    li.append(head, q);
    if (a.note) {
      const n = document.createElement('div');
      n.className = 'ann-note';
      n.textContent = a.note;
      li.append(n);
    }
    if (a.orphan) li.title = 'This passage could not be found in the book text anymore';
    li.addEventListener('click', () => {
      const i = spineIndexOf(a.href);
      if (i < 0) return;
      closePanel();
      openChapter(i, { offset: a.start, flash: a.id });
    });
    return li;
  }));
}

function otherItem(a) {
  const li = document.createElement('li');
  li.className = 'ann other';
  li.style.setProperty('--who-h', whoHue(a.byUser));
  const head = document.createElement('div');
  head.className = 'ann-head';
  const by = document.createElement('span');
  by.className = 'by';
  by.textContent = a.by;
  const where = document.createElement('span');
  where.className = 'where';
  where.textContent = [a.chapter, a.page && `p. ${a.page}`].filter(Boolean).join('  ·  ');
  const actions = document.createElement('span');
  actions.className = 'ann-actions';
  actions.append(iconButton('i-copy', 'Copy', () => copyText(a.text + (a.note ? `\n\n${a.note}` : ''))));
  head.append(by, where, actions);
  const q = document.createElement('div');
  q.className = 'ann-quote';
  q.textContent = squash(a.text || '');
  li.append(head, q);
  if (a.note) {
    const n = document.createElement('div');
    n.className = 'ann-note';
    n.textContent = a.note;
    li.append(n);
  }
  li.addEventListener('click', () => {
    const i = spineIndexOf(a.href);
    if (i < 0) return;
    closePanel();
    openChapter(i, { offset: a.start, flashOther: a.key });
  });
  return li;
}

function renderBookmarks() {
  const order = spineOrder();
  const list = [...data.bookmarks].sort((x, y) => ((order.get(x.href) ?? 1e9) - (order.get(y.href) ?? 1e9)) || x.offset - y.offset);
  if (!list.length) {
    el.bmList.replaceChildren(emptyState('No bookmarks yet. Press B or the bookmark button to mark the current page.'));
    return;
  }
  el.bmList.replaceChildren(...list.map(b => {
    const li = document.createElement('li');
    li.className = 'ann bm';
    const head = document.createElement('div');
    head.className = 'ann-head';
    const where = document.createElement('span');
    where.className = 'where';
    where.textContent = [b.chapter, b.page && `p. ${b.page}`].filter(Boolean).join('  ·  ');
    const actions = document.createElement('span');
    actions.className = 'ann-actions';
    actions.append(iconButton('i-trash', 'Remove bookmark', () => {
      data.bookmarks = data.bookmarks.filter(x => x !== b);
      tombstone(b.id);
      renderBookmarks();
      updateBookmarkState();
      scheduleSave(300);
    }));
    head.append(where, actions);
    const q = document.createElement('div');
    q.className = 'ann-quote';
    q.textContent = b.snippet ? `${b.snippet}…` : '(image)';
    li.append(head, q);
    li.addEventListener('click', () => {
      const i = spineIndexOf(b.href);
      if (i < 0) return;
      closePanel();
      openChapter(i, { offset: b.offset });
    });
    return li;
  }));
}

/* ---------- drawing ---------- */

const SVGNS = 'http://www.w3.org/2000/svg';
const INK_COLORS = ['ink', 'red', 'blue', 'green', 'orange'];
const INK_WIDTHS = { thin: 1.6, medium: 2.6, thick: 4.4 };
const MARKER_SCALE = 5.5;
const ink = { on: false, live: null, erasing: null, rendered: [], undo: [], frame: 0 };

const fontPx = () => Number(settings().size) || 19;
const r3 = n => Math.round(n * 1000) / 1000;

function inkSettings() {
  const s = settings();
  if (!s.ink || typeof s.ink !== 'object') s.ink = { tool: 'pen', color: 'ink', width: 'medium' };
  return s.ink;
}

function setDrawMode(on) {
  if (on && R.index < 0) return;
  ink.on = on;
  document.body.classList.toggle('drawing', on);
  el.drawbar.hidden = !on;
  el.drawBtn.classList.toggle('on', on);
  if (on) {
    getSelection().removeAllRanges();
    hideSelbar();
    hideTip();
    closePanel();
    closeSettings();
  } else {
    ink.live?.path.remove();
    ink.live = null;
    ink.erasing = null;
  }
  updateDrawbar();
}

function setInk(patch) {
  Object.assign(inkSettings(), patch);
  touchSettings();
  updateDrawbar();
  scheduleSave(800);
}

function updateDrawbar() {
  const s = inkSettings();
  $$('[data-tool]', el.drawbar).forEach(b => b.classList.toggle('on', b.dataset.tool === s.tool));
  $$('[data-ink]', el.drawbar).forEach(b => b.classList.toggle('on', b.dataset.ink === s.color));
  $$('[data-width]', el.drawbar).forEach(b => b.classList.toggle('on', b.dataset.width === s.width));
  el.drawbar.classList.toggle('erasing', s.tool === 'eraser');
  document.body.classList.toggle('erasing', ink.on && s.tool === 'eraser');
}

function pathD(pts) {
  const f = n => n.toFixed(1);
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  if (pts.length < 3) {
    for (const p of pts.slice(1)) d += ` L${f(p[0])} ${f(p[1])}`;
    return d;
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = pts[i];
    const [nx, ny] = pts[i + 1];
    d += ` Q${f(x)} ${f(y)} ${f((x + nx) / 2)} ${f((y + ny) / 2)}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L${f(last[0])} ${f(last[1])}`;
}

function streamline(raw, amount = 0.5) {
  const out = [];
  for (const q of raw) {
    const p = q[2] ?? 0.6;
    if (!out.length) { out.push([q[0], q[1], p]); continue; }
    const l = out[out.length - 1];
    out.push([l[0] + (q[0] - l[0]) * amount, l[1] + (q[1] - l[1]) * amount, l[2] + (p - l[2]) * 0.6]);
  }
  if (raw.length > 1) {
    const last = raw[raw.length - 1];
    out.push([last[0], last[1], out[out.length - 1][2]]);
  }
  return out;
}

function penOutline(raw, size) {
  const pts = streamline(raw, 0.55);
  const lens = [0];
  for (let i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = lens[lens.length - 1];
  if (total < size * 0.8) {
    const [x, y, p] = pts[0];
    const r = size / 2 * (0.6 + 0.5 * p);
    return Array.from({ length: 12 }, (_, k) => [x + r * Math.cos(k * Math.PI / 6), y + r * Math.sin(k * Math.PI / 6)]);
  }
  const taperIn = Math.min(total * 0.3, size * 3);
  const taperOut = Math.min(total * 0.4, size * 7);
  const ease = t => 1 - (1 - t) * (1 - t);
  const radius = i => {
    let r = size / 2 * (0.45 + 0.75 * pts[i][2]);
    const s = lens[i];
    const e = total - lens[i];
    if (s < taperIn) r *= 0.35 + 0.65 * ease(s / taperIn);
    if (e < taperOut) r *= 0.12 + 0.88 * ease(e / taperOut);
    return Math.max(r, 0.25);
  };
  const left = [];
  const right = [];
  const normals = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    const r = radius(i);
    const [x, y] = pts[i];
    normals.push([dx, dy, r]);
    left.push([x - dy * r, y + dx * r]);
    right.push([x + dy * r, y - dx * r]);
  }
  const cap = (i, sign) => {
    const [dx, dy, r] = normals[i];
    const [x, y] = pts[i];
    const out = [];
    for (let k = 1; k < 6; k++) {
      const t = k / 6 * Math.PI;
      const nx = -dy * Math.cos(t) + dx * Math.sin(t);
      const ny = dx * Math.cos(t) + dy * Math.sin(t);
      out.push([x + sign * nx * r, y + sign * ny * r]);
    }
    return out;
  };
  return [...left, ...cap(pts.length - 1, 1), ...right.reverse(), ...cap(0, -1)];
}

function closedD(poly) {
  const n = poly.length;
  if (n < 3) return '';
  const f = v => v.toFixed(2);
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const m0 = mid(poly[0], poly[1]);
  let d = `M${f(m0[0])} ${f(m0[1])}`;
  for (let i = 1; i <= n; i++) {
    const a = poly[i % n];
    const m = mid(a, poly[(i + 1) % n]);
    d += ` Q${f(a[0])} ${f(a[1])} ${f(m[0])} ${f(m[1])}`;
  }
  return `${d} Z`;
}

function inkD(tool, widthPx, pts) {
  return tool === 'marker' ? pathD(streamline(pts, 0.4)) : closedD(penOutline(pts, widthPx));
}

function strokePath(color, tool, widthPx, pts) {
  const path = document.createElementNS(SVGNS, 'path');
  const marker = tool === 'marker';
  path.setAttribute('class', `k-${INK_COLORS.includes(color) ? color : 'ink'} ${marker ? 'marker' : 'pen'}`);
  if (marker) path.setAttribute('stroke-width', widthPx.toFixed(2));
  path.setAttribute('d', inkD(tool, widthPx, pts));
  return path;
}

function straighten(pts) {
  const a = pts[0];
  const b = pts[pts.length - 1];
  const steps = Math.max(2, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / 6));
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, 0.7];
  });
}

const INK_DEFS = `<defs><filter id="inkRough" x="-20%" y="-50%" width="140%" height="200%">
  <feTurbulence type="fractalNoise" baseFrequency="1.2" numOctaves="2" seed="7" result="noise"/>
  <feDisplacementMap in="SourceGraphic" in2="noise" scale="1.3" xChannelSelector="R" yChannelSelector="G"/>
</filter></defs>`;

function renderInk() {
  const svg = el.ink;
  svg.innerHTML = INK_DEFS;
  ink.rendered = [];
  if (R.index < 0 || !data) return;
  svg.setAttribute('width', String(R.pages * R.step));
  svg.setAttribute('height', String(R.H));
  svg.style.width = `${R.pages * R.step}px`;
  svg.style.height = `${R.H}px`;
  const href = currentHref();
  const fs = fontPx();
  const cl = contentLeft();
  const ct = contentTop();
  const pointsOf = d => {
    if (d.href !== href || !Array.isArray(d.points) || !d.points.length) return null;
    if (d.anchor == null) {
      const page = Math.min(d.page || 0, R.pages - 1);
      return d.points.map(([x, y, p]) => [page * R.step + x * R.W, y * R.H, p ?? 0.6]);
    }
    const r = charRect(d.anchor);
    if (!r) return null;
    const ax = r.left - cl;
    const ay = r.top - ct;
    return d.points.map(([x, y, p]) => [ax + x * fs, ay + y * fs, p ?? 0.6]);
  };
  if (club.on && settings().showOthers) {
    for (const d of club.drawings) {
      const pts = pointsOf(d);
      if (!pts) continue;
      const path = strokePath(d.color, d.tool, d.w * fs, pts);
      path.classList.add('other');
      svg.append(path);
    }
  }
  for (const d of data.drawings) {
    const pts = pointsOf(d);
    if (!pts) continue;
    const path = strokePath(d.color, d.tool, d.w * fs, pts);
    path.dataset.id = d.id;
    svg.append(path);
    ink.rendered.push({ d, pts, path });
  }
  if (ink.live) svg.append(ink.live.path);
}

function toContent(e) {
  return { x: e.clientX - contentLeft(), y: e.clientY - contentTop() };
}

function anchorAt(cx, cy) {
  if (!R.text.trim()) return null;
  const clientX = cx + contentLeft();
  const clientY = cy + contentTop();
  el.ink.style.pointerEvents = 'none';
  let node = null;
  let off = 0;
  try {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(clientX, clientY);
      if (p) { node = p.offsetNode; off = p.offset; }
    } else if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(clientX, clientY);
      if (r) { node = r.startContainer; off = r.startOffset; }
    }
  } finally {
    el.ink.style.pointerEvents = '';
  }
  const offset = node && el.content.contains(node) ? offsetOf(node, off) : R.pageStart;
  let v = visibleChar(offset);
  if (!v || pageOfX(v.rect.left - contentLeft()) !== R.page) v = visibleChar(R.pageStart);
  if (!v || pageOfX(v.rect.left - contentLeft()) !== R.page) return null;
  return { offset: v.offset, x: v.rect.left - contentLeft(), y: v.rect.top - contentTop() };
}

function makeDrawing(live) {
  const fs = fontPx();
  const xs = live.pts.map(p => p[0]);
  const ys = live.pts.map(p => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const d = {
    id: uid(),
    href: currentHref(),
    tool: live.tool,
    color: live.color,
    w: r3(live.w),
    chapter: book.titles[R.index] || '',
    created: Date.now(),
    updated: Date.now(),
  };
  const a = anchorAt(cx, cy);
  if (a) {
    d.anchor = a.offset;
    d.points = live.pts.map(([x, y, p]) => [r3((x - a.x) / fs), r3((y - a.y) / fs), Math.round(p * 100) / 100]);
  } else {
    d.anchor = null;
    d.page = R.page;
    d.points = live.pts.map(([x, y, p]) => [r3((x - R.page * R.step) / R.W), r3(y / R.H), Math.round(p * 100) / 100]);
  }
  return d;
}

function inkDown(e) {
  if (!ink.on || R.busy) return;
  const eraserButton = e.button === 5 || (e.buttons & 32);
  if (e.button !== 0 && !eraserButton) return;
  e.preventDefault();
  el.ink.setPointerCapture(e.pointerId);
  const s = inkSettings();
  const p = toContent(e);
  if (s.tool === 'eraser' || eraserButton) {
    ink.erasing = { id: e.pointerId, removed: [], last: p };
    eraseAt(p);
    return;
  }
  const w = (INK_WIDTHS[s.width] || INK_WIDTHS.medium) / 19 * (s.tool === 'marker' ? MARKER_SCALE : 1);
  const pen = e.pointerType === 'pen' && e.pressure > 0;
  const pressure = pen ? e.pressure ** 0.8 : 0.55;
  const pts = [[p.x, p.y, pressure]];
  const path = strokePath(s.color, s.tool, w * fontPx(), pts);
  el.ink.append(path);
  ink.live = { id: e.pointerId, path, pts, tool: s.tool, color: s.color, w, pen, t: e.timeStamp, p: pressure };
}

function livePressure(L, ev, dist) {
  if (L.pen && ev.pressure > 0) {
    L.p += (ev.pressure ** 0.8 - L.p) * 0.5;
  } else {
    const v = dist / Math.max(1, ev.timeStamp - L.t);
    L.p += (clamp(1.1 - v * 0.45, 0.25, 1) - L.p) * 0.3;
  }
  L.t = ev.timeStamp;
  return L.p;
}

function inkMove(e) {
  if (ink.erasing && e.pointerId === ink.erasing.id) {
    for (const ev of e.getCoalescedEvents?.() || [e]) {
      const p = toContent(ev);
      const last = ink.erasing.last;
      const steps = Math.max(1, Math.ceil(Math.hypot(p.x - last.x, p.y - last.y) / 4));
      for (let i = 1; i <= steps; i++) eraseAt({ x: last.x + (p.x - last.x) * i / steps, y: last.y + (p.y - last.y) * i / steps });
      ink.erasing.last = p;
    }
    return;
  }
  const L = ink.live;
  if (!L || e.pointerId !== L.id) return;
  for (const ev of e.getCoalescedEvents?.() || [e]) {
    const p = toContent(ev);
    const last = L.pts[L.pts.length - 1];
    const dist = Math.hypot(p.x - last[0], p.y - last[1]);
    if (dist >= 1.5) L.pts.push([p.x, p.y, livePressure(L, ev, dist)]);
  }
  L.shift = e.shiftKey;
  if (!ink.frame) {
    ink.frame = requestAnimationFrame(() => {
      ink.frame = 0;
      const live = ink.live;
      if (!live) return;
      const pts = live.shift && live.pts.length > 1 ? straighten(live.pts) : live.pts;
      live.path.setAttribute('d', inkD(live.tool, live.w * fontPx(), pts));
    });
  }
}

function inkUp(e) {
  if (ink.erasing && e.pointerId === ink.erasing.id) {
    if (ink.erasing.removed.length) {
      pushUndo({ erase: ink.erasing.removed });
      scheduleSave(300);
    }
    ink.erasing = null;
    return;
  }
  const L = ink.live;
  if (!L || e.pointerId !== L.id) return;
  ink.live = null;
  L.path.remove();
  if (e.type === 'pointercancel') return;
  if ((e.shiftKey || L.shift) && L.pts.length > 1) L.pts = straighten(L.pts);
  if (L.pts.length === 1) L.pts.push([L.pts[0][0] + 0.05, L.pts[0][1], L.pts[0][2]]);
  const d = makeDrawing(L);
  data.drawings.push(d);
  pushUndo({ add: [d] });
  renderInk();
  scheduleSave(300);
}

function distToPolyline(p, pts) {
  let best = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1] || a;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = dx * dx + dy * dy;
    const t = len ? clamp(((p.x - a[0]) * dx + (p.y - a[1]) * dy) / len, 0, 1) : 0;
    best = Math.min(best, Math.hypot(p.x - (a[0] + t * dx), p.y - (a[1] + t * dy)));
  }
  return best;
}

function eraseAt(p) {
  const fs = fontPx();
  for (const item of [...ink.rendered]) {
    if (distToPolyline(p, item.pts) > 7 + item.d.w * fs / 2) continue;
    const i = data.drawings.indexOf(item.d);
    if (i >= 0) data.drawings.splice(i, 1);
    tombstone(item.d.id);
    item.path.remove();
    ink.rendered.splice(ink.rendered.indexOf(item), 1);
    ink.erasing?.removed.push(item.d);
  }
}

function pushUndo(entry) {
  ink.undo.push(entry);
  if (ink.undo.length > 300) ink.undo.shift();
}

function inkUndo() {
  const entry = ink.undo.pop();
  if (!entry) return toast('Nothing to undo');
  for (const d of entry.add || []) {
    const i = data.drawings.indexOf(d);
    if (i >= 0) data.drawings.splice(i, 1);
    tombstone(d.id);
  }
  for (const d of entry.erase || []) {
    revive(d);
    if (!data.drawings.includes(d)) data.drawings.push(d);
  }
  renderInk();
  scheduleSave(300);
}

function clearPageInk() {
  const lo = R.page * R.step - 4;
  const hi = R.page * R.step + R.W + 4;
  const items = ink.rendered.filter(it => it.pts.some(([x]) => x >= lo && x <= hi)).map(it => it.d);
  if (!items.length) return toast('Nothing drawn on this page');
  data.drawings = data.drawings.filter(d => !items.includes(d));
  items.forEach(d => tombstone(d.id));
  pushUndo({ erase: items });
  renderInk();
  scheduleSave(300);
  toast(`Erased ${items.length} stroke${items.length === 1 ? '' : 's'}`, 'Undo', inkUndo);
}

/* ---------- book club ---------- */

const club = { on: !!CFG.club, client: uid(), anns: [], drawings: [], people: [], es: null, timer: null, leader: null };

const whoHue = s => [...String(s || '')].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 360, 7);
const initialsOf = name => String(name).split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';

function initClub() {
  if (!club.on) return;
  el.clubBtn.hidden = false;
  el.mineFilter.hidden = false;
  renderFinished();
  el.showOthers.checked = !!settings().showOthers;
  el.liveMode.checked = !!settings().live;
  connectEvents();
  if (settings().showOthers) loadOthers();
  renderPeople();
}

function connectEvents() {
  club.es?.close();
  const live = settings().live ? '&live=1' : '';
  const es = new EventSource(`${CFG.club.events}?client=${encodeURIComponent(club.client)}${live}`);
  club.es = es;
  es.addEventListener('presence', e => {
    club.people = JSON.parse(e.data).people || [];
    renderPeople();
  });
  es.addEventListener('page', e => onRemotePage(JSON.parse(e.data)));
  es.addEventListener('changed', e => {
    const d = JSON.parse(e.data);
    if (d.client === club.client) return;
    const me = club.people.find(p => p.client === club.client)?.user;
    if (!me || d.user === me) pullOwnState();
    if (d.user !== me && settings().showOthers) {
      clearTimeout(club.timer);
      club.timer = setTimeout(loadOthers, 200);
    }
  });
  es.addEventListener('open', () => pullOwnState());
}

async function loadOthers() {
  if (!club.on) return;
  if (settings().showOthers) {
    try {
      const list = await getJSON(CFG.club.others);
      club.anns = list.flatMap(o => (o.annotations || []).filter(a => a && a.href && a.text)
        .map(a => ({ ...a, key: `${o.user}:${a.id}`, by: o.name, byUser: o.user })));
      club.drawings = list.flatMap(o => (o.drawings || []).filter(d => d && d.href)
        .map(d => ({ ...d, by: o.name, byUser: o.user })));
    } catch {
      return;
    }
  } else {
    club.anns = [];
    club.drawings = [];
  }
  repaintOthers();
}

function unpaintOthers() {
  const marks = $$('mark.other', el.content);
  if (!marks.length) return;
  const parents = new Set();
  for (const m of marks) {
    parents.add(m.parentNode);
    m.replaceWith(...m.childNodes);
  }
  parents.forEach(p => p.isConnected && p.normalize());
  buildIndex();
}

function paintOthersHere() {
  if (!club.on || !settings().showOthers || R.index < 0) return;
  const href = currentHref();
  for (const a of club.anns) {
    if (a.href !== href || !anchorAnnotation(a)) continue;
    const marks = wrapRange(a.start, a.end, () => {
      const m = document.createElement('mark');
      m.className = 'hl other';
      m.dataset.other = a.key;
      m.style.setProperty('--who-h', whoHue(a.byUser));
      return m;
    });
    marks.forEach((m, k) => {
      if (a.note) m.classList.add('has-note');
      if (k === marks.length - 1) m.classList.add('last');
    });
    buildIndex();
  }
}

function repaintOthers() {
  if (R.index < 0) return;
  unpaintOthers();
  paintOthersHere();
  renderInk();
  updateBadge();
  if (!el.panel.hidden && currentTab === 'notes') renderNotes();
}

function flashOther(key) {
  const marks = $$(`mark.other[data-other="${CSS.escape(key)}"]`, el.content);
  marks.forEach(m => m.classList.add('flash'));
  setTimeout(() => marks.forEach(m => m.classList.remove('flash')), 1500);
}

function broadcastPage() {
  if (!club.on || !settings().live || R.index < 0) return;
  fetch(CFG.club.live, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: club.client, type: 'page', href: currentHref(), offset: R.pageStart }),
  }).catch(() => {});
}

function onRemotePage(d) {
  if (!settings().live || d.client === club.client) return;
  const i = spineIndexOf(d.href);
  if (i < 0) return;
  club.leader = d.name;
  renderPeople();
  if (i === R.index && d.offset >= R.pageStart && d.offset < R.pageEnd) return;
  if (d.join) toast(`Joined ${d.name} on Live`);
  openChapter(i, { offset: d.offset, remote: true });
}

function renderPeople() {
  if (!club.on) return;
  const me = club.people.find(p => p.client === club.client)?.user;
  const users = new Map();
  for (const p of club.people) {
    const u = users.get(p.user) || { name: p.name, user: p.user, live: false };
    u.live ||= p.live;
    users.set(p.user, u);
  }
  const list = [...users.values()].sort((a, b) => (b.user === me) - (a.user === me) || a.name.localeCompare(b.name));
  el.people.replaceChildren(...list.map(u => {
    const li = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = 'who-dot';
    dot.style.setProperty('--who-h', whoHue(u.user));
    dot.textContent = initialsOf(u.name);
    const name = document.createElement('span');
    name.textContent = u.name;
    li.append(dot, name);
    if (u.user === me) {
      const you = document.createElement('span');
      you.className = 'you';
      you.textContent = '(you)';
      li.append(you);
    }
    if (u.live) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = 'LIVE';
      li.append(tag);
    }
    return li;
  }));
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'you';
    li.textContent = 'Connecting…';
    el.people.append(li);
  }
  const others = list.filter(u => u.user !== me).length;
  el.clubBadge.hidden = !others;
  el.clubBadge.textContent = String(others);
  el.livePill.hidden = !settings().live;
  el.livePill.textContent = club.leader ? `Live · ${club.leader}` : 'Live';
  el.livePill.title = club.leader ? `Last page turn by ${club.leader}` : 'Pages turn together with everyone on Live';
}

let finishOffered = false;

function renderFinished() {
  if (!CFG.finished) return;
  el.finishedRow.hidden = false;
  el.finishedBox.checked = !!CFG.finished.at;
  el.finishedNote.textContent = CFG.finished.at
    ? `Finished on ${new Date(CFG.finished.at * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}.`
    : 'Shows a check mark on your avatar on the shelf.';
}

async function setFinished(on) {
  if (!CFG.finished) return;
  try {
    const r = await fetch(CFG.finished.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ finished: on }),
    });
    if (!r.ok) throw new Error(String(r.status));
    CFG.finished.at = (await r.json()).finishedAt;
    toast(CFG.finished.at ? 'Marked as finished 🎉' : 'No longer marked as finished');
  } catch {
    toast('Couldn’t save that, try again');
  }
  renderFinished();
}

function offerFinished() {
  if (!CFG.finished || CFG.finished.at || finishOffered) return;
  finishOffered = true;
  setTimeout(() => toast('You reached the end of the book.', 'Mark as finished', () => setFinished(true)), 400);
}

function setShowOthers(on) {
  settings().showOthers = on;
  touchSettings();
  el.showOthers.checked = on;
  scheduleSave(500);
  loadOthers();
}

function setLive(on) {
  settings().live = on;
  touchSettings();
  el.liveMode.checked = on;
  club.leader = null;
  scheduleSave(500);
  connectEvents();
  renderPeople();
  if (on) {
    toast('Live is on: pages turn together with everyone else on Live');
    if (!settings().showOthers) setShowOthers(true);
    setTimeout(broadcastPage, 600);
  }
}

/* ---------- EPUB export ---------- */

const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const STRIP_TAGS = new Set(STRIP.split(',').map(s => s.trim()));
const INLINE_TAGS = new Set('a abbr b bdi bdo cite code dfn em i kbd mark q s samp small span strong sub sup time u var ruby rb rt'.split(' '));
const EXPORT_CSS = `.epubreader-hl { background-color: rgba(255, 208, 0, 0.42); }
.epubreader-hl.hl-green { background-color: rgba(90, 200, 110, 0.38); }
.epubreader-hl.hl-blue { background-color: rgba(80, 150, 240, 0.32); }
.epubreader-hl.hl-pink { background-color: rgba(240, 90, 160, 0.32); }
.epubreader-ref { font-size: 0.7em; line-height: 0; vertical-align: super; }
.epubreader-ref a { text-decoration: none; }
.epubreader-notes h1 { margin: 0 0 0.4em; }
.epubreader-notes h2 { margin: 1.6em 0 0.6em; font-size: 1.1em; }
.epubreader-meta { color: #777777; font-size: 0.85em; margin: 0 0 1.5em; }
.epubreader-entry { margin: 0 0 1.3em; padding: 0 0 0 0.8em; border-left: 3px solid #f2c400; }
.epubreader-entry.hl-green { border-left-color: #4fb866; }
.epubreader-entry.hl-blue { border-left-color: #4a8fe6; }
.epubreader-entry.hl-pink { border-left-color: #e45c9f; }
.epubreader-quote { font-style: italic; margin: 0 0 0.3em; }
.epubreader-note { margin: 0 0 0.3em; }
.epubreader-where { font-size: 0.8em; margin: 0; }
`;

function relPath(fromFile, toFile) {
  const a = fromFile.split('/').slice(0, -1);
  const b = toFile.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i).map(encodeURIComponent)].join('/');
}

function xmlTextIndex(body) {
  const nodes = [];
  const starts = [];
  const parts = [];
  let pos = 0;
  const w = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT | 8, {
    acceptNode(n) {
      for (let p = n.parentNode; p && p !== body; p = p.parentNode) {
        if (STRIP_TAGS.has(p.localName)) return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n; (n = w.nextNode());) {
    nodes.push(n);
    starts.push(pos);
    parts.push(n.data);
    pos += n.data.length;
  }
  return { nodes, starts, text: parts.join('') };
}

function xmlWrap(idx, start, end, make) {
  const targets = [];
  for (let k = 0; k < idx.nodes.length; k++) {
    const n = idx.nodes[k];
    const s = idx.starts[k];
    const e = s + n.data.length;
    if (e <= start) continue;
    if (s >= end) break;
    if (!n.data.trim() && !INLINE_TAGS.has(n.parentNode?.localName)) continue;
    if (n.parentNode?.namespaceURI !== XHTML_NS) continue;
    targets.push([n, Math.max(0, start - s), Math.min(n.data.length, end - s)]);
  }
  const spans = [];
  for (const [n, a, b] of targets) {
    if (b <= a) continue;
    let t = n;
    if (a > 0) t = t.splitText(a);
    if (b - a < t.data.length) t.splitText(b - a);
    const span = make();
    t.parentNode.insertBefore(span, t);
    span.append(t);
    spans.push(span);
  }
  return spans;
}

function locateIn(text, a) {
  if (text.slice(a.start, a.end) === a.text) return [a.start, a.end];
  let best = -1;
  for (let i = text.indexOf(a.text); i !== -1; i = text.indexOf(a.text, i + 1)) {
    if (best < 0 || Math.abs(i - a.start) < Math.abs(best - a.start)) best = i;
  }
  return best < 0 ? null : [best, best + a.text.length];
}

function serializeXhtml(doc) {
  const out = new XMLSerializer().serializeToString(doc);
  return out.startsWith('<?xml') ? out : `<?xml version="1.0" encoding="utf-8"?>\n${out}`;
}

async function buildExport() {
  const anns = sortedAnnotations().filter(a => a.text);
  if (!anns.length) throw new Error('there are no highlights to put in it yet');
  const opfDir = (book.info.opf || '').split('/').slice(0, -1).join('/');
  const inBase = name => (opfDir ? `${opfDir}/${name}` : name);
  const notesPath = inBase('epubreader-notes.xhtml');
  const cssPath = inBase('epubreader-highlights.css');

  const numbers = new Map();
  for (const a of anns) if (a.note) numbers.set(a.id, numbers.size + 1);
  const placed = new Set();
  const chapters = {};
  const byHref = new Map();
  for (const a of anns) {
    if (!byHref.has(a.href)) byHref.set(a.href, []);
    byHref.get(a.href).push(a);
  }

  for (const [href, list] of byHref) {
    if (spineIndexOf(href) < 0) continue;
    const raw = await (await fetch(bookUrl(href))).text();
    const doc = new DOMParser().parseFromString(raw, 'application/xhtml+xml');
    if (doc.getElementsByTagName('parsererror').length) continue;
    const body = doc.getElementsByTagNameNS(XHTML_NS, 'body')[0];
    if (!body) continue;
    const refs = [];
    for (const a of list) {
      const idx = xmlTextIndex(body);
      const at = locateIn(idx.text, a);
      if (!at) continue;
      const spans = xmlWrap(idx, at[0], at[1], () => {
        const s = doc.createElementNS(XHTML_NS, 'span');
        s.setAttribute('class', `epubreader-hl hl-${a.color}`);
        return s;
      });
      if (!spans.length) continue;
      spans[0].setAttribute('id', `hl-${a.id}`);
      placed.add(a.id);
      if (a.note) refs.push([a, spans[spans.length - 1]]);
    }
    for (const [a, span] of refs.reverse()) {
      let last = span;
      while (last.parentNode?.localName === 'span' && /\bepubreader-hl\b/.test(last.parentNode.getAttribute('class') || '')
        && last.parentNode.lastChild === last) last = last.parentNode;
      const sup = doc.createElementNS(XHTML_NS, 'sup');
      sup.setAttribute('class', 'epubreader-ref');
      const link = doc.createElementNS(XHTML_NS, 'a');
      link.setAttributeNS(EPUB_NS, 'epub:type', 'noteref');
      link.setAttribute('href', `${relPath(href, notesPath)}#note-${a.id}`);
      link.setAttribute('id', `ref-${a.id}`);
      link.textContent = `[${numbers.get(a.id)}]`;
      sup.append(link);
      last.parentNode.insertBefore(sup, last.nextSibling);
    }
    let head = doc.getElementsByTagNameNS(XHTML_NS, 'head')[0];
    if (!head) {
      head = doc.createElementNS(XHTML_NS, 'head');
      doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
    }
    const css = doc.createElementNS(XHTML_NS, 'link');
    css.setAttribute('rel', 'stylesheet');
    css.setAttribute('type', 'text/css');
    css.setAttribute('href', relPath(href, cssPath));
    head.append(css);
    chapters[href] = serializeXhtml(doc);
  }

  const notes = new DOMParser().parseFromString(
    '<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" '
    + 'xmlns:epub="http://www.idpf.org/2007/ops"><head><meta charset="utf-8"/><title></title></head><body></body></html>',
    'application/xhtml+xml');
  const x = (tag, attrs = {}, ...children) => {
    const e = notes.createElementNS(XHTML_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'epub:type') e.setAttributeNS(EPUB_NS, k, v);
      else e.setAttribute(k, v);
    }
    e.append(...children);
    return e;
  };
  if (book.info.language) notes.documentElement.setAttribute('xml:lang', book.info.language);
  notes.querySelector('title').textContent = 'Highlights & notes';
  notes.querySelector('head').append(x('link', { rel: 'stylesheet', type: 'text/css', href: 'epubreader-highlights.css' }));
  const section = x('section', { 'epub:type': 'appendix', class: 'epubreader-notes', id: 'epubreader-notes' });
  const noteCount = anns.filter(a => a.note).length;
  const date = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  let meta = `${anns.length} highlight${anns.length === 1 ? '' : 's'}, ${noteCount} note${noteCount === 1 ? '' : 's'} · exported ${date}`;
  if (data.drawings.length) meta += ' · drawings are not included';
  section.append(x('h1', {}, 'Highlights & notes'), x('p', { class: 'epubreader-meta' }, meta));
  let chapter = null;
  for (const a of anns) {
    if (a.chapter !== chapter) {
      chapter = a.chapter;
      section.append(x('h2', {}, chapter || 'Untitled'));
    }
    const entry = x('div', { class: `epubreader-entry hl-${a.color}`, id: a.note ? `note-${a.id}` : `entry-${a.id}` });
    entry.append(x('p', { class: 'epubreader-quote' }, `“${squash(a.text)}”`));
    if (a.note) {
      for (const line of a.note.split(/\n+/)) entry.append(x('p', { class: 'epubreader-note' }, line));
    }
    const back = relPath(notesPath, a.href) + (placed.has(a.id) ? `#${a.note ? 'ref' : 'hl'}-${a.id}` : '');
    const label = [a.note ? `[${numbers.get(a.id)}]` : '', a.page ? `p. ${a.page}` : '', 'back to the text'].filter(Boolean).join(' · ');
    entry.append(x('p', { class: 'epubreader-where' }, x('a', { href: back }, label)));
    section.append(entry);
  }
  notes.querySelector('body').append(section);
  return { chapters, notes: serializeXhtml(notes), css: EXPORT_CSS };
}

async function exportEpub() {
  const btn = el.exportEpub;
  btn.disabled = true;
  toast('Building the EPUB…');
  try {
    await flush();
    const payload = await buildExport();
    const r = await fetch(CFG.export, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      const t = await r.text();
      let msg = t;
      try { msg = JSON.parse(t).error || t; } catch { /* plain text */ }
      throw new Error(msg || String(r.status));
    }
    const blob = await r.blob();
    const cd = r.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename\*=UTF-8''([^;]+)/) || cd.match(/filename="([^"]+)"/);
    const name = m ? decodeURIComponent(m[1]) : `${book.info.title} (annotated).epub`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toast('EPUB with your highlights downloaded');
  } catch (e) {
    toast(`Couldn’t build the EPUB: ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- search ---------- */

let searchToken = 0;
let searchTimer = null;

async function runSearch(query) {
  const token = ++searchToken;
  const q = query.trim();
  if (q.length < 2) {
    el.searchMeta.textContent = q ? 'Type at least two characters' : '';
    el.searchList.replaceChildren();
    return;
  }
  const re = new RegExp(q.split(/\s+/).map(escapeRe).join('\\s+'), 'giu');
  el.searchMeta.textContent = 'Searching…';
  const LIMIT = 300;
  const results = [];
  for (let i = 0; i < book.spine.length && results.length < LIMIT; i++) {
    let text;
    try { text = (await loadDoc(book.spine[i].href)).text; } catch { continue; }
    if (token !== searchToken) return;
    for (const m of text.matchAll(re)) {
      results.push({ i, start: m.index, end: m.index + m[0].length, text });
      if (results.length >= LIMIT) break;
    }
  }
  if (token !== searchToken) return;
  el.searchMeta.textContent = results.length
    ? `${results.length}${results.length >= LIMIT ? '+' : ''} result${results.length === 1 ? '' : 's'}`
    : 'Nothing found';
  el.searchList.replaceChildren(...results.map(r => {
    const li = document.createElement('li');
    li.className = 'search-item';
    const where = document.createElement('div');
    where.className = 'where';
    where.textContent = book.titles[r.i] || `Section ${r.i + 1}`;
    const ctx = document.createElement('div');
    ctx.className = 'ctx';
    const before = r.text.slice(Math.max(0, r.start - 70), r.start).replace(/\s+/g, ' ');
    const after = r.text.slice(r.end, r.end + 90).replace(/\s+/g, ' ');
    const b = document.createElement('b');
    b.textContent = r.text.slice(r.start, r.end).replace(/\s+/g, ' ');
    ctx.append(`${r.start > 70 ? '…' : ''}${before.trimStart()}`, b, `${after.trimEnd()}…`);
    li.append(where, ctx);
    li.addEventListener('click', () => {
      closePanel();
      if (r.i === R.index) unpaint('__search');
      openChapter(r.i, { offset: r.start, hit: [r.start, r.end] });
    });
    return li;
  }));
}

/* ---------- settings ---------- */

function applySettings(relayoutAfter = true) {
  const s = settings();
  document.documentElement.dataset.theme = s.theme;
  const root = document.documentElement.style;
  root.setProperty('--reading-size', `${s.size}px`);
  root.setProperty('--reading-font', s.font === 'sans' ? 'var(--sans)' : 'var(--serif)');
  root.setProperty('--reading-leading', s.leading);
  el.content.classList.toggle('justify', s.justify === 'true');
  el.sizeOut.textContent = `${s.size}px`;
  for (const seg of $$('[data-setting]', el.settings)) {
    const key = seg.dataset.setting;
    $$('button', seg).forEach(b => b.classList.toggle('on', b.dataset.value === String(s[key])));
  }
  if (relayoutAfter) relayout();
}

function changeSize(dir) {
  const s = settings();
  const i = SIZES.findIndex(v => v >= s.size);
  s.size = SIZES[clamp((i < 0 ? SIZES.length - 1 : i) + dir, 0, SIZES.length - 1)];
  touchSettings();
  applySettings();
  scheduleSave(800);
}

function toggleSettings() {
  el.settings.hidden = !el.settings.hidden;
  if (!el.settings.hidden) closePanel();
}

function closeSettings() { el.settings.hidden = true; }

/* ---------- saving ---------- */

let saveTimer = null;
let dirty = false;
let saveFailed = false;
let saveChain = Promise.resolve();

function scheduleSave(ms = 400) {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, ms);
}

function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  saveChain = saveChain.then(async () => {
    if (!dirty) return;
    dirty = false;
    try {
      const r = await fetch(CFG.state, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Client': club.client },
        body: JSON.stringify(data),
      });
      if (!r.ok) throw new Error(String(r.status));
      if (saveFailed) toast('Saved');
      saveFailed = false;
      const body = await r.json().catch(() => null);
      if (body?.state) reconcile(body.state);
    } catch {
      dirty = true;
      if (!saveFailed) toast('Couldn’t save. Is reader.py still running?');
      saveFailed = true;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flush, 5000);
    }
  });
  return saveChain;
}

addEventListener('pagehide', () => {
  if (dirty) navigator.sendBeacon(CFG.state, new Blob([JSON.stringify(data)], { type: 'application/json' }));
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && dirty) flush();
  if (document.visibilityState === 'visible' && R.index >= 0) pullOwnState();
});

/* ---------- keeping devices in step ---------- */

const SYNCED = ['annotations', 'bookmarks', 'drawings'];
const stampOf = it => (typeof it.updated === 'number' ? it.updated : typeof it.created === 'number' ? it.created : 0);

function tombstone(id) {
  if (!data.deleted || typeof data.deleted !== 'object') data.deleted = {};
  data.deleted[id] = Date.now();
}

function revive(item) {
  item.updated = Date.now();
  if (data.deleted) delete data.deleted[item.id];
}

function reconcile(remote) {
  if (!remote || typeof remote !== 'object') return;
  const deleted = { ...(data.deleted || {}) };
  for (const [id, when] of Object.entries(remote.deleted || {})) {
    if (typeof when === 'number' && when > (deleted[id] || 0)) deleted[id] = when;
  }
  data.deleted = deleted;
  let changedHere = false;
  let unsent = false;
  for (const key of SYNCED) {
    const local = data[key];
    const byId = new Map(local.map(it => [it.id, it]));
    const seen = new Set();
    for (const r of Array.isArray(remote[key]) ? remote[key] : []) {
      if (!r || typeof r.id !== 'string') continue;
      seen.add(r.id);
      const l = byId.get(r.id);
      if (!l) {
        if (!(deleted[r.id] >= stampOf(r))) {
          local.push(r);
          byId.set(r.id, r);
          changedHere = true;
        }
      } else if (stampOf(r) > stampOf(l)) {
        Object.assign(l, r);
        changedHere = true;
      }
    }
    for (let i = local.length - 1; i >= 0; i--) {
      if (deleted[local[i].id] >= stampOf(local[i])) {
        local.splice(i, 1);
        changedHere = true;
      }
    }
    if (local.some(it => !seen.has(it.id))) unsent = true;
  }
  if ((remote.settingsAt || 0) > (data.settingsAt || 0) && remote.settings && typeof remote.settings === 'object') {
    const was = { live: !!settings().live, others: !!settings().showOthers };
    data.settings = { ...DEFAULTS, ...remote.settings };
    data.settingsAt = remote.settingsAt;
    applySettings();
    updateDrawbar();
    if (club.on) {
      el.showOthers.checked = !!settings().showOthers;
      el.liveMode.checked = !!settings().live;
      if (was.live !== !!settings().live) connectEvents();
      if (was.others !== !!settings().showOthers) loadOthers();
      renderPeople();
    }
  }
  if (changedHere) repaintOwn();
  if (unsent) scheduleSave(300);
}

function repaintOwn() {
  if (R.index < 0) return;
  if (R.busy) { setTimeout(repaintOwn, 200); return; }
  hideSelbar();
  const marks = $$('mark.hl[data-id]', el.content);
  if (marks.length) {
    const parents = new Set();
    for (const m of marks) {
      parents.add(m.parentNode);
      m.replaceWith(...m.childNodes);
    }
    parents.forEach(p => p.isConnected && p.normalize());
    buildIndex();
  }
  for (const a of data.annotations) if (a.href === currentHref() && anchorAnnotation(a)) paint(a);
  renderInk();
  updateBookmarkState();
  updateBadge();
  if (!el.panel.hidden && currentTab === 'notes') renderNotes();
  if (!el.panel.hidden && currentTab === 'bookmarks') renderBookmarks();
}

let pulling = null;
function pullOwnState() {
  if (pulling || !data) return pulling;
  pulling = getJSON(CFG.state).then(reconcile, () => {}).finally(() => { pulling = null; });
  return pulling;
}

/* ---------- toast ---------- */

let toastTimer = null;

function toast(msg, actionLabel, action) {
  el.toastText.textContent = msg;
  el.toastAction.hidden = !action;
  el.toastAction.textContent = actionLabel || '';
  el.toastAction.onclick = action ? () => { el.toast.hidden = true; action(); } : null;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, action ? 6000 : 2200);
}

/* ---------- events ---------- */

function bindEvents() {
  el.prevBtn.addEventListener('click', prev);
  el.nextBtn.addEventListener('click', next);
  for (const b of $$('.topbar button, .turn')) b.addEventListener('mouseup', () => b.blur());

  $$('[data-panel]').forEach(b => b.addEventListener('click', () => togglePanel(b.dataset.panel)));
  $$('[data-tab]', el.panel).forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));
  el.panelClose.addEventListener('click', closePanel);
  el.bookmarkBtn.addEventListener('click', toggleBookmark);
  el.settingsBtn.addEventListener('click', e => { e.stopPropagation(); toggleSettings(); });
  el.helpBtn.addEventListener('click', () => el.helpDialog.showModal());
  el.drawBtn.addEventListener('click', () => setDrawMode(!ink.on));
  el.exportEpub.addEventListener('click', exportEpub);
  el.clubBtn.addEventListener('click', e => {
    e.stopPropagation();
    el.clubPop.hidden = !el.clubPop.hidden;
    if (!el.clubPop.hidden) { closeSettings(); closePanel(); }
  });
  el.showOthers.addEventListener('change', () => { setShowOthers(el.showOthers.checked); el.showOthers.blur(); });
  el.finishedBox.addEventListener('change', () => { setFinished(el.finishedBox.checked); el.finishedBox.blur(); });
  el.liveMode.addEventListener('change', () => { setLive(el.liveMode.checked); el.liveMode.blur(); });
  el.inkDone.addEventListener('click', () => setDrawMode(false));
  el.inkUndo.addEventListener('click', inkUndo);
  el.inkClear.addEventListener('click', clearPageInk);
  el.drawbar.addEventListener('click', e => {
    const b = e.target.closest('[data-tool], [data-ink], [data-width]');
    if (!b) return;
    if (b.dataset.tool) setInk({ tool: b.dataset.tool });
    else if (b.dataset.ink) setInk({ color: b.dataset.ink, tool: inkSettings().tool === 'eraser' ? 'pen' : inkSettings().tool });
    else setInk({ width: b.dataset.width });
  });
  el.ink.addEventListener('pointerdown', inkDown);
  el.ink.addEventListener('pointermove', inkMove);
  el.ink.addEventListener('pointerup', inkUp);
  el.ink.addEventListener('pointercancel', inkUp);

  el.toc.addEventListener('click', e => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    closePanel();
    goHref(a.dataset.href);
  });

  $$('button', el.notesFilter).forEach(b => b.addEventListener('click', () => {
    notesFilter = b.dataset.filter;
    renderNotes();
  }));

  el.searchForm.addEventListener('submit', e => {
    e.preventDefault();
    clearTimeout(searchTimer);
    runSearch(el.searchInput.value);
  });
  el.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(el.searchInput.value), 250);
  });

  el.settings.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.set === 'size') return changeSize(Number(b.dataset.step));
    const seg = b.closest('[data-setting]');
    if (!seg) return;
    settings()[seg.dataset.setting] = b.dataset.value;
    touchSettings();
    applySettings();
    scheduleSave(800);
  });
  document.addEventListener('pointerdown', e => {
    if (!el.settings.hidden && !el.settings.contains(e.target) && !el.settingsBtn.contains(e.target)) closeSettings();
    if (!el.clubPop.hidden && !el.clubPop.contains(e.target) && !el.clubBtn.contains(e.target)) el.clubPop.hidden = true;
    if (!el.panel.hidden && el.stage.contains(e.target)) closePanel();
    if (!el.selbar.hidden && !el.selbar.contains(e.target) && !e.target.closest?.('mark.hl:not(.other)')) {
      if (sel?.mode === 'ann') hideSelbar();
    }
  });

  el.selbar.addEventListener('mousedown', e => e.preventDefault());
  el.selbar.addEventListener('click', e => {
    const sw = e.target.closest('.sw');
    if (sw) {
      if (sel?.mode === 'new') createAnnotation(sw.dataset.color);
      else if (sel?.mode === 'ann') {
        setColor(sel.a, sw.dataset.color);
        showSelbarForAnn(sel.a);
      }
      return;
    }
    const act = e.target.closest('[data-act]');
    if (act) selAction(act.dataset.act);
  });

  document.addEventListener('pointerup', e => {
    if (e.button !== 0 || R.index < 0 || ink.on) return;
    if (e.target.closest?.('.selbar, .panel, .popover, dialog, .topbar, .footer')) return;
    setTimeout(() => {
      const r = selectionRange();
      if (r) return showSelbarForRange(r);
      const m = e.target.closest?.('mark.hl:not(.other)');
      if (m && el.content.contains(m)) showSelbarForAnn(annById(m.dataset.id));
      else if (sel?.mode === 'new') hideSelbar();
    }, 0);
  });
  el.content.addEventListener('click', e => {
    if (e.target.closest('mark.hl:not(.other)')) return;
    const link = e.target.closest('a[data-goto]');
    if (link && getSelection().isCollapsed) goHref(link.dataset.goto);
  });
  el.content.addEventListener('mouseover', e => {
    if (ink.on) return;
    const o = e.target.closest?.('mark.other');
    if (o) {
      const a = club.anns.find(x => x.key === o.dataset.other);
      if (a) showTipText(a.note ? `${a.by}: ${a.note}` : `Highlighted by ${a.by}`, o);
      return;
    }
    const m = e.target.closest?.('mark.hl.has-note');
    if (m) showTip(annById(m.dataset.id), m);
  });
  el.content.addEventListener('mouseout', e => {
    const m = e.target.closest?.('mark.hl.has-note, mark.other');
    if (m && !m.contains(e.relatedTarget)) hideTip();
  });
  document.addEventListener('selectionchange', () => {
    if (sel?.mode === 'new' && getSelection().isCollapsed) hideSelbar();
  });

  el.noteForm.addEventListener('submit', e => { e.preventDefault(); closeNoteEditor(true); });
  el.noteCancel.addEventListener('click', () => closeNoteEditor(false));
  el.noteDialog.addEventListener('cancel', e => { e.preventDefault(); closeNoteEditor(false); });
  el.noteDelete.addEventListener('click', () => {
    const a = editing?.a;
    editing = null;
    el.noteDialog.close();
    if (a) deleteAnnotation(a);
  });
  el.noteDialog.addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); closeNoteEditor(true); }
  });
  el.noteSwatches.addEventListener('click', e => {
    const sw = e.target.closest('.sw');
    if (!sw || !editing) return;
    editing.color = sw.dataset.color;
    el.noteDialog.dataset.color = sw.dataset.color;
    $$('.sw', el.noteSwatches).forEach(b => b.classList.toggle('on', b === sw));
    el.noteText.focus();
  });

  el.progress.addEventListener('click', e => {
    const r = el.progress.getBoundingClientRect();
    const target = clamp((e.clientX - r.left) / r.width, 0, 1) * book.total;
    let i = book.before.findLastIndex(b => b <= target);
    i = clamp(i, 0, book.spine.length - 1);
    openChapter(i, { fraction: clamp((target - book.before[i]) / book.spine[i].size, 0, 1) });
  });

  let wheelAcc = 0;
  let wheelLast = 0;
  el.stage.addEventListener('wheel', e => {
    if (e.ctrlKey) return;
    e.preventDefault();
    const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    const now = performance.now();
    if (now - wheelLast > 400) wheelAcc = 0;
    wheelAcc += e.deltaMode === 1 ? d * 30 : d;
    if (Math.abs(wheelAcc) >= 40 && now - wheelLast > 280) {
      wheelLast = now;
      wheelAcc > 0 ? next() : prev();
      wheelAcc = 0;
    }
  }, { passive: false });

  let swipe = null;
  el.stage.addEventListener('pointerdown', e => {
    swipe = e.pointerType === 'touch' && !ink.on ? { x: e.clientX, y: e.clientY, t: performance.now() } : null;
  });
  el.stage.addEventListener('pointercancel', () => { swipe = null; });
  el.stage.addEventListener('pointerup', e => {
    if (!swipe || e.pointerType !== 'touch') return;
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    const quick = performance.now() - swipe.t < 800;
    swipe = null;
    if (quick && Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4 && getSelection().isCollapsed) {
      if (dx < 0) next(); else prev();
    }
  });

  new ResizeObserver(() => { hideSelbar(); scheduleRelayout(); }).observe(el.stage);
  document.fonts?.addEventListener?.('loadingdone', scheduleRelayout);

  document.addEventListener('keydown', onKey);
}

function onKey(e) {
  if (e.target.closest?.('input:not([type=checkbox]), textarea, select, [contenteditable]')) {
    if (e.key === 'Escape') {
      e.target.blur();
      if (el.panel.contains(e.target)) closePanel();
    }
    return;
  }
  if (document.querySelector('dialog[open]')) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    openPanel('search');
    return;
  }
  if (ink.on) {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey && k === 'z') { e.preventDefault(); inkUndo(); return; }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const tools = { p: 'pen', m: 'marker', e: 'eraser' };
      if (tools[k]) { setInk({ tool: tools[k] }); return; }
      if (/^[1-5]$/.test(k)) { setInk({ color: INK_COLORS[Number(k) - 1], tool: inkSettings().tool === 'eraser' ? 'pen' : inkSettings().tool }); return; }
      if (k === 'd' || k === 'escape') { e.preventDefault(); setDrawMode(false); return; }
    }
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const selRange = ink.on ? null : selectionRange();
  if (selRange && (!sel || sel.mode !== 'new')) showSelbarForRange(selRange);
  const k = e.key;

  if (/^[1-4]$/.test(k) && sel) {
    e.preventDefault();
    if (sel.mode === 'new') createAnnotation(COLORS[Number(k) - 1]);
    else { setColor(sel.a, COLORS[Number(k) - 1]); showSelbarForAnn(sel.a); }
    return;
  }
  if ((k === 'Delete' || k === 'Backspace') && sel?.mode === 'ann') {
    e.preventDefault();
    deleteAnnotation(sel.a);
    return;
  }
  if ((k === 'c' || k === 'C') && sel) { e.preventDefault(); selAction('copy'); return; }

  switch (k) {
    case 'ArrowRight': case 'ArrowDown': case 'PageDown':
      e.preventDefault(); next(); break;
    case ' ':
      e.preventDefault(); e.shiftKey ? prev() : next(); break;
    case 'ArrowLeft': case 'ArrowUp': case 'PageUp':
      e.preventDefault(); prev(); break;
    case 'Home': e.preventDefault(); goToPage(0); break;
    case 'End': e.preventDefault(); goToPage(R.pages - 1); break;
    case ']': chapterStep(1); break;
    case '[': chapterStep(-1); break;
    case 'n': case 'N':
      e.preventDefault();
      if (sel?.mode === 'new') createAnnotation('yellow', true);
      else if (sel?.mode === 'ann') { const a = sel.a; hideSelbar(); openNoteEditor(a); }
      else togglePanel('notes');
      break;
    case 't': case 'T': togglePanel('toc'); break;
    case 'b': case 'B': toggleBookmark(); break;
    case 'd': case 'D': setDrawMode(true); break;
    case 'l': case 'L': if (club.on) setLive(!settings().live); break;
    case '/': e.preventDefault(); openPanel('search'); break;
    case '+': case '=': changeSize(1); break;
    case '-': case '_': changeSize(-1); break;
    case '?': el.helpDialog.showModal(); break;
    case 'Escape':
      if (!el.selbar.hidden) { getSelection().removeAllRanges(); hideSelbar(); }
      else if (!el.settings.hidden) closeSettings();
      else if (!el.clubPop.hidden) el.clubPop.hidden = true;
      else if (!el.panel.hidden) closePanel();
      else unpaint('__search');
      break;
  }
}

/* ---------- start ---------- */

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

async function init() {
  let info, state;
  try {
    [info, state] = await Promise.all([getJSON(CFG.book), getJSON(CFG.state)]);
  } catch (e) {
    el.loading.textContent = `Couldn’t load the book: ${e.message}`;
    return;
  }
  book.info = info;
  book.spine = info.spine;
  buildTitles();
  document.title = info.title;
  el.bookTitle.textContent = info.title;
  $('#exportLink').href = CFG.notes;
  if (CFG.home) {
    const home = $('#homeLink');
    home.href = CFG.home;
    home.hidden = false;
  }
  el.bookTitle.title = info.creators.join(', ');

  data = state || {};
  data.annotations = Array.isArray(data.annotations) ? data.annotations : [];
  data.bookmarks = Array.isArray(data.bookmarks) ? data.bookmarks : [];
  data.drawings = Array.isArray(data.drawings) ? data.drawings : [];
  data.deleted = data.deleted && typeof data.deleted === 'object' ? data.deleted : {};
  data.settings = { ...DEFAULTS, ...(data.settings || {}) };
  data.version = 1;

  applySettings(false);
  renderToc();
  updateBadge();
  bindEvents();

  try {
    await Promise.race([
      Promise.all([document.fonts.load(`${data.settings.size}px Literata`), document.fonts.load('14px Inter')]),
      sleep(1500),
    ]);
  } catch { /* fonts are optional */ }

  const pos = data.position;
  const i = pos ? spineIndexOf(pos.href) : -1;
  if (i >= 0) await openChapter(i, { offset: pos.offset, remote: true });
  else await openChapter(0, { page: 0, remote: true });
  initClub();
}

init();
