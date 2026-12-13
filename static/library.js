'use strict';

const $ = sel => document.querySelector(sel);
const el = Object.fromEntries(['me', 'logout', 'filter', 'show', 'sort', 'menuFinish', 'addBtn', 'fileInput', 'count', 'shelf', 'empty',
  'dropzone', 'uploads', 'uploadsTitle', 'uploadsClose', 'uploadList', 'menu', 'menuDownload', 'menuDelete',
  'confirm', 'confirmTitle', 'confirmText', 'toast'].map(id => [id, document.getElementById(id)]));

let books = [];
let me = '';
let menuBook = null;

const hue = s => [...s].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 360, 7);
const initials = name => name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '?';
const pct = p => `${Math.floor((p || 0) * 100)}%`;
const day = s => new Date(s * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const status = b => (b.finishedAt ? 'finished' : b.progress > 0 ? 'reading' : 'unread');

function ago(seconds) {
  const d = Date.now() / 1000 - seconds;
  if (d < 90) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  if (d < 86400 * 30) return `${Math.round(d / 86400)} days ago`;
  return new Date(seconds * 1000).toLocaleDateString();
}

let toastTimer = null;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2800);
}

async function api(url, opts = {}) {
  const r = await fetch(url, opts);
  if (r.status === 401) { location.href = '/'; throw new Error('Logged out'); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `Request failed (${r.status})`);
  return body;
}

async function load() {
  try {
    const data = await api('/api/books');
    books = data.books;
    me = data.me;
    el.me.replaceChildren(avatar(me), document.createTextNode(me));
    render();
  } catch (e) {
    toast(e.message);
  }
}

function avatar(name, progress) {
  const a = document.createElement('span');
  a.className = 'avatar';
  a.style.setProperty('--hue', hue(name.toLowerCase()));
  a.textContent = initials(name);
  if (progress != null) a.title = `${name} · ${pct(progress)}`;
  return a;
}

function render() {
  const q = el.filter.value.trim().toLowerCase();
  const show = el.show.value;
  const list = books.filter(b => (!q || `${b.title} ${b.creators.join(' ')}`.toLowerCase().includes(q))
    && (show === 'all' || status(b) === show));
  const sort = el.sort.value;
  const lastRead = b => Math.max(0, ...b.readers.filter(r => r.me).map(r => r.updated));
  list.sort((a, b) => {
    if (sort === 'title') return a.title.localeCompare(b.title);
    if (sort === 'author') return (a.creators[0] || '').localeCompare(b.creators[0] || '') || a.title.localeCompare(b.title);
    if (sort === 'reading') return lastRead(b) - lastRead(a) || b.addedAt - a.addedAt;
    return b.addedAt - a.addedAt;
  });
  el.empty.hidden = books.length > 0;
  el.count.hidden = !books.length;
  const done = books.filter(b => b.finishedAt).length;
  el.count.textContent = q || show !== 'all'
    ? `${list.length} of ${books.length} books`
    : `${books.length} book${books.length === 1 ? '' : 's'} on the shelf${done ? ` · you finished ${done}` : ''}`;
  el.shelf.replaceChildren(...list.map(card));
}

