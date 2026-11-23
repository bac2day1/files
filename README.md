<h1 align="center">Files</h1>

<p align="center"><b>Your own private cloud drive. One small container, your hardware, your rules.</b><br>
Drop files in, organize them, edit documents right in the browser, and hand out secure links, passes and QR codes, all behind an authenticator-app or passkey login.</p>

<p align="center">
<a href="docs/walkthrough.html"><b>Take the interactive tour</b></a> &nbsp;·&nbsp;
<a href="#run-it-yourself">Run it yourself</a> &nbsp;·&nbsp;
<a href="#on-your-phone">Put it on your phone</a>
</p>

![The home screen: favorites and folders on the left, sortable file list with hover actions](docs/screenshots/home.png)

*Every screenshot here uses made-up sample files.*

## Why you will like it

- **It feels like a real product.** Hover any file for a live peek, press Space for Quick Look, drag files into folders, star favorites to the top.
- **It finds things.** One search box looks through file names *and* what is inside your files, including Word documents and PDFs.
- **It stays current.** Lists, search, Trash, links and Activity update live when anything changes, with no reload (a small server-sent-events stream; folder watching covers files dropped in on disk).
- **It edits things.** Text, code, Markdown and Word documents open in a friendly editor with undo, history and one-click restore.
- **Sharing is safe and simple.** One link, QR code, expiry and file-type limit in one panel. Other people can upload to you with a pass, and you approve each file. Every link shows who visited, with charts.
- **You stay in control.** Your files sit in plain folders on your own disk. No account with anyone else. The only thing the server ever fetches is a free country lookup file for link stats, once a month (switch it off with `GEO_LOOKUP=off`).

## Run it yourself

