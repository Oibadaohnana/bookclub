"""EPUB parsing shared by the library and the reader: package metadata,
reading order, table of contents and printed page labels.

Copied from ~/projects/epubreader/reader.py, standard library only."""

import html
import posixpath
import re
import threading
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
        if nav and nav["href"] in self.names:
            self.toc = self._toc_from_nav(nav["href"])
        if not self.toc:
            ncx_id = spine_el.get("toc")
            ncx = manifest.get(ncx_id) or next(
                (i for i in manifest.values() if i["type"] == "application/x-dtbncx+xml"), None)
            if ncx and ncx["href"] in self.names:
                self.toc = self._toc_from_ncx(ncx["href"])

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