function card(b) {
  const li = document.createElement('li');
  li.className = 'card';
  const href = `/read/${b.id}`;

  const cover = document.createElement('a');
  cover.className = 'cover';
  cover.href = href;
  cover.title = `Read “${b.title}”`;
  const fake = document.createElement('div');
  fake.className = 'fake-cover';
  fake.style.setProperty('--hue', hue(b.title));
  const ft = document.createElement('b');
  ft.textContent = b.title;
  const fa = document.createElement('span');
  fa.textContent = b.creators.join(', ');
  fake.append(ft, fa);
  cover.append(fake);
  if (b.hasCover) {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = `/api/books/${b.id}/cover`;
    img.addEventListener('load', () => fake.remove());
    img.addEventListener('error', () => img.remove());
    cover.append(img);
  }
  if (b.finishedAt) {
    const done = document.createElement('span');
    done.className = 'done-badge';
    done.textContent = 'Finished';
    cover.append(done);
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  const title = document.createElement('a');
  title.className = 'title';
  title.href = href;
  title.textContent = b.title;
  const author = document.createElement('div');
  author.className = 'author';
  author.textContent = b.creators.join(', ') || 'Unknown author';
  meta.append(title, author);

  if (b.progress != null || b.finishedAt) {
    const bar = document.createElement('div');
    bar.className = b.finishedAt ? 'bar done' : 'bar';
    const fill = document.createElement('i');
    fill.style.width = pct(b.progress);
    bar.append(fill);
    const mine = document.createElement('div');
    mine.className = b.finishedAt ? 'mine done' : 'mine';
    mine.textContent = b.finishedAt ? `Finished ${day(b.finishedAt)}` : `You: ${pct(b.progress)}`;
    meta.append(bar, mine);
  }
  const others = b.readers.filter(r => !r.me);
  if (others.length) {
    const readers = document.createElement('div');
    readers.className = 'readers';
    readers.append(...others.slice(0, 8).map(r => {
      const a = avatar(r.name, r.progress);
      if (r.finished) {
        a.classList.add('done');
        a.title = `${r.name} · finished ${day(r.finished)}`;
      } else {
        a.title = `${r.name} · ${pct(r.progress)} · ${ago(r.updated)}`;
      }
      return a;
    }));
    if (others.length > 8) {
      const more = document.createElement('span');
      more.className = 'mine';
      more.textContent = `+${others.length - 8}`;
      readers.append(more);
    }
    meta.append(readers);
  }

  const more = document.createElement('button');
  more.className = 'icon-btn more';
  more.title = 'More';
  more.innerHTML = '<svg><use href="#i-more"/></svg>';
  more.addEventListener('click', e => { e.stopPropagation(); openMenu(b, more); });

  const addedBy = `Added by ${b.addedBy} · ${ago(b.addedAt)}`;
  cover.title += `\n${addedBy}`;
  li.append(cover, meta, more);
  return li;
}

function openMenu(b, anchor) {
  menuBook = b;
  el.menuDownload.href = `/api/books/${b.id}/download`;
  el.menuFinish.querySelector('span').textContent = b.finishedAt ? 'Mark as not finished' : 'Mark as finished';
  el.menuFinish.querySelector('use').setAttribute('href', b.finishedAt ? '#i-undo' : '#i-check');
  el.menu.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = el.menu.offsetWidth;
  const h = el.menu.offsetHeight;
  el.menu.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  el.menu.style.top = `${r.bottom + h + 8 > innerHeight ? r.top - h - 4 : r.bottom + 4}px`;
}

function closeMenu() { el.menu.hidden = true; }

async function toggleFinished(b) {
  try {
    const res = await api(`/api/books/${b.id}/finished`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ finished: !b.finishedAt }),
    });
    b.finishedAt = res.finishedAt;
    const me_ = b.readers.find(r => r.me);
    if (me_) me_.finished = res.finishedAt;
    else if (res.finishedAt) b.readers.unshift({ name: me, progress: null, updated: res.finishedAt, me: true, finished: res.finishedAt });
    render();
    toast(res.finishedAt ? `“${b.title}” marked as finished` : `“${b.title}” is no longer marked as finished`);
  } catch (e) {
    toast(e.message);
  }
}

async function removeBook(b) {
  el.confirmTitle.textContent = `Remove “${b.title}”?`;
  el.confirmText.textContent = 'It disappears from the shelf for everyone. Highlights and notes are kept, and come back if the same file is added again.';
  el.confirm.returnValue = '';
  el.confirm.showModal();
  await new Promise(r => el.confirm.addEventListener('close', r, { once: true }));
  if (el.confirm.returnValue !== 'ok') return;
  try {
    await api(`/api/books/${b.id}`, { method: 'DELETE' });
    books = books.filter(x => x !== b);
    render();
    toast('Removed from the library');
  } catch (e) {
    toast(e.message);
  }
}

/* uploads */

const queue = [];
let uploading = false;

