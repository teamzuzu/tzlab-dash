<h1 align="center">
  <img src="public/favicon.svg" width="84" height="84" alt="">
  <br>
  TZLab Dash
</h1>

TZLab Dash is a self-hosted bookmark dashboard with searchable tiles, nested folders, custom thumbnails and optional AI icon matching. The web UI and JSON API share a SQLite database.

![TZLab Dash with a bookmark search bar, colorful website tiles, and previews of the Design and Work folders](docs/images/dashboard.png)

**Keep the dashboard on localhost.** Everyone who can access it can view and edit the same bookmarks. There are no user accounts. Responses include a content security policy and frame, referrer and MIME-sniffing protections, but those headers are not a substitute for keeping the service private.

## Quick start with Docker Compose

From the repository root, run the following with Docker and Compose installed.

```sh
docker compose up -d --build --wait
```

Open [TZLab Dash](http://127.0.0.1:3000). If port 3000 is busy, add `DASH_PORT=3001` to a local `.env` file before starting and open [port 3001](http://127.0.0.1:3001).

Compose builds the local Dockerfile and stores bookmarks and images in the `dashboard-data` named volume at `/data/dashboard.sqlite`. The container runs with a read-only root filesystem, no Linux capabilities and no privilege escalation; only `/data` and a temporary `/tmp` are writable. `/tmp` is a 384 MiB tmpfs, sized for a 128 MiB backup upload plus an export snapshot without letting it consume all RAM. This database is separate from any existing local Node.js database. A new database starts with sample bookmarks.

| Task | Command |
| --- | --- |
| Check health | `docker compose ps` |
| Follow logs | `docker compose logs -f dashboard` |
| Apply code or configuration changes | `docker compose up -d --build --wait` |
| Stop and keep bookmarks | `docker compose down` |

**Avoid `docker compose down -v` unless you intend to delete the database.**

## Kubernetes

Use a Linux amd64 node, a default storage class and a local Ingress controller that handles the default Ingress class. The controller should listen on loopback port 80. The app has no authentication, so keep the controller private. A hostname alone does not restrict access.

```sh
kubectl apply -f kubernetes.yaml
kubectl rollout status deployment/tzlab-dash
```

Open [tzlab-dash.localhost](http://tzlab-dash.localhost). The Ingress forwards all paths through the `tzlab-dash` ClusterIP Service on port 80 to the dashboard on port 3000. If you change the Ingress host, update `DASH_ORIGIN` in the Deployment to match the browser origin, including the scheme and any nonstandard port.

Without a controller, run `kubectl port-forward svc/tzlab-dash 3001:80` and open [localhost:3001](http://127.0.0.1:3001).

The pod does not receive a Kubernetes service-account token, runs as a non-root user with a read-only root filesystem and dropped capabilities, and has CPU and memory requests and limits. Its `/tmp` emptyDir is capped at 384 MiB, sized for a 128 MiB backup upload plus an export snapshot. Raise the memory limit if a large backup restore or image lookup needs more. Keep one replica. Updates stop the old pod before the new one opens SQLite on the 1 GiB volume. On SIGTERM or SIGINT the server stops accepting requests, cancels outbound AI and icon downloads, and gives active requests up to three seconds to finish before closing remaining connections. It closes SQLite and logs `shutdown.complete` with the elapsed time. The Deployment allows five seconds for termination.

To remove the app and keep bookmarks, run `kubectl delete ingress,service,deployment tzlab-dash`. Deleting the entire manifest also deletes the storage claim.

## Run directly with Node.js

Use Node.js 22.13 or later.

```sh
npm ci
npm test
npm start
```

Visit http://127.0.0.1:3000. The server defaults to `HOST=127.0.0.1`, `PORT=3000` and `DB_FILE=dashboard.sqlite`.

## Managing bookmarks

Use Add to create links or folders. Open a folder to add items inside it. The dots on a tile open editing and deletion. When you choose **Delete** on a folder, the dashboard counts every bookmark and subfolder inside it, including nested items.

- **Cancel** leaves the folder unchanged.
- **Move contents and remove folder** replaces the folder with its contents, in order, on the parent page or Home. Subfolders keep their contents. This option appears for non-empty folders.
- **Delete permanently** removes the folder and everything inside it. There is no undo.

If the dashboard changes while the warning is open, review the folder again before removing it.

To move a bookmark or folder, click the dots on its tile, choose a destination under **Save in**, then click **Save**. Select **Home** to move it out of a folder. Nested folders show their full path. The dashboard opens the destination after the move.

Drag a bookmark or folder over the centre of a folder. When **Move into folder** appears, drop it to append it to that folder. The current page stays open. Nested folders and their contents move together.

To reorder tiles on the current page, drop onto another bookmark or near either side of a folder. The blue line shows where it will land. Drop on **Add new** to move it to the end. Home and each folder have their own saved order. To reorder by keyboard or on a touchscreen, open the tile’s **•••** menu, select **Position** and click **Save**. This also works from search results, where dragging is disabled.

When adding or editing a link or folder, choose a **Tile background** swatch or use the multicolour picker for a custom colour. Check the preview and click **Save**. The same colour appears in light and dark themes and in folder previews. Choose **Auto** to restore the default background. Backups include each tile’s colour and position.

Choose **Browse icons** when adding or editing a link or folder. Browse the built-in SVGs by page, filter by collection (Dashboard, Simple Icons or Lucide), or search by name, filename or keyword. For example, try `media` for video icons or `sonar` for Sonarr. Select an icon to preview it in the editor, then click **Save**. Browsing and saving a manual choice work without AI, and automatic matching won't replace it. **Upload image** lets you use your own artwork instead.

### Change the title, theme and tile layout

Open the gear next to **Add** and select **Appearance**. Enter a dashboard title of up to 80 characters and choose **Light** or **Dark** to preview the change. **Save changes** updates the shared dashboard. Other open tabs pick up changes on reload. **Cancel** discards the preview.

**Open links in a new tab** is enabled by default. Clear it and save to open bookmarks in the current tab. Folders always open in the current tab.

The title appears in the dashboard header and browser tab. The defaults are *TZLab Dash* and the light theme. Appearance settings are stored in SQLite.

Set **Maximum tiles per row** from 2 to 12 (default 5). Choose 8 for eight tiles on a wide monitor. The grid automatically fits fewer on smaller screens, such as four at 800 pixels wide and two on a phone.

### Import Chrome bookmarks

1. In Chrome, open **Bookmark Manager** and use its ⋮ menu to **Export bookmarks**.
2. In **Settings → Import**, choose the exported HTML file (up to 32 MiB, 5,000 entries and 32 folder levels).
3. Choose Home or an existing destination. Enter a new folder name to wrap the import in a new folder there.
4. Use **Clear all** and tick just the folders or links you want, or keep everything selected. Review the counts and choose **Import selected**.

The browser reads the file locally. Only selected entries and their folder paths go to the dashboard. Titles are limited to 100 characters. Only HTTP and HTTPS addresses up to 4,096 characters are supported, and addresses with embedded credentials are ignored. The importer saves embedded Chrome PNG favicons as WebP thumbnails. It ignores remote, malformed and oversized icons. Imports never contact logo services or AI providers. New and existing imports display matching bundled SVGs ahead of Chrome favicons. The original thumbnail stays in SQLite as a fallback. A manually chosen icon, upload or saved online logo takes precedence. Links without any artwork use colourful initials.

By default, the first occurrence of a URL wins and URLs already anywhere on the dashboard are skipped. The comparison uses normalized URLs, including query strings and fragments. Clear **Skip duplicate URLs** to keep repeats. Folders with no remaining links are omitted. Imported folders are created separately even if an existing folder has the same name. Existing data stays in place. Only one bookmark import runs at a time; a concurrent import returns HTTP 429. If the dashboard changes while imported favicons are being decoded, the import returns HTTP 409 and saves nothing, so retry it.

### Export or restore the database

Open **Settings** using the gear next to **Add**. Under **Database**, choose **Download backup** to save a dated `.sqlite` file while the app is running. It includes links, nested folders, saved images, references to built-in icons, the dashboard title, theme and tile limit. Keep the file private. It contains the full bookmark URLs and images. API keys and environment settings stay on the server.

To restore a backup on this dashboard or another TZLab Dash instance, select **Choose backup**. Review the filename and link and folder counts. **Replace dashboard** replaces the entire shared dashboard, including any changes since the backup. Before replacing, the server saves a timestamped snapshot of the current database next to the database file (for example `dashboard.pre-restore-2027-01-01T00-00-00.000Z-1a2b3c4d.sqlite` in the `/data` volume, or beside `DB_FILE` when running with Node.js) and keeps the three most recent. Copy a snapshot out of the data directory and choose it as the backup file to undo a restore. Snapshots are best effort: if one cannot be written, the restore still proceeds and the server logs `restore.snapshot_failed`, so download the current database first if you need a guaranteed copy. You can cancel during review. Older backups without appearance settings leave the current title and theme in place. Backups without a tile limit retain the current limit. Backups without a link target retain the current tab preference.

The server checks the backup and restores items in one SQLite transaction. If the dashboard changes after review, select the file again. Only one database export, preview or restore runs at a time. Retry shortly if you receive HTTP 429.

Restore accepts TZLab Dash SQLite files up to 128 MiB. The dashboard supports up to 100,000 items and 64 folder levels. Bookmark text and images can total up to 96 MiB, with a maximum of 500,000 bytes per image and 120 MiB of occupied SQLite pages. The page limit accounts for unused space within pages so that exports fit the restore limit.

Restore rejects positions above 100,000 and IDs too close to the maximum safe integer to leave room for future items. It remaps accepted IDs near that limit to small sequential IDs while preserving folder relationships and tile order. Built-in icons referenced by the backup must be available on the destination server. If an Ingress or reverse proxy has a smaller upload limit, increase it or use the Kubernetes port-forward described above.

### Save a page from your browser

Open **Settings → Browser integration** at your usual dashboard address. The browser picker suggests a setup automatically. You can switch it to see instructions for another device.

- **Chrome / Edge** — drag **Save to TZLab** to the bookmarks or favourites bar.
- **Safari on Mac** — choose **View → Show Favourites Bar** and drag the bookmarklet there.
- **Firefox** — right-click the toolbar, choose **Bookmarks Toolbar → Always Show** and drag the bookmarklet there.
- **Safari on iPhone or iPad** — follow the in-app steps to build an Apple Shortcut manually. The template uses the current dashboard address, which must be reachable on your device. A Mac’s localhost address will not work on another device. Use an existing trusted connection and keep the unauthenticated dashboard private.

Click the bookmarklet on a website or choose the shortcut from Safari’s Share Sheet. Review the title and URL (including any private query parameters), choose a folder under **Save in** and click **Save**. Opening a draft does not run suggestions or save anything. Browser internal pages and sites that block scripts or new tabs can prevent bookmarklets from working. If the dashboard address changes, reinstall the bookmarklet or update the shortcut template.

## Matching

For folders, **Suggest folder icon** uses a bundled product logo when the folder name matches one exactly, such as GitHub. Otherwise it chooses a category instead of looking up a product logo. Common titles such as Media and Music use colour icons directly. Other titles can use AI to choose a category. To replace a previously suggested logo, edit the folder, click **Suggest folder icon**, then **Save**. Custom uploads are preserved.

Without AI keys, default auto mode allows manual online lookup using the registered domain and a derived Dashboard Icons filename. IP addresses, single-label hosts and local suffixes stay offline in this mode.

Bookmarks without artwork retain their initials when a lookup fails. New link suggestions and old automatic globe placeholders use the TZLab Dash logo as their fallback. Manually selected icons and uploaded images are preserved. To update a previously imported bookmark, edit it, run the lookup and save the preview. Importing the same URL with duplicate skipping enabled leaves its existing image untouched.

Choose **Find logo and suggest name** to see up to six choices. The first is selected automatically. Click another logo to preview it on your tile, then **Save**. The server checks the bookmark’s registered domain even when Gemini or OpenAI suggests a different domain or fails. It looks for homepage icons, Apple touch icons, logo images, social previews, [Dashboard Icons](https://github.com/homarr-labs/dashboard-icons) and favicons from Google and DuckDuckGo. Extra image search is off by default.

The server decodes PNG, JPEG, WebP, common ICO files (embedded PNG or uncompressed 24/32-bit bitmaps) and simple SVG shapes. It rejects oversized files, tiny raster images and unsupported SVG features such as external images. It compares small previews to remove near duplicates and scores candidates by source, colour, resolution and transparency. Social previews rank last and can depict something other than the logo.

Successful suggestions with downloaded artwork are cached in memory for 30 minutes, up to 48 entries per process. Failed lookups are cached for one minute instead, so repeating a broken lookup does not immediately repeat the expensive work. Repeating the same lookup can avoid an AI call. Running **Find logo and suggest name** with an online logo selected requests fresh results. If the client disconnects, pending AI and artwork requests are cancelled.

With an AI key, new links without artwork also run this lookup on save. Without a key, automatic matching on save stays local. To refresh an existing bookmark, open its edit menu and click **Find logo and suggest name**, then **Save**. The selected logo is saved as a WebP thumbnail in SQLite, so opening the dashboard doesn't repeat the lookup. Existing bookmarks are not sent for bulk processing.

For offline matching or if online lookup fails, the app matches bookmark names and hostnames against bundled files. Matching ignores case, spaces and punctuation. For example, `sonar` and `sonarr` select the Sonarr logo, while `sonarqube` selects SonarQube. Add lowercase SVGs like `my-service.svg` to `public/icons/` and restart the server or rebuild the container. The optional entries in `public/icons/catalog.json` define aliases, display titles and light artwork that needs a dark tile.

### Extra logo tools

Open **Settings → Logo lookup**. Choices are saved in this browser only, outside SQLite backups. Search and verification are opt-in and may use paid quota. They run on manual link lookups only. Saving a new link, importing bookmarks, suggesting folder icons and processing uploads skip both extras.

- **Extra image search** checks for additional logos when fewer than two distinct matches remain after excluding social previews. Choose [Brave Image Search](https://api-dashboard.search.brave.com/documentation/services/image-search) with `BRAVE_SEARCH_API_KEY` or [Google Images via SerpApi](https://serpapi.com/images-results) with `SERPAPI_API_KEY`. Configure the corresponding key in the server environment or local `.env`, restart the service and reload the dashboard. The default auto mode also supports manual image search without an AI key. Explicit `AI_PROVIDER=local` disables external lookup.
- Search requires a registered domain that resolves to public addresses. The provider receives the registered domain followed by `official logo`. To force a fresh search, open **Search again by brand** in the editor and enter a public brand name instead. Avoid private details. The server fetches only provider-hosted thumbnails and limits the gallery to six choices.
- **Check logos with AI** uses the configured Gemini or OpenAI model. After brand identification, an extra request sends the brand, registered domain and up to six online thumbnails. A confident selection moves to the front. If the check fails or finds no match, the original order remains. Review the preview before saving.
- **Remove background** works locally on raster images, including uploads. It clears a solid colour connected to the edges, keeping enclosed areas intact. Check the result against your chosen tile colour and use **Undo removal** before saving to restore the original. Saving stores the edited thumbnail.

### Optional AI suggestions

For AI suggestions, create a [Gemini API key](https://aistudio.google.com/apikey) and save it in a local `.env` file in the repository root. Git ignores this file.

```dotenv
AI_PROVIDER=gemini
GEMINI_API_KEY=your-key-here
GEMINI_MODEL=gemini-3.1-flash-lite
```

Only the key is required. Restart Node.js or run `docker compose up -d --build --wait` after changing settings.

| AI_PROVIDER | Behaviour |
| --- | --- |
| Unset | Prefer Gemini when its key is present, then OpenAI if only its key is present, otherwise use local matching with optional direct lookup. |
| `gemini` | Use `GEMINI_API_KEY` and optional `GEMINI_MODEL` (default `gemini-3.1-flash-lite`). |
| `openai` | Use `OPENAI_API_KEY` and optional `OPENAI_MODEL` (default `gpt-4.1-mini`). |
| `local` | Keep matching on the server even when keys are present. |

Paid provider calls — AI identification, AI verification and extra image search — share a rate limit, so the unauthenticated dashboard cannot spend quota without bound. Cached, offline and direct artwork lookups do not count. When the limit is reached, suggestions fall back to local matching or free artwork instead of calling the provider. Adjust the limit with these environment variables and restart the service:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SUGGEST_PAID_BURST` | `30` | Paid calls allowed in an initial burst. |
| `SUGGEST_PAID_PER_MINUTE` | `10` | Rate at which the burst allowance refills. |
| `SUGGEST_PAID_PER_DAY` | `300` | Paid calls allowed in any rolling 24 hours. |

Set a limit to `0` to allow no paid calls through it; a refill of `0` allows only the initial burst. Invalid values fall back to the defaults. The limit is kept in memory and resets when the server restarts; the active values are reported in the `suggestion.config` startup log.

For Kubernetes, put the AI and image search settings in a private file outside the repository and create the optional Secret in the dashboard namespace. Restart an existing Deployment to pick up changes.

```sh
kubectl create secret generic tzlab-dash-ai --from-env-file="$HOME/.tzlab-dash-ai" --dry-run=client -o yaml | kubectl apply -f -
kubectl rollout restart deployment/tzlab-dash
```

AI requests include the registered domain for recognised public suffixes, any known product match, the typed name and any submitted thumbnail. The website field excludes credentials, IP addresses, subdomains, ports, paths, query strings and fragments. Keep private details out of the typed name and uploads. Provider charges and quotas may apply. Uploading an image with a blank name requests a name and skips online artwork downloads.

With AI enabled or when requesting direct lookup, the server can contact the bookmark’s registered domain and its `www` host over HTTPS on port 443. It checks resolved addresses, pins the connection to a public address and restricts redirects and artwork links to those two hosts. The site sees the server’s IP address. A private subdomain under a public domain can still cause a lookup of the public parent. The server sends the public parent domain to Google and DuckDuckGo, the model’s suggested registered domain to Google and its product slug to jsDelivr. Model output never determines the destination of a direct website request. Use `AI_PROVIDER=local` to disable all external lookups.

The bundled SVG collection is supplemented by [Simple Icons](https://simpleicons.org/) and [Lucide](https://lucide.dev/). Brand marks belong to their respective owners.

### Troubleshooting AI suggestions

Open `/api/suggest` in your browser to check which provider the running server selected. This checks configuration only. It does not validate the key or make a paid request.

Follow the server logs with the command for your deployment.

```sh
kubectl logs -f deployment/tzlab-dash
# or
docker compose logs -f dashboard
```

On startup, `suggestion.config` reports the requested and active providers, model and whether each key is present. To test a request, open **Add**, enter `sonarr.tv` as the website and click **Find logo and suggest name**. This may use your provider quota.

| Log entry | What it means |
| --- | --- |
| `suggestion.result` with `status=offline` | No AI call. Check `reason` for a known folder label, missing key, invalid provider or local-only mode. |
| `suggestion.result` with `status=direct` | Domain-based logo lookup without AI. |
| `ai.request` | An outbound request is starting. Find the result with the same `requestId`. |
| `artwork.verification` | Reports whether the model chose a logo, was uncertain or failed. |
| `artwork.lookup` | Sources report dimensions and colour or a failure reason. Homepage and gallery entries show candidate and distinct result counts. |
| `suggestion.result` with `status=ai` | A valid or cached response is available. Check `brandMatch`, `nameMatch`, `category` and `selectedBy` to see how the app chose the icon. |
| `suggestion.result` with `status=unavailable` | The AI call failed or was skipped. Public website artwork may still be available. Check `reason` (`local_rate_limit` means the dashboard's own paid-call limit), `durationMs` and the provider's `httpStatus` if available. |
| `suggestion.rejected` | The dashboard rejected the request before matching. Check the HTTP status. |

`render=downloaded` means the preview uses an online image. The `library` field identifies its source. Some official logos are monochrome. If neither source provides a usable image, a successful AI response can still give `render=monochrome` when the app selects a Simple Icons or Lucide mask. `render=original` preserves the bundled SVG's own colours, which may also be monochrome. `preset` uses a built-in tile style and `upload` keeps the uploaded image.

Logs include matched icon identifiers and categories. They omit API keys, bookmark URLs, typed names, image data and raw provider responses.

## Interactive API docs

Open **Settings → API docs** to launch the [API explorer](http://127.0.0.1:3000/api/docs) in a new tab. Filter by method, path or keyword. Expand an operation to see its parameters, edit a request and inspect the response. Try **GET /api/settings** first.

Requests run against the current dashboard. The explorer asks for confirmation before changing shared data or requesting a suggestion that may use AI quota. For a restore, preview the file first and supply the returned token with the same file. Reload the dashboard to see changes made through the explorer.

The explorer is served entirely by the app. Download [OpenAPI JSON](http://127.0.0.1:3000/openapi.json) for use with other API clients. On a different host, use the same paths (`/api/docs` and `/openapi.json`) on your dashboard's origin.

## Database API

- `GET /api/database/export` downloads a consistent SQLite snapshot as an attachment.
- `POST /api/database/preview` accepts the raw backup bytes as `application/octet-stream` and returns `links`, `folders`, the `appearance` settings (null for older backups), the `current` dashboard counts and a confirmation `token`. It leaves the dashboard unchanged.
- `POST /api/database/import` accepts the same file and content type with the preview token in the `X-Backup-Token` header. It returns the restored counts and active `appearance` settings. Before replacing the dashboard, the server saves a timestamped pre-restore snapshot beside the database file, keeping the three most recent. A missing or stale token, a changed file or a server restart requires a new preview (HTTP 409). Database operations run one at a time; a concurrent export, preview or restore returns HTTP 429.

## JSON API

- GET /api/settings returns the shared dashboard title, theme, `tilesPerRow` limit and `linkTarget`.
- PUT /api/settings saves appearance settings, for example `{"title":"Home Lab","theme":"dark","tilesPerRow":8,"linkTarget":"new"}`. Set `linkTarget` to `new` (default) or `same`, or omit it to keep the current setting. Omit `tilesPerRow` to keep the current limit or supply an integer from 2 to 12. The title must contain 1 to 80 characters. The theme must be `light` or `dark`.

- GET /api/icons lists the built-in SVGs with `slug`, `name`, `collection` and optional `keywords`. Fetch an SVG at `/icons/{slug}.svg`. To keep a manual selection, include both `image` and `imageSource` when creating or editing an item, for example `{"name":"Media","image":"/icons/local-video.svg","imageSource":"library"}`.
- GET /api/items lists the dashboard. Filter by `parent` to get each page in its saved order. An optional `matchedImage` path provides a display override for imported favicons and older placeholders. Keep the stored `image` and `imageSource` together when editing other fields.
- POST /api/bookmarks/import appends a selection in one transaction. Example body `{"parent":null,"skipDuplicates":true,"entries":[{"name":"Reading","children":[{"name":"Example","url":"https://example.org"}]}]}`. Links can include a `favicon` PNG data URL of up to 131,072 characters and 262,144 pixels. Accepted icons use `imageSource: "chrome-favicon"`. The destination defaults to Home and duplicate skipping defaults to true. The API allows 5,001 entries and 33 folder levels including the optional enclosing folder. The result contains counts of added `links` and `folders` and skipped `duplicates`. Only one import runs at a time (HTTP 429 while another is running), and a dashboard change while favicons are decoded returns HTTP 409 with nothing saved.
- Bookmark URLs must not contain embedded credentials; remove them before saving. Suggestion requests may inspect a credentialled address without storing it, and older backups containing one can still be restored. Editing other fields of a restored legacy bookmark or folder keeps its unchanged credentialled URL or formatting characters; newly introduced ones are rejected.
- POST /api/items creates an item. Example body `{"name":"Python","url":"https://python.org","parent":null,"image":"/icons/python.svg"}`. Null or omitted URL creates a folder. Parent is a folder ID or null. Images can also be PNG, JPEG or WebP data URLs of at most 500,000 bytes. Request bodies must be under 524,288 bytes (512 KiB), so a stored image sent back unchanged when editing always fits. Stored bookmark text and images total at most 96 MiB across the dashboard, within 120 MiB of SQLite pages.
- For links and folders, POST and PUT accept an optional `backgroundColor` in six-digit hex format, for example `"#143c51"`. Send `null` for automatic colour. Omitting the field on PUT preserves the existing selection.
- PATCH /api/items/:id reorders a tile or moves it into a folder on the same page. To append it to a sibling folder, send `{"parent":null,"destination":42}` for a move from Home. A stale source or destination page returns HTTP 409. To reorder, omit `destination`. Send the current `parent` and a one-based `position`, for example `{"parent":null,"position":1}` to put a Home tile first. A different parent returns HTTP 409.
- PUT /api/items/:id updates an item without changing its type. To move a bookmark or folder, set `parent` to a folder ID or `null` for Home. Omit `parent` to keep the current location. A folder cannot move into itself or a descendant. Set `position` to choose a slot. Otherwise, moving to a different page appends the tile and edits on the same page retain its position. Include the name, URL, image and any imageSource to retain them. Edits that do not grow stored data or page usage remain allowed on a dashboard already over those budgets.
- GET /api/folders/:id/removal returns the folder name, `parentName` (null for Home), recursive `links` and `folders` counts and a confirmation `token`.
- POST /api/folders/:id/removal accepts `{"action":"keep","token":"…"}` to move the contents up one level or `{"action":"delete","token":"…"}` to delete the entire subtree. Both return `{"deleted":42}` for folder 42. A missing or stale token returns HTTP 409. Fetch a new review after a dashboard change or server restart.
- DELETE /api/items/:id removes the item and any descendants.
- GET /api/suggest reports the active provider (`gemini`, `openai` or `local`) and lists `searchProviders` and `directLookup` availability without exposing credentials.
- POST /api/suggest accepts `kind` (`link` by default, or `folder` without a URL), optional name, URL (field `url`) and raster data URL (field `image`). Set `online: true` to allow direct lookup when available and enable optional parameters. Use `searchProvider` (`brave` or `serpapi`) for extra search, `searchTerm` for a public brand name up to 80 characters and `verify: true` for visual checks. Responses may include `searchStatus` and `verification` (`matched`, `uncertain` or `failed`). Returns name, icon slug, status (`ai`, `direct`, `offline` or `unavailable`) and the provider if an AI request was attempted. For an online match, store the returned `image` data URL and `imageSource` (`dashboard-icons`, `google-favicon`, `duckduckgo`, `website`, `website-preview`, `brave` or `serpapi`) together on the item. The optional `alternatives` array contains up to five more pairs, with the first repeated in `alternative` for compatibility. Send `refresh: true` to bypass the cache. A response may include `cached: true` or a `lookupReason` when no image was usable. Failed suggestions are cached for one minute. Paid AI and image-search calls are rate-limited: a limited AI call returns `status: "unavailable"` with `rateLimited: true` and `retryAfterSeconds` when a retry time is known, and a limited search reports `searchStatus: "rate_limited"`. Otherwise use `/icons/{slug}.svg` or keep the uploaded image.

Send bodies as application/json. Run `npm test` for offline matching and mocked Gemini and OpenAI tests.

## Docker and GHCR

Build and run locally with a named volume for SQLite.

```sh
docker build -t tzlab-dash .
docker run -d --name tzlab-dash -p 127.0.0.1:3000:3000 \
  -v tzlab-dash-data:/data tzlab-dash
```

Open http://127.0.0.1:3000. If port 3000 is busy, use `-p 127.0.0.1:3001:3000` and visit port 3001. Add `--env-file .env` before the image name for optional AI settings. The volume starts with its own database. The build excludes the host database and .env.

Dependabot checks npm dependencies, GitHub Actions workflows and Docker base images weekly. The CI workflow runs on pull requests to main and manual dispatches to run tests, validate Docker Compose configuration and lint workflows. The GHCR workflow runs on pushes to main and manual dispatches. It runs tests, builds for Linux amd64 and publishes `ghcr.io/teamzuzu/tzlab-dash:sha-<full-commit-sha>` using the built-in GitHub token. Only main updates `ghcr.io/teamzuzu/tzlab-dash:latest`. Use that image name in place of the final argument to docker run after publication.
