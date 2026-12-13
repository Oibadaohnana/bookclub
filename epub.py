"""EPUB parsing shared by the library and the reader: package metadata,
reading order, table of contents and printed page labels.

Copied from ~/projects/epubreader/reader.py, standard library only."""

import html
import io
import posixpath
import re
import threading
import time
import xml.etree.ElementTree as ET
import zipfile
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote

NS = {
    "c": "urn:oasis:names:tc:opendocument:xmlns:container",
    "opf": "http://www.idpf.org/2007/opf",
    "dc": "http://purl.org/dc/elements/1.1/",
    "ncx": "http://www.daisy.org/z3986/2005/ncx/",
    "enc": "http://www.w3.org/2001/04/xmlenc#",
}

FONT_OBFUSCATION = {
    "http://www.idpf.org/2008/embedding",
    "http://ns.adobe.com/pdf/enc#RC",
}

MIME = {
    ".xhtml": "application/xhtml+xml",
    ".html": "text/html",
    ".htm": "text/html",
    ".css": "text/css",
    ".ncx": "application/x-dtbncx+xml",
    ".opf": "application/oebps-package+xml",
    ".svg": "image/svg+xml",
    ".otf": "font/otf",
    ".ttf": "font/ttf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".js": "text/javascript",
}

MAX_BODY = 32 * 1024 * 1024


class BookError(Exception):
    pass


def resolve(base_file, href):
    """Resolve an href found in base_file to a full path inside the zip."""
    href = unquote(href.split("#", 1)[0])
    return posixpath.normpath(posixpath.join(posixpath.dirname(base_file), href))


def resolve_keep_fragment(base_file, href):
    path, _, frag = href.partition("#")
    full = resolve(base_file, path) if path else base_file
    return f"{full}#{frag}" if frag else full


