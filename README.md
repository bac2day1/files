# Files

A private file host you run yourself. Drop files in, organize them in folders, edit text and Markdown right in the browser, and hand out secure links, passes, and QR codes, all behind an authenticator-app (or passkey) login.

Two web addresses keep it safe: an **admin site** where only you sign in, and a separate **content site** that serves the links you share. Anything you share can never touch your admin login.

## Highlights

**Organize**
- Folders in a left sidebar, with drag and drop between folders and rows
- Favorites pinned at the top of the sidebar (star, or press `F`)
- Sortable columns, a file-type column, multi-select with a quick action bar
- Trash with auto-pruning, restore, and an empty button

**Find**
- One search box for file names and file contents (word matches and meaning-style matches)

**See**
- Hover preview on the file icon or name: text, images, PDFs, media, and rendered HTML pages
- Quick Look viewer with keyboard navigation
- Pictures: PNG, JPEG, GIF, WebP, **SVG** (rendered through a locked-down response so scripts never run; "Code" button edits the source), **HEIC/HEIF** and **Paint.NET (.pdn)** shown as converted previews
- Video: speed chips, volume, picture-in-picture, download, theater mode and large play/pause icons, in Quick Look and on shared video pages; while playing, → skips 10 s and ← back 5 s (keys K, J, L, M, T, P, `[`, `]`)
- Animated GIF/WebP/APNG flagged "Animated"; transparent images shown on a dark checkerboard

**Edit**
- Plain editor for text and code, rich Formatted/Markdown editor for `.md`
- Save, undo, redo, revert; conflict protection if the file changed elsewhere
- Version history back to the original, with a side-by-side diff and one-click restore

**Share**
- One merged Share panel: link, QR code, expiry, and file-type limits together
- The same secure address for everything in a folder, so relative links keep working
- Share a whole folder, or pick files and share them as an informal folder
- Passes for uploads from other people, with an approval step

**Safe by design**
- Sign in with a 6-digit authenticator code (auto-submits) or a passkey; backup codes included
- Confirmed deletes and sign-out
- Admin and content hosts are separate origins; shared HTML is sandboxed

## Quick start (Docker)

```yaml
services:
  files:
    image: ghcr.io/bac2day1/simple-web-host:latest
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    environment:
      ADMIN_ORIGIN: https://files.example.com
      CONTENT_ORIGIN: https://drive.example.com
    volumes:
      - ./data:/data
    ports:
      - "8080:8080"
```

Point both host names at the container (a reverse proxy or tunnel with HTTPS works well), open the admin address, and follow the first-run screen. The one-time **setup key** is printed in the container log. A step-by-step guide with screenshots-style walkthrough is in [docs/setup-guide.html](docs/setup-guide.html).

## Settings (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADMIN_ORIGIN` | required | Address of the admin site, e.g. `https://files.example.com` |
| `CONTENT_ORIGIN` | required | Address for shared links. Must be a **different host name** from the admin one |
| `DATA_DIR` | `./data` | Where files, trash, versions, and the database live. Back this up |
| `PORT` / `BIND_HOST` | `8080` / `0.0.0.0` | Where the server listens |
| `MAX_ADMIN_FILE_GB` | `20` | Largest file you can upload |
| `MAX_PASS_FILE_GB` | `2` | Largest file a pass holder can upload |
| `MAX_FOLDER_GB` / `MAX_ZIP_GB` | `20` | Folder size and ZIP download limits |
| `MIN_FREE_GB` | `1` | Uploads stop when free disk space falls below this |
| `SESSION_DAYS` | `7` | How long you stay signed in |

## Develop

Requires Node 22 or newer.

```sh
npm install
npm run dev:server   # API on :8080 (needs ADMIN_ORIGIN and CONTENT_ORIGIN set)
npm run dev:web      # Vite dev server for the interface
npm run typecheck
npm test
npm run build        # web -> dist/web, server -> dist/server
npm start
```

For local work, use two `*.localhost` names, for example `ADMIN_ORIGIN=http://admin.localhost:8080` and `CONTENT_ORIGIN=http://content.localhost:8080`. Chrome resolves them with no setup.

## How it is built

- **Server**: Fastify 5 (TypeScript). A JSON file database, plain folders on disk for your files, chunked resumable uploads, range requests for media, streaming ZIPs.
- **Web**: React 19 + Vite. Editors use TipTap for Markdown.
- **Pictures**: `heic-decode` and `jpeg-js` convert HEIC; a built-in reader flattens Paint.NET layers. Converted copies are cached (400 MB cap) and originals are never touched.
- **Login**: TOTP (RFC 6238) and WebAuthn passkeys via `@simplewebauthn`.
- **Tests**: Vitest, covering the API end to end plus the diff, Markdown-safety, and image code.

```
server/src   API, auth, uploads, search, image conversion, sharing pages
server/test  API and image tests
web/src      The interface (files, editor, history, settings, share, preview)
web/test     Interface logic tests
docs         Setup guide
```

## Good to know

- Previews of HEIC and Paint.NET files are converted copies; downloads return the original file.
- Public share pages serve HEIC/PDN originals as-is (they are not converted there).
- HTML hover previews run in an isolated box: no network, no cookies, no external assets.
- Text editing is limited to files of 1 MB or less; the original upload plus the 50 most recent versions are kept per text file.
- Trashing an item permanently turns off its links and passes.
