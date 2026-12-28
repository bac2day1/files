<h1 align="center">Files</h1>

<p align="center"><b>A self-hosted drive for your files and photos.</b><br>
Search inside documents, enhance photos and share expiring links from your browser.<br>
One Docker container. Plain folders on your own hardware.</p>

<p align="center">
<a href="https://bac2day1.github.io/files/"><b>Take the interactive tour</b></a> &nbsp;·&nbsp;
<a href="https://bac2day1.github.io/files/sizzle.html">Watch the highlights</a> &nbsp;·&nbsp;
<a href="#run-it-yourself">Run it yourself</a> &nbsp;·&nbsp;
<a href="#image-enhancement">Photo tools</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/home.png">
  <img src="docs/screenshots/light-theme.png" alt="Files showing favorite documents, folders and sharing controls">
</picture>

## From a batch of photos to a finished print

![Image Enhancement comparing a lake photo before and after local 2× upscaling with scenery and shadow corrections](docs/screenshots/enhance.jpg)

*Sample files only. The lake scene is AI-generated. The comparison shows a real built-in edit, from 900 × 600 to 1800 × 1200.*

- **Automatic version history.** Each enhancement saves immediately. Drag the divider to compare, download a copy or roll back in History.
- **Work in batches.** Apply a saved profile to every picture, then tune each one. Upscale 2× or 4× locally, remove backgrounds or connect an optional cloud editor.
- **Find photos again.** Search embedded tags and confirmed names. Review face suggestions locally, check the camera and date, or explore a pinned GPS map.

## Why you will like it

- **It feels like a real product.** Hover any file for a live peek, press Space for Quick Look, drag files into folders, star favorites to the top.
- **It finds things.** One search box looks through file names *and* what is inside your files, including Word documents and PDFs.
- **It stays current.** Lists, search, Trash, links and Activity update live when anything changes, with no reload (a small server-sent-events stream; folder watching covers files dropped in on disk).
- **It edits things.** Text, code, Markdown and Word documents open in a friendly editor with undo, history and one-click restore.
- **Sharing is safe and simple.** One link, QR code, expiry and file-type limit in one panel. Other people can upload to you with a pass, and you approve each file. Every link shows who visited, with charts.
- **You stay in control.** Files sit in plain folders on your own disk. No outside account needed. Photo processing works locally unless you configure and select a cloud service. Opening GPS details loads street maps from OpenStreetMap. Turn off the monthly country lookup for link stats with `GEO_LOOKUP=off`.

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

