#!/usr/bin/env python3
"""Book club library.

A shared online library of EPUBs. Members log in with the club's password and
their name, add books from the browser, and read them in the EPUB reader (see
reader/). Highlights, notes, drawings, bookmarks and the reading position are
kept per member and book, and everyone can see how far the others have read.

    BOOKCLUB_PASSWORD=test python3 server.py          # local try-out
    python3 server.py hash-password < password.txt    # make a hash for the server

Environment:
    BOOKCLUB_HOST / BOOKCLUB_PORT   listen address (default 127.0.0.1:8806)
    BOOKCLUB_DATA                   books, database (default ./data)
    BOOKCLUB_PASSWORD               plain password, for local use
    BOOKCLUB_PASSWORD_HASH_FILE     file with a hash from `hash-password`
    CREDENTIALS_DIRECTORY           systemd credentials; `pwhash` in it wins
    BOOKCLUB_MAX_UPLOAD_MB          largest accepted EPUB (default 100)

Standard library only.
"""

import base64
import hashlib
import hmac
import json
import mimetypes
import os
import posixpath
import queue
import re
import secrets
import sqlite3
import sys
import threading
import time
from collections import OrderedDict
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

from epub import MIME, Book, BookError, annotated_epub, merge_states, notes_markdown

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
READER = ROOT / "reader"