function addFiles(files) {
  const epubs = [...files].filter(f => /\.epub$/i.test(f.name) || f.type === 'application/epub+zip');
  const skipped = files.length - epubs.length;
  if (skipped) toast(`${skipped} file${skipped === 1 ? ' is' : 's are'} not EPUB and ${skipped === 1 ? 'was' : 'were'} skipped`);
  if (!epubs.length) return;
  el.uploads.hidden = false;
  for (const file of epubs) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = file.name;
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('i');
    fill.style.width = '0';
    bar.append(fill);
    const status = document.createElement('span');
    status.className = 'status';
    status.textContent = 'Waiting…';
    li.append(name, bar, status);
    el.uploadList.append(li);
    queue.push({ file, fill, status, bar });
  }
  pump();
}

async function pump() {
  if (uploading) return;
  uploading = true;
  el.uploadsTitle.textContent = 'Uploading';
  while (queue.length) {
    const job = queue.shift();
    job.status.textContent = 'Uploading…';
    try {
      const res = await send(job);
      job.fill.style.width = '100%';
      job.bar.hidden = true;
      if (res.duplicate) {
        job.status.textContent = `Already on the shelf as “${res.book.title}”`;
      } else {
        job.status.textContent = `Added: ${res.book.title}`;
        job.status.classList.add('good');
        books = books.filter(b => b.id !== res.book.id);
        books.unshift(res.book);
        render();
      }
    } catch (e) {
      job.bar.hidden = true;
      job.status.textContent = e.message;
      job.status.classList.add('bad');
    }
  }
  uploading = false;
  el.uploadsTitle.textContent = 'Done';
}

function send(job) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/books');
    xhr.setRequestHeader('Content-Type', 'application/epub+zip');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(job.file.name));
    xhr.upload.onprogress = e => {
      if (e.lengthComputable) job.fill.style.width = `${(e.loaded / e.total) * 100}%`;
      if (e.loaded === e.total) job.status.textContent = 'Checking the book…';
    };
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status === 401) return reject(new Error('Logged out, please log in again'));
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new Error(body.error || (xhr.status === 413 ? 'File too large' : `Upload failed (${xhr.status})`)));
    };
    xhr.onerror = () => reject(new Error('Upload failed, check the connection'));
    xhr.send(job.file);
  });
}

/* events */

el.filter.addEventListener('input', render);
el.sort.addEventListener('change', () => {
  try { localStorage.setItem('bookclub-sort', el.sort.value); } catch {}
  render();
});
try { el.sort.value = localStorage.getItem('bookclub-sort') || 'added'; } catch {}

el.addBtn.addEventListener('click', () => el.fileInput.click());
el.fileInput.addEventListener('change', () => {
  addFiles(el.fileInput.files);
  el.fileInput.value = '';
});
el.uploadsClose.addEventListener('click', () => {
  el.uploads.hidden = true;
  if (!uploading) el.uploadList.replaceChildren();
});

let dragDepth = 0;
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  el.dropzone.hidden = false;
});
addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('dragleave', e => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) el.dropzone.hidden = true;
});
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  el.dropzone.hidden = true;
  addFiles(e.dataTransfer.files);
});

el.menuFinish.addEventListener('click', () => {
  closeMenu();
  if (menuBook) toggleFinished(menuBook);
});
el.show.addEventListener('change', () => {
  try { localStorage.setItem('bookclub-show', el.show.value); } catch {}
  render();
});
try { el.show.value = localStorage.getItem('bookclub-show') || 'all'; } catch {}
el.menuDelete.addEventListener('click', () => {
  closeMenu();
  if (menuBook) removeBook(menuBook);
});
el.menuDownload.addEventListener('click', closeMenu);
document.addEventListener('pointerdown', e => { if (!el.menu.hidden && !el.menu.contains(e.target)) closeMenu(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeMenu();
  if (e.key === '/' && document.activeElement !== el.filter) { e.preventDefault(); el.filter.focus(); }
});

el.logout.addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  location.href = '/';
});

addEventListener('pageshow', e => { if (e.persisted) load(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') load(); });

load();