class NavParser(HTMLParser):
    """Pulls the nested <ol>/<li>/<a> tree out of an EPUB 3 nav document."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = []
        self.nav_depth = 0
        self.toc_depth = None
        self.done = False
        self.lists = []
        self.items = []
        self.in_label = None
        self.label = []

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "nav":
            self.nav_depth += 1
            kind = (a.get("epub:type") or a.get("role") or "").lower()
            if self.toc_depth is None and not self.done and ("toc" in kind or not kind):
                self.toc_depth = self.nav_depth
            return
        if self.toc_depth is None:
            return
        if tag == "ol":
            self.lists.append(self.items[-1]["children"] if self.items else self.root)
        elif tag == "li":
            entry = {"label": "", "href": None, "children": []}
            (self.lists[-1] if self.lists else self.root).append(entry)
            self.items.append(entry)
        elif tag in ("a", "span") and self.items and not self.items[-1]["label"] and self.in_label is None:
            self.in_label = tag
            self.label = []
            if tag == "a" and a.get("href"):
                self.items[-1]["href"] = a["href"]

    def handle_endtag(self, tag):
        if tag == "nav":
            if self.nav_depth == self.toc_depth:
                self.toc_depth = None
                self.done = bool(self.root)
            self.nav_depth -= 1
            return
        if self.toc_depth is None:
            return
        if tag == self.in_label:
            self.in_label = None
            if self.items:
                self.items[-1]["label"] = " ".join("".join(self.label).split())
        elif tag == "li" and self.items:
            self.items.pop()
        elif tag == "ol" and self.lists:
            self.lists.pop()

    def handle_data(self, data):
        if self.in_label:
            self.label.append(data)


class Book:
    def __init__(self, path):
        self.path = Path(path).expanduser().resolve()
        if not self.path.is_file():
            raise BookError(f"No such file: {self.path}")
        try:
            self.zip = zipfile.ZipFile(self.path)
        except zipfile.BadZipFile:
            raise BookError(f"Not an EPUB (not a zip file): {self.path}")
        self.lock = threading.Lock()
        self.names = set(self.zip.namelist())
        self._check_drm()
        self._parse()

    def read(self, name):
        with self.lock:
            return self.zip.read(name)

    def text(self, name):
        return self.read(name).decode("utf-8", errors="replace")

    def _check_drm(self):
        if "META-INF/rights.xml" in self.names:
            raise BookError("This EPUB is DRM-protected (META-INF/rights.xml) and can't be read here.")
        if "META-INF/encryption.xml" not in self.names:
            return
        root = ET.fromstring(self.read("META-INF/encryption.xml"))
        for data in root.iter(f"{{{NS['enc']}}}EncryptedData"):
            method = data.find("enc:EncryptionMethod", NS)
            algo = method.get("Algorithm") if method is not None else ""
            if algo not in FONT_OBFUSCATION:
                raise BookError("This EPUB is DRM-protected (encrypted content) and can't be read here.")

    def _parse(self):
        try:
            container = ET.fromstring(self.read("META-INF/container.xml"))
            self.opf_path = container.find(".//c:rootfile", NS).get("full-path")
            opf = ET.fromstring(self.read(self.opf_path))
        except (KeyError, AttributeError, ET.ParseError) as e:
            raise BookError(f"Can't read the EPUB package: {e}")

        md = opf.find("opf:metadata", NS)
        self.title = (md.findtext("dc:title", "", NS) or self.path.stem).strip()
        self.creators = [c.text.strip() for c in md.findall("dc:creator", NS) if c.text and c.text.strip()]
        self.language = (md.findtext("dc:language", "", NS) or "").strip()

        manifest = {}
        for item in opf.find("opf:manifest", NS):
            href = item.get("href")
            if not href:
                continue
            manifest[item.get("id")] = {
                "href": resolve(self.opf_path, href),
                "type": item.get("media-type", ""),
                "props": (item.get("properties") or "").split(),
            }

        self.cover = None
        for item in manifest.values():
            if "cover-image" in item["props"]:
                self.cover = item["href"]
        if not self.cover:
            meta = md.find("opf:meta[@name='cover']", NS)
            if meta is not None and meta.get("content") in manifest:
                self.cover = manifest[meta.get("content")]["href"]

        spine_el = opf.find("opf:spine", NS)
        self.spine = []
        for ref in spine_el.findall("opf:itemref", NS):
            item = manifest.get(ref.get("idref"))
            if not item or item["href"] not in self.names:
                continue
            if ref.get("linear") == "no":
                continue
            self.spine.append(self._spine_entry(item["href"]))
        if not self.spine:
            raise BookError("The EPUB has no readable chapters.")

        self.toc = []
        nav = next((i for i in manifest.values() if "nav" in i["props"]), None)
        self.nav_path = nav["href"] if nav and nav["href"] in self.names else None
        ncx = manifest.get(spine_el.get("toc")) or next(
            (i for i in manifest.values() if i["type"] == "application/x-dtbncx+xml"), None)
        self.ncx_path = ncx["href"] if ncx and ncx["href"] in self.names else None
        if self.nav_path:
            self.toc = self._toc_from_nav(self.nav_path)
        if not self.toc and self.ncx_path:
            self.toc = self._toc_from_ncx(self.ncx_path)

    def _spine_entry(self, href):
        raw = self.text(href)
        body = re.sub(r"(?is)^.*?<body[^>]*>|</body>.*$|<head.*?</head>", "", raw)
        size = len(html.unescape(re.sub(r"(?s)<[^>]+>", "", body)))
        pages = []
        for tag in re.finditer(r"<[a-zA-Z][^>]*(?:epub:type=\"[^\"]*pagebreak|role=\"doc-pagebreak)[^>]*>", raw):
            m = re.search(r"\btitle=\"([^\"]*)\"", tag.group(0)) or re.search(r"\bid=\"(?:page_?)?([^\"]*)\"", tag.group(0))
            if m:
                pages.append(html.unescape(m.group(1)))
        return {"href": href, "size": max(size, 1), "lastPage": pages[-1] if pages else None}

    def _toc_from_nav(self, nav_href):
        parser = NavParser()
        parser.feed(self.text(nav_href))

        def fix(entries):
            out = []
            for e in entries:
                out.append({
                    "label": e["label"] or "Untitled",
                    "href": resolve_keep_fragment(nav_href, e["href"]) if e["href"] else None,
                    "children": fix(e["children"]),
                })
            return out

        return fix(parser.root)

    def _toc_from_ncx(self, ncx_href):
        root = ET.fromstring(self.read(ncx_href))

        def walk(parent):
            out = []
            for point in parent.findall("ncx:navPoint", NS):
                label = " ".join((point.findtext("ncx:navLabel/ncx:text", "", NS) or "").split())
                content = point.find("ncx:content", NS)
                src = content.get("src") if content is not None else None
                out.append({
                    "label": label or "Untitled",
                    "href": resolve_keep_fragment(ncx_href, src) if src else None,
                    "children": walk(point),
                })
            return out

        nav_map = root.find("ncx:navMap", NS)
        return walk(nav_map) if nav_map is not None else []

    def info(self):
        return {
            "title": self.title,
            "creators": self.creators,
            "language": self.language,
            "file": str(self.path),
            "cover": self.cover,
            "spine": self.spine,
            "toc": self.toc,
            "opf": self.opf_path,
        }


def notes_markdown(book, state):
    order = {s["href"]: i for i, s in enumerate(book.spine)}
    anns = sorted(
        (a for a in state.get("annotations", []) if isinstance(a, dict)),
        key=lambda a: (order.get(a.get("href"), 10**9), a.get("start", 0)),
    )
    lines = [f"# {book.title}", ""]
    if book.creators:
        lines += [f"_{', '.join(book.creators)}_", ""]
    if not anns:
        lines.append("No highlights yet.")
    chapter = object()
    for a in anns:
        if a.get("chapter") != chapter:
            chapter = a.get("chapter")
            lines += [f"## {chapter or 'Untitled'}", ""]
        quote = " ".join(str(a.get("text", "")).split())
        page = f" — p. {a['page']}" if a.get("page") else ""
        lines.append(f"> {quote}{page}")
        note = str(a.get("note") or "").strip()
        if note:
            lines += [""] + note.splitlines()
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


MERGED_LISTS = ("annotations", "bookmarks", "drawings")
TOMBSTONE_DAYS = 180


def _stamp(item):
    for key in ("updated", "created"):
        value = item.get(key)
        if isinstance(value, (int, float)):
            return value
    return 0


def merge_states(old, new):
    """Combine a saved state with one a device just sent, item by item.

    Highlights, bookmarks and drawings are matched by id and the newer copy
    wins. `deleted` maps ids to the time they were removed, so a device that
    still has an old copy cannot bring a deleted item back; anything changed
    after its deletion (an undo) stays. The reading position with the newer
    timestamp wins, and so do the settings changed last."""
    if not isinstance(old, dict):
        return new
    out = dict(new)
    deleted = {}
    for src in (old.get("deleted"), new.get("deleted")):
        if isinstance(src, dict):
            for key, when in src.items():
                if isinstance(when, (int, float)) and when > deleted.get(key, 0):
                    deleted[key] = when
    for name in MERGED_LISTS:
        items = {}
        order = []
        for src in (old.get(name), new.get(name)):
            if not isinstance(src, list):
                continue
            for item in src:
                if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                    continue
                current = items.get(item["id"])
                if current is None:
                    order.append(item["id"])
                    items[item["id"]] = item
                elif _stamp(item) >= _stamp(current):
                    items[item["id"]] = item
        out[name] = [items[i] for i in order if not (i in deleted and deleted[i] >= _stamp(items[i]))]
    cutoff = time.time() * 1000 - TOMBSTONE_DAYS * 86400 * 1000
    out["deleted"] = {key: when for key, when in deleted.items() if when >= cutoff}
    if (old.get("settingsAt") or 0) > (new.get("settingsAt") or 0) and isinstance(old.get("settings"), dict):
        out["settings"] = old["settings"]
        out["settingsAt"] = old["settingsAt"]
    old_pos, new_pos = old.get("position"), new.get("position")
    if isinstance(old_pos, dict) and (not isinstance(new_pos, dict) or (old_pos.get("at") or 0) > (new_pos.get("at") or 0)):
        out["position"] = old_pos
        if "progress" in old:
            out["progress"] = old["progress"]
    return out


EXPORT_NOTES = "epubreader-notes.xhtml"
EXPORT_CSS = "epubreader-highlights.css"
EXPORT_LABEL = "Highlights &amp; notes"


def _rel(target, from_file):
    return posixpath.relpath(target, posixpath.dirname(from_file) or ".")


def _patch_opf(text, notes_rel, css_rel):
    m = re.search(r"</(\w+:)?manifest\s*>", text)
    if not m:
        raise ValueError("no manifest in the package file")
    p = m.group(1) or ""
    items = f'<{p}item id="epubreader-highlights-css" href="{css_rel}" media-type="text/css"/>\n'
    if notes_rel:
        items += f'<{p}item id="epubreader-notes" href="{notes_rel}" media-type="application/xhtml+xml"/>\n'
    text = text[:m.start()] + items + text[m.start():]
    if notes_rel:
        m = re.search(r"</(\w+:)?spine\s*>", text)
        if not m:
            raise ValueError("no spine in the package file")
        text = text[:m.start()] + f'<{p}itemref idref="epubreader-notes"/>\n' + text[m.start():]
    return text


def _patch_nav(text, href):
    m = re.search(r"<nav\b[^>]*\btoc\b[^>]*>", text)
    if not m:
        return text
    end = text.find("</nav>", m.end())
    last = text.rfind("</ol>", m.end(), end)
    if end < 0 or last < 0:
        return text
    return text[:last] + f'<li><a href="{href}">{EXPORT_LABEL}</a></li>\n' + text[last:]


def _patch_ncx(text, href):
    end = text.rfind("</navMap>")
    if end < 0:
        return text
    orders = [int(n) for n in re.findall(r'playOrder="(\d+)"', text)]
    point = (f'<navPoint id="epubreader-notes" playOrder="{max(orders, default=0) + 1}">'
             f'<navLabel><text>{EXPORT_LABEL}</text></navLabel><content src="{href}"/></navPoint>\n')
    return text[:end] + point + text[end:]


def annotated_epub(book, payload):
    """A copy of the book with the reader's highlights written into its chapters.

    The browser does the text work (it knows where each highlight sits) and sends
    the changed chapters, an appendix with all highlights and notes, and a small
    stylesheet. This only swaps those into the original zip and registers the
    two new files in the package and the table of contents."""
    if not isinstance(payload, dict):
        raise ValueError("bad request")
    chapters = payload.get("chapters") or {}
    notes = payload.get("notes")
    css = payload.get("css") or ""
    spine = {s["href"] for s in book.spine}
    if not isinstance(chapters, dict) or not all(k in spine and isinstance(v, str) for k, v in chapters.items()):
        raise ValueError("only chapters of this book can be replaced")
    if notes is not None and not isinstance(notes, str) or not isinstance(css, str):
        raise ValueError("bad request")
    base = posixpath.dirname(book.opf_path)
    notes_path = posixpath.join(base, EXPORT_NOTES)
    css_path = posixpath.join(base, EXPORT_CSS)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip", compress_type=zipfile.ZIP_STORED)
        for info in book.zip.infolist():
            name = info.filename
            if name == "mimetype" or info.is_dir() or name in (notes_path, css_path):
                continue
            if name in chapters:
                data = chapters[name].encode("utf-8")
            elif name == book.opf_path:
                data = _patch_opf(book.text(name), _rel(notes_path, name) if notes else None,
                                  _rel(css_path, name)).encode("utf-8")
            elif notes and name == book.nav_path:
                data = _patch_nav(book.text(name), _rel(notes_path, name)).encode("utf-8")
            elif notes and name == book.ncx_path:
                data = _patch_ncx(book.text(name), _rel(notes_path, name)).encode("utf-8")
            else:
                data = book.read(name)
            entry = zipfile.ZipInfo(name, date_time=info.date_time)
            entry.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(entry, data)
        z.writestr(css_path, css)
        if notes:
            z.writestr(notes_path, notes)
    return out.getvalue()


def export_filename(book):
    stem = re.sub(r"[^\w .,'()-]+", "_", book.path.stem)[:120] or "book"
    return f"{stem} (annotated).epub"