HOST = os.environ.get("BOOKCLUB_HOST", "127.0.0.1")
PORT = int(os.environ.get("BOOKCLUB_PORT", "8806"))
DATA = Path(os.environ.get("BOOKCLUB_DATA") or ROOT / "data").resolve()
MAX_UPLOAD = int(os.environ.get("BOOKCLUB_MAX_UPLOAD_MB", "100")) * 1024 * 1024
MAX_STATE = 16 * 1024 * 1024
COOKIE = "bookclub_session"
SESSION_SECONDS = 365 * 24 * 3600
LOGIN_WINDOW = 15 * 60
LOGIN_ATTEMPTS = 10
BOOK_ID = re.compile(r"^[0-9a-f]{16}$")
CLIENT_ID = re.compile(r"^[A-Za-z0-9-]{8,64}$")
PING_SECONDS = 15
PER_BOOK_SETTINGS = {"live"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS books (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    creators TEXT NOT NULL,
    language TEXT NOT NULL,
    filename TEXT NOT NULL,
    size INTEGER NOT NULL,
    cover TEXT,
    added_by TEXT NOT NULL,
    added_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user TEXT NOT NULL,
    name TEXT NOT NULL,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS finished (
    book_id TEXT NOT NULL,
    user TEXT NOT NULL,
    name TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (book_id, user)
);
CREATE TABLE IF NOT EXISTS prefs (
    user TEXT PRIMARY KEY,
    settings TEXT NOT NULL,
    updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS states (
    book_id TEXT NOT NULL,
    user TEXT NOT NULL,
    name TEXT NOT NULL,
    state TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    updated INTEGER NOT NULL,
    PRIMARY KEY (book_id, user)
);
"""


# ---------- passwords ----------

def _b64(b):
    return base64.b64encode(b).decode()


def hash_password(password):
    salt = secrets.token_bytes(16)
    n, r, p = 2 ** 15, 8, 1
    dk = hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, maxmem=96 * 1024 * 1024, dklen=32)
    return f"scrypt${n}${r}${p}${_b64(salt)}${_b64(dk)}"


def verify_password(password, stored):
    try:
        algo, n, r, p, salt, expected = stored.strip().split("$")
        if algo != "scrypt":
            return False
        expected = base64.b64decode(expected)
        dk = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                            maxmem=96 * 1024 * 1024, dklen=len(expected))
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(dk, expected)


def load_password_hash():
    cred = os.environ.get("CREDENTIALS_DIRECTORY")
    if cred and (Path(cred) / "pwhash").is_file():
        return (Path(cred) / "pwhash").read_text().strip()
    hash_file = os.environ.get("BOOKCLUB_PASSWORD_HASH_FILE")
    if hash_file:
        return Path(hash_file).read_text().strip()
    plain = os.environ.get("BOOKCLUB_PASSWORD")
    if plain:
        return hash_password(plain)
    sys.exit("bookclub: no password set. Use BOOKCLUB_PASSWORD for local use, or a hash from "
             "`server.py hash-password` via BOOKCLUB_PASSWORD_HASH_FILE or the pwhash credential.")


# ---------- storage ----------

class DB:
    def __init__(self, path):
        self.lock = threading.Lock()
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)

    def all(self, sql, args=()):
        with self.lock:
            return self.conn.execute(sql, args).fetchall()

    def one(self, sql, args=()):
        with self.lock:
            return self.conn.execute(sql, args).fetchone()

    def run(self, sql, args=()):
        with self.lock:
            cur = self.conn.execute(sql, args)
            self.conn.commit()
            return cur.rowcount


class Library:
    def __init__(self, folder):
        self.folder = folder
        self.books_dir = folder / "books"
        self.tmp_dir = folder / "tmp"
        self.books_dir.mkdir(parents=True, exist_ok=True)
        self.tmp_dir.mkdir(parents=True, exist_ok=True)
        for leftover in self.tmp_dir.glob("*.part"):
            leftover.unlink(missing_ok=True)
        self.db = DB(folder / "library.db")
        self.cache = OrderedDict()
        self.lock = threading.Lock()

    def path(self, book_id):
        return self.books_dir / f"{book_id}.epub"

    def row(self, book_id):
        if not BOOK_ID.match(book_id or ""):
            return None
        return self.db.one("SELECT * FROM books WHERE id = ?", (book_id,))

    def open(self, book_id):
        with self.lock:
            book = self.cache.get(book_id)
            if book:
                self.cache.move_to_end(book_id)
                return book
        if not self.row(book_id) or not self.path(book_id).is_file():
            return None
        book = Book(self.path(book_id))
        with self.lock:
            self.cache[book_id] = book
            while len(self.cache) > 24:
                _, old = self.cache.popitem(last=False)
                old.zip.close()
        return book

    def forget(self, book_id):
        with self.lock:
            book = self.cache.pop(book_id, None)
        if book:
            book.zip.close()

    def add(self, tmp_path, sha, filename, size, who):
        book_id = sha[:16]
        existing = self.db.one("SELECT * FROM books WHERE sha256 = ?", (sha,))
        if existing:
            tmp_path.unlink(missing_ok=True)
            return existing, True
        try:
            book = Book(tmp_path)
        except BookError:
            tmp_path.unlink(missing_ok=True)
            raise
        except Exception as e:
            tmp_path.unlink(missing_ok=True)
            raise BookError(f"Not a readable EPUB ({type(e).__name__})")
        try:
            title, creators, language, cover = book.title, book.creators, book.language, book.cover
        finally:
            book.zip.close()
        os.replace(tmp_path, self.path(book_id))
        self.db.run(
            "INSERT INTO books (id, sha256, title, creators, language, filename, size, cover, added_by, added_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (book_id, sha, title, json.dumps(creators, ensure_ascii=False), language, filename, size, cover,
             who, int(time.time())),
        )
        return self.row(book_id), False

    def remove(self, book_id):
        self.forget(book_id)
        self.db.run("DELETE FROM books WHERE id = ?", (book_id,))
        self.path(book_id).unlink(missing_ok=True)


class Watcher:
    def __init__(self, client, user, name, live):
        self.client = client
        self.user = user
        self.name = name
        self.live = live
        self.queue = queue.Queue(maxsize=500)

    def push(self, event, data):
        try:
            self.queue.put_nowait((event, data))
        except queue.Full:
            pass


class Hub:
    """Who has which book open right now, and the live page of each book."""

    def __init__(self):
        self.lock = threading.Lock()
        self.books = {}
        self.pages = {}

    def join(self, book_id, w):
        with self.lock:
            old = self.books.setdefault(book_id, {}).get(w.client)
            self.books[book_id][w.client] = w
        if old:
            old.push("bye", {})
        self.presence(book_id)

    def leave(self, book_id, w):
        with self.lock:
            watchers = self.books.get(book_id, {})
            if watchers.get(w.client) is not w:
                return
            del watchers[w.client]
        self.presence(book_id)

    def watchers(self, book_id):
        with self.lock:
            return list(self.books.get(book_id, {}).values())

    def presence(self, book_id):
        people = [{"client": w.client, "name": w.name, "user": w.user, "live": w.live} for w in self.watchers(book_id)]
        self.send(book_id, "presence", {"people": people})

    def send(self, book_id, event, data, live_only=False, exclude=None):
        for w in self.watchers(book_id):
            if w.client == exclude or (live_only and not w.live):
                continue
            w.push(event, data)

    def page(self, book_id, client, name, href, offset):
        data = {"client": client, "name": name, "href": href, "offset": offset, "at": int(time.time())}
        with self.lock:
            self.pages[book_id] = data
        self.send(book_id, "page", data, live_only=True, exclude=client)

    def last_page(self, book_id):
        with self.lock:
            return self.pages.get(book_id)


def book_json(row, readers, me, finished=None):
    finished = finished or {}
    people = {r["user"]: {"name": r["name"], "progress": r["progress"], "updated": r["updated"],
                          "me": r["user"] == me, "finished": None} for r in readers}
    for user, f in finished.items():
        entry = people.setdefault(user, {"name": f["name"], "progress": None, "updated": f["at"],
                                         "me": user == me, "finished": None})
        entry["finished"] = f["at"]
    mine = people.get(me)
    return {
        "id": row["id"],
        "title": row["title"],
        "creators": json.loads(row["creators"]),
        "language": row["language"],
        "filename": row["filename"],
        "size": row["size"],
        "hasCover": bool(row["cover"]),
        "addedBy": row["added_by"],
        "addedAt": row["added_at"],
        "progress": mine["progress"] if mine else None,
        "finishedAt": mine["finished"] if mine else None,
        "readers": sorted(people.values(), key=lambda r: -(r["updated"] or 0)),
    }


def user_key(name):
    return " ".join(name.split()).casefold()


def clean_filename(name):
    name = posixpath.basename(name.replace("\\", "/")).strip() or "book.epub"
    name = re.sub(r"[\x00-\x1f\x7f]", "", name)[:200]
    return name if name.lower().endswith(".epub") else name + ".epub"


# ---------- http ----------

class Handler(BaseHTTPRequestHandler):
    server_version = "bookclub"
    protocol_version = "HTTP/1.1"
    library = None
    hub = None
    password_hash = None
    failures = {}
    failures_lock = threading.Lock()
    state_lock = threading.Lock()

    def log_message(self, fmt, *args):
        pass

    # helpers

    def client_ip(self):
        ip = self.client_address[0]
        if ip in ("127.0.0.1", "::1") and self.headers.get("X-Real-IP"):
            return self.headers["X-Real-IP"]
        return ip

    def secure(self):
        return self.headers.get("X-Forwarded-Proto", "").lower() == "https"

    def same_origin(self):
        origin = self.headers.get("Origin")
        if not origin:
            return self.headers.get("Sec-Fetch-Site") in (None, "same-origin", "none")
        return urlparse(origin).netloc == self.headers.get("Host", "")

    def send(self, code, body=b"", ctype="text/plain; charset=utf-8", headers=None, cache="no-cache"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, obj, code=200, headers=None):
        self.send(code, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8", headers)

    def error(self, code, message):
        self.json({"error": message}, code)

    def redirect(self, location):
        self.send(303, b"", headers={"Location": location})

    def read_body(self, limit):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > limit:
            self.close_connection = True
            return None
        return self.rfile.read(length)

    def read_json(self, limit=64 * 1024):
        body = self.read_body(limit)
        if body is None:
            return None
        try:
            return json.loads(body or b"null")
        except json.JSONDecodeError:
            return None

    def session(self):
        cookie = SimpleCookie(self.headers.get("Cookie", ""))
        token = cookie.get(COOKIE)
        if not token:
            return None
        token_hash = hashlib.sha256(token.value.encode()).hexdigest()
        row = self.library.db.one("SELECT user, name, expires FROM sessions WHERE token_hash = ?", (token_hash,))
        if not row or row["expires"] < time.time():
            return None
        return {"user": row["user"], "name": row["name"], "token_hash": token_hash}

    def cookie_header(self, value, max_age):
        parts = [f"{COOKIE}={value}", "Path=/", "HttpOnly", "SameSite=Lax", f"Max-Age={max_age}"]
        if self.secure():
            parts.append("Secure")
        return "; ".join(parts)

    def static_file(self, folder, rel, cache="no-cache"):
        target = (folder / rel).resolve()
        if folder not in target.parents or not target.is_file():
            return self.error(404, "Not found")
        ctype = MIME.get(target.suffix.lower()) or mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        self.send(200, target.read_bytes(), ctype, cache=cache)

    # routing

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        url = urlparse(self.path)
        path = unquote(url.path)
        if path.startswith("/static/"):
            return self.static_file(STATIC, path[len("/static/"):])
        if path.startswith("/reader/"):
            return self.static_file(READER, path[len("/reader/"):])
        if path == "/favicon.svg":
            return self.static_file(STATIC, "favicon.svg", cache="max-age=86400")

        me = self.session()
        if path in ("/", "/login"):
            if not me:
                return self.static_file(STATIC, "login.html")
            if path == "/login":
                return self.redirect("/")
            return self.static_file(STATIC, "library.html")
        if not me:
            if path.startswith("/read/"):
                return self.redirect("/?next=" + quote(path))
            return self.error(401, "Please log in")

        if path == "/api/me":
            return self.json({"name": me["name"]})
        if path == "/api/books":
            return self.list_books(me)

        m = re.match(r"^/read/([0-9a-f]{16})/?$", path)
        if m:
            return self.reader_page(m.group(1), me)
        m = re.match(r"^/files/([0-9a-f]{16})/(.+)$", path)
        if m:
            return self.book_file(m.group(1), m.group(2))
        m = re.match(r"^/api/books/([0-9a-f]{16})/events$", path)
        if m and self.library.row(m.group(1)):
            return self.events(m.group(1), me, parse_qs(url.query))
        m = re.match(r"^/api/books/([0-9a-f]{16})/(info|state|others|notes\.md|cover|download)$", path)
        if m:
            book_id, what = m.groups()
            if not self.library.row(book_id):
                return self.error(404, "No such book")
            return getattr(self, "get_" + what.replace(".md", "_md"))(book_id, me)
        return self.error(404, "Not found")

    def do_POST(self):
        path = unquote(urlparse(self.path).path)
        if not self.same_origin():
            return self.error(403, "Cross-site request refused")
        if path == "/api/login":
            return self.login()
        me = self.session()
        if not me:
            self.close_connection = True
            return self.error(401, "Please log in")
        if path == "/api/logout":
            self.library.db.run("DELETE FROM sessions WHERE token_hash = ?", (me["token_hash"],))
            return self.json({"ok": True}, headers={"Set-Cookie": self.cookie_header("", 0)})
        if path == "/api/books":
            return self.upload(me)
        m = re.match(r"^/api/books/([0-9a-f]{16})/state$", path)
        if m:
            return self.put_state(m.group(1), me)
        m = re.match(r"^/api/books/([0-9a-f]{16})/live$", path)
        if m:
            return self.live_event(m.group(1), me)
        m = re.match(r"^/api/books/([0-9a-f]{16})/finished$", path)
        if m:
            return self.set_finished(m.group(1), me)
        m = re.match(r"^/api/books/([0-9a-f]{16})/export\.epub$", path)
        if m:
            return self.export_epub(m.group(1), me)
        return self.error(404, "Not found")

    def do_PUT(self):
        self.do_POST()

    def do_DELETE(self):
        path = unquote(urlparse(self.path).path)
        if not self.same_origin():
            return self.error(403, "Cross-site request refused")
        me = self.session()
        if not me:
            return self.error(401, "Please log in")
        m = re.match(r"^/api/books/([0-9a-f]{16})$", path)
        if not m or not self.library.row(m.group(1)):
            return self.error(404, "No such book")
        self.library.remove(m.group(1))
        return self.json({"ok": True})

    # login

    def login(self):
        ip = self.client_ip()
        now = time.time()
        with self.failures_lock:
            recent = [t for t in self.failures.get(ip, []) if now - t < LOGIN_WINDOW]
            self.failures[ip] = recent
            if len(recent) >= LOGIN_ATTEMPTS:
                return self.error(429, "Too many wrong passwords. Try again in a few minutes.")
        body = self.read_json()
        if not isinstance(body, dict):
            return self.error(400, "Bad request")
        name = " ".join(str(body.get("name") or "").split())[:40]
        password = str(body.get("password") or "")
        if not name:
            return self.error(400, "Please enter your name")
        if not verify_password(password, self.password_hash):
            with self.failures_lock:
                self.failures.setdefault(ip, []).append(now)
            time.sleep(0.4)
            return self.error(403, "Wrong password")
        token = secrets.token_urlsafe(32)
        self.library.db.run("DELETE FROM sessions WHERE expires < ?", (int(now),))
        self.library.db.run(
            "INSERT INTO sessions (token_hash, user, name, expires) VALUES (?, ?, ?, ?)",
            (hashlib.sha256(token.encode()).hexdigest(), user_key(name), name, int(now + SESSION_SECONDS)),
        )
        return self.json({"ok": True, "name": name},
                         headers={"Set-Cookie": self.cookie_header(token, SESSION_SECONDS)})

    # books

    def list_books(self, me):
        readers = {}
        for r in self.library.db.all("SELECT book_id, user, name, progress, updated FROM states ORDER BY updated DESC"):
            readers.setdefault(r["book_id"], []).append(r)
        finished = {}
        for r in self.library.db.all("SELECT book_id, user, name, at FROM finished"):
            finished.setdefault(r["book_id"], {})[r["user"]] = r
        rows = self.library.db.all("SELECT * FROM books ORDER BY added_at DESC")
        return self.json({"me": me["name"], "books": [
            book_json(r, readers.get(r["id"], []), me["user"], finished.get(r["id"])) for r in rows]})

    def upload(self, me):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0:
            return self.error(400, "Empty upload")
        if length > MAX_UPLOAD:
            self.close_connection = True
            return self.error(413, f"That file is larger than {MAX_UPLOAD // (1024 * 1024)} MB")
        filename = clean_filename(unquote(self.headers.get("X-Filename") or "book.epub"))
        tmp = self.library.tmp_dir / f"{secrets.token_hex(8)}.part"
        sha = hashlib.sha256()
        remaining = length
        try:
            with open(tmp, "wb") as f:
                while remaining:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ConnectionError("upload ended early")
                    sha.update(chunk)
                    f.write(chunk)
                    remaining -= len(chunk)
        except (OSError, ConnectionError):
            tmp.unlink(missing_ok=True)
            self.close_connection = True
            return self.error(400, "The upload was interrupted")
        try:
            row, duplicate = self.library.add(tmp, sha.hexdigest(), filename, length, me["name"])
        except BookError as e:
            return self.error(422, str(e))
        readers = self.library.db.all("SELECT user, name, progress, updated FROM states WHERE book_id = ?", (row["id"],))
        finished = {r["user"]: r for r in self.library.db.all(
            "SELECT user, name, at FROM finished WHERE book_id = ?", (row["id"],))}
        return self.json({"book": book_json(row, readers, me["user"], finished), "duplicate": duplicate},
                         200 if duplicate else 201)

    def reader_page(self, book_id, me):
        if not self.library.row(book_id):
            return self.redirect("/")
        config = {
            "book": f"/api/books/{book_id}/info",
            "state": f"/api/books/{book_id}/state",
            "notes": f"/api/books/{book_id}/notes.md",
            "files": f"/files/{book_id}/",
            "home": "/",
            "export": f"/api/books/{book_id}/export.epub",
            "finished": {"url": f"/api/books/{book_id}/finished", "at": self.finished_at(book_id, me)},
            "club": {
                "others": f"/api/books/{book_id}/others",
                "events": f"/api/books/{book_id}/events",
                "live": f"/api/books/{book_id}/live",
            },
        }
        html = (READER / "index.html").read_text("utf-8")
        html = html.replace('href="/static/style.css"', 'href="/reader/style.css"')
        script = f"<script>window.READER_CONFIG = {json.dumps(config)};</script>\n"
        html = html.replace('<script src="/static/app.js"></script>', script + '<script src="/reader/app.js"></script>')
        self.send(200, html, "text/html; charset=utf-8")

    def book_file(self, book_id, name):
        book = self.library.open(book_id)
        if not book or name not in book.names:
            return self.error(404, "Not in book")
        ext = posixpath.splitext(name)[1].lower()
        ctype = MIME.get(ext) or mimetypes.guess_type(name)[0] or "application/octet-stream"
        self.send(200, book.read(name), ctype, cache="private, max-age=604800, immutable")

    def get_info(self, book_id, me):
        book = self.library.open(book_id)
        if not book:
            return self.error(404, "No such book")
        info = book.info()
        info.pop("file", None)
        self.json(info)

    def load_state(self, book_id, me):
        row = self.library.db.one("SELECT state FROM states WHERE book_id = ? AND user = ?", (book_id, me["user"]))
        if row:
            try:
                return json.loads(row["state"])
            except json.JSONDecodeError:
                pass
        return {"version": 1, "position": None, "annotations": [], "bookmarks": [], "drawings": [], "settings": {}}

    def get_state(self, book_id, me):
        state = self.load_state(book_id, me)
        row = self.library.db.one("SELECT settings, updated FROM prefs WHERE user = ?", (me["user"],))
        if row:
            try:
                prefs = json.loads(row["settings"])
            except json.JSONDecodeError:
                prefs = {}
            if isinstance(prefs, dict):
                book_settings = state.get("settings") if isinstance(state.get("settings"), dict) else {}
                state["settings"] = {**book_settings, **prefs}
                state["settingsAt"] = row["updated"]
        self.json(state)

    def put_state(self, book_id, me):
        if not self.library.row(book_id):
            return self.error(404, "No such book")
        state = self.read_json(MAX_STATE)
        if not isinstance(state, dict) or not isinstance(state.get("annotations", []), list):
            return self.error(400, "Bad state")
        with self.state_lock:
            row = self.library.db.one("SELECT state FROM states WHERE book_id = ? AND user = ?", (book_id, me["user"]))
            if row:
                try:
                    state = merge_states(json.loads(row["state"]), state)
                except json.JSONDecodeError:
                    pass
            self.store_state(book_id, me, state)
            settings = state.get("settings")
            at = state.get("settingsAt") if isinstance(state.get("settingsAt"), (int, float)) else 0
            if isinstance(settings, dict):
                prefs = {k: v for k, v in settings.items() if k not in PER_BOOK_SETTINGS}
                self.library.db.run(
                    "INSERT INTO prefs (user, settings, updated) VALUES (?, ?, ?) "
                    "ON CONFLICT (user) DO UPDATE SET settings = excluded.settings, updated = excluded.updated "
                    "WHERE excluded.updated >= prefs.updated",
                    (me["user"], json.dumps(prefs, ensure_ascii=False), int(at)),
                )
                prefs_row = self.library.db.one("SELECT settings, updated FROM prefs WHERE user = ?", (me["user"],))
                if prefs_row and prefs_row["updated"] > at:
                    state["settings"] = {**settings, **json.loads(prefs_row["settings"])}
                    state["settingsAt"] = prefs_row["updated"]
        self.json({"ok": True, "state": state})
        client = self.headers.get("X-Client", "")
        self.hub.send(book_id, "changed", {"user": me["user"], "name": me["name"],
                                           "client": client if CLIENT_ID.match(client) else None})

    def store_state(self, book_id, me, state):
        try:
            progress = min(1.0, max(0.0, float(state.get("progress") or 0)))
        except (TypeError, ValueError):
            progress = 0.0
        self.library.db.run(
            "INSERT INTO states (book_id, user, name, state, progress, updated) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT (book_id, user) DO UPDATE SET name = excluded.name, state = excluded.state, "
            "progress = excluded.progress, updated = excluded.updated",
            (book_id, me["user"], me["name"], json.dumps(state, ensure_ascii=False), progress, int(time.time())),
        )

    def get_others(self, book_id, me):
        out = []
        for row in self.library.db.all("SELECT user, name, state FROM states WHERE book_id = ? AND user != ?",
                                       (book_id, me["user"])):
            try:
                state = json.loads(row["state"])
            except json.JSONDecodeError:
                continue
            anns = state.get("annotations") if isinstance(state.get("annotations"), list) else []
            drawings = state.get("drawings") if isinstance(state.get("drawings"), list) else []
            if anns or drawings:
                out.append({"user": row["user"], "name": row["name"], "annotations": anns, "drawings": drawings})
        self.json(out)

    def events(self, book_id, me, query):
        client = (query.get("client") or [""])[0]
        if not CLIENT_ID.match(client):
            return self.error(400, "Bad client id")
        watcher = Watcher(client, me["user"], me["name"], (query.get("live") or [""])[0] == "1")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        self.hub.join(book_id, watcher)
        last = self.hub.last_page(book_id)
        if watcher.live and last and last["client"] != client:
            watcher.push("page", dict(last, join=True))
        try:
            self.wfile.write(b"retry: 3000\n\n")
            self.wfile.flush()
            while True:
                try:
                    event, data = watcher.queue.get(timeout=PING_SECONDS)
                except queue.Empty:
                    self.wfile.write(b": ping\n\n")
                else:
                    if event == "bye":
                        break
                    payload = json.dumps(data, ensure_ascii=False)
                    self.wfile.write(f"event: {event}\ndata: {payload}\n\n".encode())
                self.wfile.flush()
        except OSError:
            pass
        finally:
            self.hub.leave(book_id, watcher)

    def finished_at(self, book_id, me):
        row = self.library.db.one("SELECT at FROM finished WHERE book_id = ? AND user = ?", (book_id, me["user"]))
        return row["at"] if row else None

    def set_finished(self, book_id, me):
        if not self.library.row(book_id):
            return self.error(404, "No such book")
        body = self.read_json()
        if not isinstance(body, dict) or not isinstance(body.get("finished"), bool):
            return self.error(400, "Bad request")
        if body["finished"]:
            self.library.db.run(
                "INSERT INTO finished (book_id, user, name, at) VALUES (?, ?, ?, ?) "
                "ON CONFLICT (book_id, user) DO UPDATE SET name = excluded.name",
                (book_id, me["user"], me["name"], int(time.time())),
            )
        else:
            self.library.db.run("DELETE FROM finished WHERE book_id = ? AND user = ?", (book_id, me["user"]))
        self.json({"finishedAt": self.finished_at(book_id, me)})

    def export_epub(self, book_id, me):
        row = self.library.row(book_id)
        book = self.library.open(book_id)
        if not row or not book:
            return self.error(404, "No such book")
        payload = self.read_json(64 * 1024 * 1024)
        try:
            data = annotated_epub(book, payload)
        except ValueError as e:
            return self.error(400, f"Could not build the EPUB: {e}")
        name = posixpath.splitext(row["filename"])[0][:120] + " (annotated).epub"
        ascii_name = re.sub(r'[^\x20-\x7e]|["\\]', "_", name)
        self.send(200, data, "application/epub+zip",
                  {"Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"})

    def live_event(self, book_id, me):
        if not self.library.row(book_id):
            return self.error(404, "No such book")
        body = self.read_json()
        if not isinstance(body, dict) or not CLIENT_ID.match(str(body.get("client") or "")):
            return self.error(400, "Bad request")
        if body.get("type") != "page" or not isinstance(body.get("href"), str) or not isinstance(body.get("offset"), int):
            return self.error(400, "Bad event")
        self.hub.page(book_id, body["client"], me["name"], body["href"][:500], max(0, body["offset"]))
        self.json({"ok": True})

    def get_notes_md(self, book_id, me):
        book = self.library.open(book_id)
        if not book:
            return self.error(404, "No such book")
        row = self.library.row(book_id)
        name = re.sub(r"[^\w.-]+", "_", posixpath.splitext(row["filename"])[0])[:80] or book_id
        self.send(200, notes_markdown(book, self.load_state(book_id, me)), "text/markdown; charset=utf-8",
                  {"Content-Disposition": f'attachment; filename="{name}.notes.md"'})

    def get_cover(self, book_id, me):
        row = self.library.row(book_id)
        book = self.library.open(book_id)
        if not row["cover"] or not book or row["cover"] not in book.names:
            return self.error(404, "No cover")
        ext = posixpath.splitext(row["cover"])[1].lower()
        ctype = MIME.get(ext) or mimetypes.guess_type(row["cover"])[0] or "image/jpeg"
        self.send(200, book.read(row["cover"]), ctype, cache="private, max-age=604800, immutable")

    def get_download(self, book_id, me):
        row = self.library.row(book_id)
        path = self.library.path(book_id)
        if not path.is_file():
            return self.error(404, "File missing")
        ascii_name = re.sub(r'[^\x20-\x7e]|["\\]', "_", row["filename"])
        disposition = f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(row['filename'])}"
        self.send(200, path.read_bytes(), "application/epub+zip", {"Content-Disposition": disposition},
                  cache="private, max-age=604800, immutable")


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "hash-password":
        password = sys.stdin.read().rstrip("\n")
        if not password:
            sys.exit("bookclub: give the password on stdin")
        print(hash_password(password))
        return
    if len(sys.argv) > 1:
        sys.exit(__doc__)

    Handler.password_hash = load_password_hash()
    Handler.library = Library(DATA)
    Handler.hub = Hub()
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    httpd.daemon_threads = True
    print(f"Book club library on http://{HOST}:{PORT}/  (data: {DATA})", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print()
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