You need a computer that can run [Docker](https://www.docker.com/products/docker-desktop/) (Windows, Mac, Linux, a NAS or a Raspberry Pi all work) and about five minutes.

Files uses **two web addresses** on purpose: an *admin* address where only you sign in, and a separate *content* address that serves the links you share. That way a shared page can never touch your login. Pick the path that matches what you want:

| | Where it works | Setup |
| --- | --- | --- |
| **Agent** | Any of the three below | Paste one prompt into your coding agent |
| **A. Try it** | This computer only | Nothing to configure |
| **B. Home network** | Phones and computers on your Wi-Fi | Two lines in one file |
| **C. Anywhere** | Anywhere on the internet, with HTTPS | A domain and a small proxy |

### Agent: have your coding agent do it

Already use a coding agent such as GitHub Copilot, Claude Code, Cursor or Codex? Open it in an empty folder and paste this. It installs and starts everything, asks you only the questions that matter, and leaves the sign-in (scanning the QR code with your phone) to you:

```text
I want to run "Files", a private self-hosted file host, from https://github.com/bac2day1/files. Please set it up for me and walk me through the last steps.

1. Check that Docker is installed and running. If not, help me install Docker Desktop.
2. Clone the repo, then read README.md ("Run it yourself") and docker-compose.selfhost.yml.
3. Ask me where I want to use it: only on this computer, on other devices on my home Wi-Fi, or anywhere on the internet with HTTPS. For Wi-Fi, find this computer's local IP address and create .env from .env.example using the nip.io addresses. For the internet, ask for my two domain names and help me set up Caddy or a Cloudflare Tunnel.
4. Start it with: docker compose -f docker-compose.selfhost.yml up -d --build
   Then wait until http://localhost:8080/healthz answers.
5. Show me the FIRST-TIME SETUP key from the container logs and the exact address to open. I will sign in myself and scan the QR code with my authenticator app.
6. Do not open router ports, change firewall rules, or expose anything to the internet without asking me first. Keep all changes inside the project folder and Docker.
7. Finish by telling me how to back up (the /data volume), how to update, and how to add Files to my phone's home screen.
```

Your agent needs access to the repository. If it is private, sign in to GitHub first (`gh auth login`) or download the ZIP for it.

### A. Try it on this computer (2 minutes)

1. Get the project: `git clone https://github.com/bac2day1/files.git` and open that folder in a terminal (or download the ZIP and unzip it).
2. Start it:

   ```sh
   docker compose -f docker-compose.selfhost.yml up -d --build
   ```

3. Show the one-time **setup key**:

   ```sh
   docker compose -f docker-compose.selfhost.yml logs files
   ```

   Look for the line that starts `FIRST-TIME SETUP`.
4. Open **http://admin.localhost:8080** in Chrome or Edge, paste the setup key, scan the QR code with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and so on), and type the 6-digit code. It signs you in as soon as the sixth digit lands.

That is it. Save your backup codes when it shows them.

> `*.localhost` names only work on the same computer, and are handled for you by Chrome, Edge and Firefox. For other devices, keep reading.

### B. Use it from your phone and other computers at home

Pick a computer that stays on (a desktop, a NAS, a mini PC) and find its address on your network, something like `192.168.1.20`. Then:

1. Copy `.env.example` to `.env` and fill in the two addresses, using your own number:

   ```ini
   ADMIN_ORIGIN=http://files.192.168.1.20.nip.io:8080
   CONTENT_ORIGIN=http://drive.192.168.1.20.nip.io:8080
   ```

   [nip.io](https://nip.io) is a free service that turns those names into your address, so there is nothing to set up in your router.
2. Run the same `docker compose ... up -d --build` command as above and read the setup key from the log.
3. On any device on your Wi-Fi, open **http://files.192.168.1.20.nip.io:8080**.

Good to know: some routers block names that point to private addresses ("DNS rebind protection"). If the page will not load, either allow `nip.io` in your router, or use path C. Plain `http` also means passkeys and the "Install app" button are not offered, but the authenticator code works fine, and phones can still add Files to the home screen (see below).

### C. Reach it from anywhere, with HTTPS

Get a domain, point two names at your server (for example `files.example.com` and `drive.example.com`), and put a reverse proxy in front. With [Caddy](https://caddyserver.com) it is a few lines, and certificates are automatic:

```
files.example.com, drive.example.com {
    reverse_proxy files:8080
}
```

Run Caddy in the same compose project (or on the same Docker network), then set:

```ini
ADMIN_ORIGIN=https://files.example.com
CONTENT_ORIGIN=https://drive.example.com
```

A [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) with two public hostnames pointing at `http://files:8080` works just as well. HTTPS unlocks passkeys (sign in with a fingerprint or face) and the full installable app on phones.

Prefer the published container? Use this instead of building:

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

### Back it up, update it

- **Backup:** everything lives in the `/data` volume (your files, trash, versions and the login secret). Copy that folder and you have it all.
- **Update:** `git pull`, then run the same `up -d --build` command again. Your files stay put.
- **Lost your phone?** Type one of your backup codes on the sign-in screen instead of the 6-digit code.

## On your phone

Files is built to be used one-handed: the header slims down, file actions slide into a menu, and tap targets are big. Until there is a store app, put it on your home screen and it behaves like one.

<img src="docs/screenshots/phone-menu.png" alt="Phone layout with the file options sheet" width="260">

**Android (Chrome)**
1. Open your Files address in Chrome and sign in.
2. Tap the **⋮** menu, then **Add to Home screen** (or **Install app** if you see it, which needs HTTPS).
3. Tap **Add**. Files now opens full screen with its own icon.

**iPhone or iPad (Chrome or Safari)**
1. Open your Files address and sign in.
2. Tap **Share**, then **Add to Home Screen**, then **Add**.

If an old grey "T" icon is already on your home screen, delete it and add it again so the new icon is picked up.

## A quick look

![Hovering a web page file shows it rendered](docs/screenshots/hover-preview.png)
**Hover to peek.** Rest the pointer on a file's icon or name to see what is inside, including web pages drawn as they will look.

![Search results with a large preview that highlights the first match](docs/screenshots/search-preview.png)
**Search names and contents.** Hover a result for a bigger preview that jumps to the first match and highlights every hit.

![The options menu on a search result](docs/screenshots/search-menu.png)
**Do everything from search.** Each result has the full set of file options, plus *Go to folder*.

| Quick Look: pictures | Quick Look: editing |
| --- | --- |
| ![Quick Look showing a picture](docs/screenshots/quick-look-picture.png) | ![Editing a Markdown file with formatting buttons](docs/screenshots/quick-look-editor.png) |

![Editing a Word document in Quick Look](docs/screenshots/quick-look-word.png)
**Word documents, lightly editable.** Headings, lists, tables, bold, italic and underline open in the same friendly editor. The original is always kept in History.

| Approve uploads from a toast | The approvals inbox |
| --- | --- |
| ![A toast asking to approve or deny an upload](docs/screenshots/approval-toast.png) | ![The inbox listing files waiting for approval](docs/screenshots/approval-inbox.png) |

| The page people see when you give them an upload pass | Light theme |
| --- | --- |
| ![Anonymous upload page showing the guest's own uploads, supported types and a progress card](docs/screenshots/upload-page.png) | ![Light theme](docs/screenshots/light-theme.png) |

## Everything it does

**Organize**
- Folders in a left sidebar, with drag and drop between folders and rows, drag files **or whole folders** onto the page (or use **Upload folder**) to upload; folders keep their structure (A/B/C lands as A/B/C, hidden files and unsupported types inside are left out), and (Chromium browsers) drag a single file or folder out to the desktop to save it
- Favorites pinned at the top of the sidebar (star, or press `F`)
- Sortable columns, a file-type column, multi-select with a quick action bar
- Every place has its own address (folders, a file open in Quick Look, Trash, each Settings tab, searches with their filters), so refresh keeps you where you were, Back/Forward work, and you can bookmark or paste a link straight to a spot
- Right-click a file (or a selection) for a full action menu, including group actions like move, share and ZIP
- "5 min ago" modified times (hover for the exact date), and a **v3**-style chip on files with earlier versions
- Trash with auto-pruning, restore, and an empty button; choose how long it keeps things (7, 30, 90 days or forever) right on the Trash page
- Settings has four tabs: **Activity** (a searchable, filterable history with infinite scroll), **Shared links**, **Security**, and **People** (owner only)
- **More than one person:** the owner adds people from Settings → People. Each person gets a one-time invite link (good for 7 days), registers their own passkey, and then has a completely separate drive with the same features, starting with a copy of the walkthrough in their home folder. The owner can re-invite (the way back in if a passkey is lost), remove a single passkey (the person is signed out everywhere at once; passkeys can only be removed, never added for someone), switch a person off and on, or delete them (typing their name to confirm), but cannot see their files. Invite links come with a Copy button and a QR code, like a share. People sign in with a passkey only, with no authenticator code or backup codes

**Find**
- One search box for file names and file contents (word matches and meaning-style matches), including `.docx` text
- Every result is labelled **Strong**, **Good** or **Possible** with a three-bar signal (whole search in the name or every word as typed / every word found loosely / similar meaning or part of the search), strongest first
- Every result has the full options menu (share, rename, move, versions, trash, favorite) plus **Go to folder**
- Hover a result for a larger preview that highlights the first match in the document

**See**
- Hover preview on the file icon or name: text, images, PDFs, media, and rendered HTML pages
- Quick Look viewer with keyboard navigation
- Pictures: PNG, JPEG, GIF, WebP, **SVG** (rendered through a locked-down response so scripts never run; "Code" button edits the source), **HEIC/HEIF** and **Paint.NET (.pdn)** shown as converted previews
- Video: speed chips, volume, download, picture-in-picture, theater mode and large play/pause icons, in Quick Look and on shared video pages; hovering the progress bar with a mouse shows a small frame of the video at that spot (a silent second copy of the video that only seeks); while playing, → skips 10 s and ← back 5 s with a YouTube-style marker showing the seconds skipped (keys Space or K to play/pause, J, L, M, T, P, `[`, `]`)
- Upload (request) links: visitors see the files their own browser sent (size, time, status) and can remove them; re-sending a name replaces their own copy and clashes with others' files are renamed on the server. A private per-browser id (no cookies) sent in an `X-Guest` header, stored hashed on the link, is how a visitor is recognised. Files already approved by the owner can no longer be changed by the visitor.
- Animated GIF/WebP/APNG flagged "Animated"; transparent images shown on a checkerboard when you hover

**Edit**
- Plain editor for text, logs, CSV and XML; a CodeMirror editor for `.html`, `.css`, `.js`, `.json`, `.svg` and Markdown source with syntax colours, code folding and a **Tidy up** button (Prettier, loaded only on demand; a file with a syntax error is left unchanged); rich Formatted/Markdown editor for `.md`
- **Word documents (.docx):** light editing for text, headings, lists, tables, links and basic formatting. Pictures, headers/footers and complex layout are simplified, and the untouched original stays in History
- Save, undo, redo, revert; conflict protection if the file changed elsewhere
- Version history back to the original, with a side-by-side diff and one-click restore

**Share**
- One merged Share panel: link, QR code, expiry, and file-type limits together
- The same secure address for everything in a folder, so relative links keep working
- Share a whole folder, or pick files and share them as an informal folder
- Passes for uploads from other people. A mail icon with a badge and a pop-up toast show waiting files so you can **Approve** or **Deny** at once
- A clear, grouped list of accepted file types on the upload page
- Upload ZIP and RAR archives from the dashboard or an upload link that allows archives. They are stored and downloaded as-is, not extracted.
- The upload page shares the main site's bottom-right progress card, accepts drops anywhere on the page, and shows the visitor's own uploads in the drop box
- **Link stats:** visitors, visits, page views, downloads, video plays (and how much was watched) and uploads, with a bar chart for 24 hours, 7, 30 or 90 days, a "here now" count, and breakdowns by link, file, how people arrived (QR scan, direct, another site), country, device and browser. Stats belong to the file: a file's stats add up every link that reaches it (its own link, a folder link, a picked-items link) and follow it through renames and moves. Open them from the views chip on a file, the ⋯ menu, Quick Look, or each link's views button on Settings → Shared links (which also has an all-links overview). Visit details are kept 90 days, then only lifetime totals. Visitors are counted with an anonymous id cookie on the content address only; your own previews, link-preview bots and prefetches don't count. Countries use [IP Geolocation by DB-IP](https://db-ip.com) (CC BY 4.0), looked up on your server

**Look and feel**
- Automatic light/dark theme (follows your device, the default), or pick light or dark. Your choice is remembered
- A mobile layout with a slim header and a slide-up action menu
- Upload tray lists the newest items first, with long names trimmed so nothing scrolls sideways. Four files upload at once, and a drop of 20 or more files bundles the small ones (2 MB or less) into a few requests shown as one row with a running count; larger files keep their own progress bar

**Safe by design**
- Sign in with a **passkey** (the main way: fingerprint, face or device PIN). The 6-digit authenticator code (auto-submits) and backup codes stay as the fallback, with escalating pauses on wrong codes and a full switch-off until your next passkey sign-in after 10 misses
- Confirmed deletes, confirmed link removal and sign-out
- Each person's files, links and history are walled off from everyone else's on the server
- Admin and content hosts are separate origins; shared HTML is sandboxed

## Settings (environment variables)

| Variable | Default | Meaning |
| --- | --- | --- |
| `ADMIN_ORIGIN` | required | Address of the admin site, e.g. `https://files.example.com` |
| `CONTENT_ORIGIN` | required | Address for shared links. Must be a **different host name** from the admin one |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where files, trash, versions, and the database live. Back this up |
| `PORT` / `BIND_HOST` | `8080` / `0.0.0.0` | Where the server listens |
| `MAX_ADMIN_FILE_GB` | `20` | Largest file you can upload |
| `MAX_PASS_FILE_GB` | `2` | Largest file a pass holder can upload |
| `MAX_FOLDER_GB` / `MAX_ZIP_GB` | `20` | Folder size and ZIP download limits |
| `MIN_FREE_GB` | `1` | Uploads stop when free disk space falls below this |
| `SESSION_DAYS` | `7` | How long you stay signed in |
| `UNLOCK_CODES` | unset | Set to `1` for one start to re-open authenticator-code sign-in if it was switched off and you can't use a passkey. Remove it afterwards |
| `GEO_LOOKUP` | on | Set to `off` to stop the monthly download of the free DB-IP country file (link stats then show countries as Unknown) |

## Run it without Docker

Requires Node 22 or newer.

```sh
npm ci
npm run build
ADMIN_ORIGIN=http://admin.localhost:8080 CONTENT_ORIGIN=http://content.localhost:8080 npm start
```

On Windows PowerShell, set the two variables first (`$env:ADMIN_ORIGIN = "..."`), then run `npm start`. The setup key is printed in the terminal.

## Develop

```sh
npm install
npm run dev:server   # API on :8080 (needs ADMIN_ORIGIN and CONTENT_ORIGIN set)
npm run dev:web      # Vite dev server for the interface
npm run typecheck
npm test
npm run build        # web -> dist/web, server -> dist/server
```

For local work, use two `*.localhost` names, for example `ADMIN_ORIGIN=http://admin.localhost:8080` and `CONTENT_ORIGIN=http://content.localhost:8080`. Chrome resolves them with no setup.

## How it is built

- **Server**: Fastify 5 (TypeScript). A JSON file database, plain folders on disk for your files, chunked resumable uploads, range requests for media, streaming ZIPs.
- **Web**: React 19 + Vite. Editors use TipTap (rich text) and CodeMirror 6 (code); Prettier powers Tidy up.
- **Documents**: `mammoth` reads Word files and `docx` writes them back.
- **Pictures**: `heic-decode` and `jpeg-js` convert HEIC; a built-in reader flattens Paint.NET layers. Converted copies are cached (400 MB cap) and originals are never touched.
- **Login**: WebAuthn passkeys via `@simplewebauthn` as the main sign-in; TOTP (RFC 6238) and backup codes as the guarded fallback (see `server/src/codeGuard.ts`).
- **Tests**: Vitest, covering the API end to end plus the diff, Markdown-safety, theme, upload-tray and image code.

```
server/src   API, auth, uploads, search, documents, image conversion, sharing pages
server/test  API and image tests
web/src      The interface (files, editor, history, settings, share, preview)
web/test     Interface logic tests
docs         Interactive tour, sizzle page (generated from the tour), screenshots, setup guide
```

## Good to know

- Previews of HEIC and Paint.NET files are converted copies; downloads return the original file.
- Public share pages serve HEIC/PDN originals as-is (they are not converted there).
- HTML hover previews run in an isolated box: no network, no cookies, no external assets.
- Text editing is limited to files of 1 MB or less; the original upload plus the 50 most recent versions are kept per text file. Word files keep their original plus the 10 most recent versions.
- Approval alerts check for new uploads every few seconds. **Deny** deletes the file for good.
- Trashing an item permanently turns off its links and passes.
- [docs/setup-guide.html](docs/setup-guide.html) is the maintainer's own ZimaOS/Portainer deployment; use it for ideas, not as a requirement.
