# Bibliothek

The book club's online library. Members log in with the club password and their name, add EPUBs
from the browser (button or drag and drop), and click a book to read it in the EPUB reader.

- **Shelf:** covers, search, sorting, everyone's reading progress as little avatars, download
  the original EPUB, remove a book.
- **Reader:** the same reader as `~/projects/epubreader` (arrow keys, highlights, notes,
  drawings, bookmarks, search). Everything is saved per member and book on the server.
- **Club button (people icon) in the reader:**
  - *Show the others' highlights & notes*: other members' highlights, notes and drawings appear
    read-only in their color; hover to see who. They are listed in the notes panel too.
  - *Live*: everyone with Live on turns pages together. Whoever turns the page leads.
    New highlights and drawings show up for the others right away. `L` toggles it.
  - Who has the book open right now.

## Run it locally

```sh
BOOKCLUB_PASSWORD=test python3 server.py      # http://127.0.0.1:8806
```

Standard library only. Data goes to `./data` (`BOOKCLUB_DATA` to change): the EPUBs in
`books/<id>.epub` and everything else in `library.db` (SQLite). A book's id is derived from
its content, so the same file uploaded twice is recognized, and removing and re-adding a book
brings everyone's notes back.

| Variable | Default | |
|---|---|---|
| `BOOKCLUB_HOST` / `BOOKCLUB_PORT` | `127.0.0.1` / `8806` | listen address |
| `BOOKCLUB_DATA` | `./data` | books and database |
| `BOOKCLUB_PASSWORD` | | plain password, for local use |
| `BOOKCLUB_PASSWORD_HASH_FILE` | | file with a hash from `hash-password` |
| `CREDENTIALS_DIRECTORY` | | systemd credentials, `pwhash` in it wins |
| `BOOKCLUB_MAX_UPLOAD_MB` | `100` | largest accepted EPUB |

`printf '%s' 'the password' | python3 server.py hash-password` prints a scrypt hash for the server.

## The reader

`reader/` is a copy of `~/projects/epubreader/static`. The reader takes its URLs from
`window.READER_CONFIG`, which `server.py` injects, and only shows the club features when that
config has a `club` entry. After changing the reader there, copy it over:

```sh
cp ~/projects/epubreader/static/{index.html,app.js,style.css} reader/
```

## Deploying

Packaged by `flake.nix` as `bookclub-server`; the server module is
`~/nixcfg/nixos/server/bookclub.nix` (https://bibliothek.buggly.de).