Prefer to install it yourself? [Download the source ZIP](https://github.com/bac2day1/files/archive/refs/heads/main.zip) or use Git below.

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
- Trash with auto-pruning, restore, and an empty button; choose how long it keeps things (7, 30, 90 days or forever) right on the Trash page. A deleted file's earlier copies stay with it in Trash (open them and put an older one back), come back with it on restore, and are removed with it when it is deleted forever. A new file with the same name starts with a clean history. **Clean up old copies** on the Trash page scans the versions folder, shows how many leftover copies (and how much space) belong to files that are gone or are identical to the file you have now, and removes them after you confirm. Re-uploading a file with Replace when the bytes are unchanged saves nothing new
- Settings has four tabs: **Activity** (a searchable, filterable history with infinite scroll), **Shared links**, **Security**, and **People** (owner only)
- **Logins:** the owner invites people from **Settings → Logins**. Each one-time link or QR code lasts 7 days. Each person registers their own passkey and gets a separate private drive. The owner can re-invite someone, remove passkeys, disable a login or delete it after confirming the name. Members sign in by passkey only.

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
- Upload tray keeps files that are uploading right now at the top in a steady order, so a finished file never jumps above them; failures come next, then one "N waiting" line, then finished files with the newest first (older ones fold into "Show N more finished"). A bar in the header shows the whole list, and long names are trimmed so nothing scrolls sideways. Four files upload at once. Files up to 12 MB go up in one request each, a drop of 20 or more files bundles the small ones (2 MB or less) into a few requests shown as one row with a running count, and larger files are sent in resumable pieces with their own progress bar

**Safe by design**
- Sign in with a **passkey** (the main way: fingerprint, face or device PIN). The 6-digit authenticator code (auto-submits) and backup codes stay as the fallback, with escalating pauses on wrong codes and a full switch-off until your next passkey sign-in after 10 misses
- Confirmed deletes, confirmed link removal and sign-out
- Each person's files, links and history are walled off from everyone else's on the server
- Admin and content hosts are separate origins; shared HTML is sandboxed

## Image Enhancement

- **Download** in Files, Search, Quick Look or a shared folder: high-quality **JPG** by default, then **PNG**, **WebP**, **Current file**, **GIF** and lossless **TIFF**. JPG fills transparency with white. Choose Current file for untouched bytes, layers or animation. ZIP downloads keep the stored files.
- **Photo viewer:** open any picture (Space or the eye) for one workspace: a file column on the left, the photo in the middle and an accordion on the right with **Image details**, **People in this photo**, **Versions** and **Enhance**. With several files selected the column lists just those; otherwise every file in the folder. The header buttons are icons (side panel, stats, download, open in new tab, close). Your last open section and whether the side panel is shown are remembered; on a phone the panel sits below the photo.
- **Versions:** v1 is the original and the newest number is the current file. Click any thumbnail under the photo or any row in the panel to see that version, press `[` and `]` to step through them, and use the compare button to drag a divider between a version and the current one. Icon buttons in the panel go back to, download, open the full history or delete the selected version. Going back to a version makes it current and deletes everything newer, with a confirmation first. A finished enhancement opens straight into its before/after.
- **Merge photos you improved elsewhere:** upload photos (one or many at once) whose names match photos already in the folder, even with a different file type (`IMG_1.png` matches `IMG_1.heic`). One prompt lists every pair with two tick boxes. **Merge as the newest version** keeps the old photo in Version history and the album keeps its name with the new file type; turn it off to save a separate file instead. **Copy the original's details** copies date taken, location, camera settings, tags and descriptions from the photo already here (JPEG, PNG, WebP, AVIF, HEIC and GIF; the upload tray says if a file could not take them). Matching is by name only, loose photos only, and an unclear match (two existing photos with that name) is uploaded normally.
- **Set up:** select pictures → **Enhance**. The viewer opens with just those pictures in the left column (status dots show progress) and **Enhance** expanded. Select any thumbnail, choose a service, model and enhancements, then **Apply to all** to copy those settings to unsaved pictures. Always-on steps appear as checked, locked choices at the top of **Enhancements**. Fine-tune each picture separately. Written instructions stay with that picture only and are never copied or added to History. While a photo is enhancing the viewer won't close; the server still finishes the active photo if you leave.
- **Profiles:** use **+** beside Enhancements to save the checked options, upscale size and background removal mode for your login. Select a profile to reuse it, or use the trash button to delete it. Service, model, description preference and written instructions stay separate.
- **Tags:** expand **Image details** in the photo viewer. Add comma-separated tags or remove one with ×. Each change saves a version and makes tags searchable. Tags are embedded in the file and visible to recipients.
- **Rename by date:** select photos or videos in a folder or search results, choose **Rename by date**, then confirm the preview. `IMG_1234.jpg` becomes `2026.03.20 - IMG_1234.jpg`. Files without an embedded Date Taken, already dated names and name conflicts are skipped. In a folder, press **F2** with several items selected to open the preview.
- **Quick rename:** the sparkle pencil beside the name immediately uses `YYYY.MM.DD - City - Up to six words` from the capture date, city and available caption or title. Falls back to the file date and nearest town from GPS, skips missing parts and numbers duplicates. No AI call. Offline city data: [GeoNames](https://www.geonames.org/) via [cities.json](https://www.npmjs.com/package/cities.json), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- **Zoom:** scroll over the detail you want to magnify or use − / + in the photo viewer or History. Drag to pan; click the percentage to fit. Before and after stay aligned.
- **Photo map:** open **Image details** on a geotagged photo to see its pin. Drag, pinch or scroll the map; **Recenter** returns to the pin without changing zoom. The pin is drawn locally. [OpenStreetMap](https://www.openstreetmap.org/copyright) serves street tiles and can infer the viewed area, but receives no photo, filename or exact GPS pin.
- **Image details:** expand to check capture time, location, camera and descriptions when present. Edits and supported conversions copy EXIF, IPTC and XMP where possible, excluding obsolete rotation, dimensions and previews. Converting to GIF carries over tags only. **Anyone who receives the file may see its GPS coordinates.**
- **AI descriptions:** cloud edits default to sending a smaller, metadata-free preview to the latest enabled GPT Luna vision model via the Copilot SDK. This is an extra shared-credit request; turn off **Add a photo description** to skip it. No captions are requested by local edits or library scans. Check the embedded description in **Image details**.
- **Default restoration:** image editors receive the whole photo and restoration prompt, even with no boxes checked. OpenAI defaults to GPT Image 2.6 Sunburst when available. Copilot offers its own account-authorized image editor.
- **Faces:** OpenAI and Copilot are instructed to enhance lighting, color and visible detail without redrawing faces, changing expressions or guessing hidden features. The app doesn't paste original faces over the result. AI can still make mistakes, so every AI result is checked (see **Face check and repair**) and you can compare it with the original in **Versions** and roll back if needed.
- **Face check and repair.** After an AI enhancement (OpenAI or Copilot) the server compares the faces in the original with those in the result using the same face recognition worker as People, on ~1280px previews. Faces are matched by their position and size relative to the image, so slight crops or upscaling are tolerated. A face is flagged as `changed` when its descriptor distance is 0.40 or more (0.55 at the frame edge), or when it is 0.30 or more and the face proportions (eye spacing, mouth width/openness, face length) have shifted by 0.08 or more of the jaw width. A face with no counterpart is flagged as `missing`. The result includes `faces: { checked, drifted[] }` with centre/radius positions normalised to the result image; the viewer shows a soft glow over each flagged face (toggle with the people icon under the photo) and a warning in **Enhance**. Faces narrower than ~36px are not checked, subtle distortions may go unnoticed, and a detection failure never fails the enhancement. In **Enhance**, the face check compares against the file's oldest saved version (v1), not the previous one. **Fix faces from the original** sends `repairFrom`, a version id of the same file (the untouched v1): the enhancement is redone starting from that version, using your current Enhance settings plus a "faces are locked" instruction, so faces are improved but not replaced; the result is checked against v1 again. It's saved as a new version noted "Face repair", so nothing is lost. It needs OpenAI or Copilot.
- **Reference shots and blurry faces.** For AI Image editor enhancements (OpenAI or Copilot, not transparent cutouts) the server also looks at the people tagged in the photo. For each one it cuts their face from other photos' first versions (untouched, one per photo, up to 16 candidates), scores each by sharpness (edge energy against a re-blurred copy) and size, drops blurry or tiny shots, and sends the best 3 per person (8 in total) as extra images, with neutral text such as "Person A: images 2 to 3, at the upper left". Names are never sent. Faces in the photo that are too blurry to improve (under ~40px or low sharpness) are told to stay exactly as they are, and afterwards the untouched patch is cleaned up (median plus light sharpen), matched to the new colour and blended back with a soft edge. **Enhance → Faces** shows the plan (`GET /api/photos/face-plan?path=`), with Sharp/Soft/Blurry labels and per-shot **Use** / **Skip** / **Undo** (`POST /api/photos/face-ref` with `pref` of `pin`, `ban` or `auto`; kept in the People database). Turn the whole thing off with **Use other photos of the people** (`faceRefs: false`). The prompt also locks each head to its size and position in image 1 (the close-ups are at a different scale), and after the edit any head that came back more than 10% bigger or smaller (within 0.7–1.4×) is rescaled back onto its original spot with a feathered edge; larger mismatches are marked on the picture as `resized`. The result carries `faceHelp: { people, shots, blurry, resized }`.
- **Upscale:** **2×** (default) doubles the original width and height; **4×** quadruples both. Check the pixel dimensions before processing. Outputs are limited to 64 megapixels. If an editor returns too few pixels, local AI ([ESRGAN Slim](https://www.npmjs.com/package/@upscalerjs/esrgan-slim)) enhances detail before final sizing, without extra cloud calls. This takes time and cannot guarantee recovery of missing detail.
- **Options:** reduce blur, repair scratches, brighten faces or protect text. **Remove background** cuts out the subject after editing, or choose **Remove only** to skip restoration and upscaling.
- **Basic services:** **Built in** corrects color, tone and sharpness or cuts out the subject locally for free, without written instructions. Copilot and Claude can guide basic adjustments using a smaller JPEG. OpenAI can also remove backgrounds directly.
- **Enhance and save:** choose **Enhance image** or **Enhance all**. Each finished photo automatically becomes the current version, including on existing shares. The server finishes the active photo even if you close the tab. Keep the tab open to start the rest of a batch.
- **Compare and restore:** the finished photo opens with a before/after divider (drag it or use the arrow keys). Download the saved result, or restore any earlier version from **Versions** or **History**. Edits are stills; unsupported output formats and transparent JPGs switch to PNG. If a file conflict prevents saving, download the unsaved enhancement from the editor within an hour.
- **Optional cloud services:** set only the keys you want in the server environment (or `.env` for Compose), then recreate the container. All signed-in users share the configured credits. Public visitors cannot run edits. The browser remembers your service and model. Each cloud edit can incur a charge.

## Known people

- Open **Settings → Known people → Review**, or expand **People in this photo** in the photo viewer. Use **Identify** to create a person or choose an existing name.
- **Missed someone?** Choose **Add person** under **People in this photo**. Tap their face, drag or resize the circle, then pick a name or create one and save. **Tag more** saves and restarts the form for the next face. The name list starts with a **Recent** group of the last 5 people you tagged. The faces in the list are ordered known people, likely matches, unknown, then ignored. The circle stays private and survives rescans. Only a clear, single face can help with future local suggestions.
- Start with just the people cards. Select someone to see their photos and the people who appear with them. Each additional selection narrows both lists to photos with everyone selected. **Clear selection** returns to the cards.
- **Review** shows faces awaiting confirmation. **Ignored** shows up to 25 recently ignored faces, newest first. Open a photo’s **People in this photo** to restore older faces or correct a match.
- **Circle selected faces** gives each selected person a color and circles their confirmed faces in the gallery. Switch it off without losing your filters. Your browser remembers the switch. The circles never change your photos or downloads.
- **Edit** changes a name and cover face. **Merge** moves a duplicate’s faces to the person you keep. **Remove** sends the faces to Review or Ignored without deleting photos or affecting logins.
- **Scan for people** checks just that photo. **Rescan library** checks your entire library. Both keep confirmed names and ignored faces. The scanner takes a closer look at uncertain faces locally, without using cloud credits. Rescan older photos to pick up missed faces.
- Existing and newly added photos are scanned locally in the background. The detector can miss faces or suggest the wrong name. Face crops, numerical matching data and names stay in each login's private `people.sqlite`, outside shared folders. Protect this file in backups. The app never writes these labels into pictures or sends the matching data to cloud services.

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
| `CUTROOM_UPLOAD_SHA256` | unset (off) | SHA-256 hex digest of the Cutroom staging token **string**. Requires HTTPS for both origins. |
| `SESSION_DAYS` | `7` | How long you stay signed in |
| `UNLOCK_CODES` | unset | Set to `1` for one start to re-open authenticator-code sign-in if it was switched off and you can't use a passkey. Remove it afterwards |
| `GEO_LOOKUP` | on | Set to `off` to stop the monthly download of the free DB-IP country file (link stats then show countries as Unknown) |
| `PHOTO_COPILOT_TOKEN` | unset | GitHub token authorized for Copilot requests. Image Enhancement needs editing access for full restoration and a GPT Luna vision model for AI descriptions. |
| `OPENAI_API_KEY` | unset | OpenAI API project with GPT Image editing access |
| `ANTHROPIC_API_KEY` | unset | Anthropic API account with access to Claude vision models |

### Temporary video staging for Cutroom

**Provisioning (when ready to release):**

1. In Cutroom, generate 32 random bytes, encode as unpadded base64url (43 characters), and protect that token under the Windows user account. Give Files **only** the 64-character SHA-256 hex digest of the UTF-8 token string, without a newline or `Bearer ` prefix. Do not hash the decoded bytes.
2. In the Files stack, set `CUTROOM_UPLOAD_SHA256` to that digest and recreate the `files` container. The mapping is in [docker-compose.yml](./docker-compose.yml). Never put the token in Files, Git, a URL or a log. To revoke, clear the variable and recreate; to rotate, substitute a fresh digest and recreate.
3. The HTTPS proxy must preserve `Host`, `Authorization`, `Content-Length` and ranges, allow a **single 300,000,000-byte** request, and pass anonymous content requests without a challenge or redirect. Disable caching, URL/access logging and request/response body capture for both staging paths; redact authorization headers upstream too. Files cannot control proxy logs.

**Contract:** server-to-server only. Send no cookies or `Origin`. The bearer cannot access other Files APIs.

- `POST {ADMIN_ORIGIN}/api/cutroom/media` with `Authorization: Bearer <token>`, `Content-Type: video/mp4`, explicit `Content-Length` and raw MP4 bytes. No multipart, compression or chunked uploads. `201` JSON: `{ "id": "<opaque-id>", "url": "https://<content-host>/cutroom/media/<independent-random-token>.mp4", "expiresAt": "<ISO-8601 UTC>" }`.
- Give the returned URL only to the intended importer as `video_url`. It grants anonymous `GET` / `HEAD` and single byte ranges (`206`, unsatisfiable `416`) for that file until 30 minutes after validation. It is not a share page. Wait for the importer to finish fetching before deleting.
- `DELETE {ADMIN_ORIGIN}/api/cutroom/media/{id}` with the same bearer, no body: `204` even if already removed. Expired or deleted URLs give `404`.
- Per instance: two uploads at once, four staged/in-flight items, 600,000,000 bytes total including reservations, five minutes to upload. `411` missing length, `413` too large, `415` wrong type or invalid MP4 structure, `429` full, `507` low disk. Container checks do not validate codecs or guarantee importer acceptance.
- Staging lives only under the server's temporary directory, outside user files, shares and search. Expiry blocks new reads immediately; disk cleanup runs every 30 seconds. **Any restart invalidates all URLs** and clears unfinished uploads. Use one instance with its own data directory.

**Local interoperability (no production credentials or footage):**

1. Use a new disposable Cutroom test token. After `npm run build:server`, run `node scripts/cutroom-local.mjs <throwaway-digest-hex>` (replace the placeholder, **not** with the bearer). Requires OpenSSL on PATH or Git for Windows.
2. Use `https://localhost:47866` for the test admin origin and `https://127.0.0.1:47866` for content. Trust the printed **public test certificate** only in the local test client (e.g. `curl --cacert`); do not disable TLS verification or change machine trust. Upload only synthetic MP4s. Fetch the returned URL locally, not through Meta.
3. Press Ctrl+C to stop and remove the temporary data and certificate. The helper binds only to IPv4 loopback, uses a fresh data directory and does not load deployment settings. `npm test -- server/test/cutroom.test.ts` runs the isolated host tests without starting the helper.

## Run it without Docker

Requires Node 22.13 or newer and Perl on Linux/macOS for metadata (included in the Docker image). For TypeScript development use Node 22.18 or newer.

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
- **Pictures**: `sharp`, `decode-ico`, `heic-decode` and the built-in Paint.NET reader convert full-size sources. Previews and downloads share a 400 MB cache keyed by source revision and format. Local cutouts use [U²-Netp](https://github.com/xuebinqin/U-2-Net) (Apache-2.0) via ONNX Runtime. The Copilot SDK uses the `@microsoft/copilot-sdk` package, with tools disabled.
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

- HEIC and Paint.NET previews are smaller converted copies. Direct file links still serve the stored file. Conversions and photo edits accept sources up to 80 MB; decoded size limits also apply. Thumbnails and local face scans can read larger PNGs up to 64 megapixels and 256 million bytes.
- HTML hover previews run in an isolated box: no network, no cookies, no external assets.
- Text editing is limited to files of 1 MB or less; the original upload plus the 50 most recent versions are kept per text file. Word files keep their original plus the 10 most recent versions.
- Approval alerts check for new uploads every few seconds. **Deny** deletes the file for good.
- Trashing an item permanently turns off its links and passes.
- [docs/setup-guide.html](docs/setup-guide.html) is the maintainer's own ZimaOS/Portainer deployment; use it for ideas, not as a requirement.

## Community and license

- [Contribute](CONTRIBUTING.md) · [Report a bug or request a feature](https://github.com/bac2day1/files/issues/new/choose) · [Report a security issue privately](SECURITY.md)
- Copyright © 2026 bac2day1. Files is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). If you modify Files and let people use that version over a network, offer those users its corresponding source code. Third-party components retain their own licenses.
