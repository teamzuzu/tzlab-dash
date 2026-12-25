<h1 align="center">
  <img src="docs/images/logo.svg" width="84" height="84" alt="">
  <br>
  TZLab Dash
</h1>

TZLab Dash is a self-hosted bookmark dashboard with searchable tiles, nested folders, custom thumbnails and optional AI icon matching. The web UI and JSON API share a SQLite database.

![TZLab Dash with a bookmark search bar, colorful website tiles, and previews of the Design and Work folders](docs/images/dashboard.png)

**Keep the dashboard on localhost.** Everyone who can access it can view and edit the same bookmarks. There are no user accounts.

## Quick start with Docker Compose

From the repository root, run the following with Docker and Compose installed.

```sh
docker compose up -d --build --wait
```

Open [TZLab Dash](http://127.0.0.1:3000). If port 3000 is busy, add `DASH_PORT=3001` to a local `.env` file before starting and open [port 3001](http://127.0.0.1:3001).

Compose builds the local Dockerfile and stores bookmarks and images in the `dashboard-data` named volume at `/data/dashboard.sqlite`. This database is separate from any existing local Node.js database. A new database starts with sample bookmarks.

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

Keep one replica. Updates stop the old pod before the new one opens SQLite on the 1 GiB volume. To remove the app and keep bookmarks, run `kubectl delete ingress,service,deployment tzlab-dash`. Deleting the entire manifest also deletes the storage claim.

## Run directly with Node.js

Use Node.js 22.13 or later.

```sh
npm ci
npm test
npm start
```

Visit http://127.0.0.1:3000. The server defaults to `HOST=127.0.0.1`, `PORT=3000` and `DB_FILE=dashboard.sqlite`.

## Managing bookmarks

Use Add to create links or folders. Open a folder to add items inside it. The dots on a tile open editing and deletion. Deleting a folder removes its descendants.

## Matching

TZLab Dash first checks bookmark names and hostnames against SVG filenames in `public/icons/`. Matching ignores case, spaces and punctuation. For example, `sonar` and `sonarr` select the Sonarr logo, while `sonarqube` selects SonarQube. A filename match skips the AI request unless you submit an uploaded image for identification.

To add a logo, use a lowercase filename like `my-service.svg` and restart the server. Rebuild the image for container deployments. The optional entries in `public/icons/catalog.json` define aliases, display titles and light artwork that needs a dark tile. Custom uploads take priority.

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
| Unset | Prefer Gemini when its key is present, then OpenAI if only its key is present, otherwise use local matching. |
| `gemini` | Use `GEMINI_API_KEY` and optional `GEMINI_MODEL` (default `gemini-3.1-flash-lite`). |
| `openai` | Use `OPENAI_API_KEY` and optional `OPENAI_MODEL` (default `gpt-4.1-mini`). |
| `local` | Keep matching on the server even when keys are present. |

For Kubernetes, put only these AI settings in a private file outside the repository and create the optional Secret in the dashboard namespace. Restart an existing Deployment to pick up changes.

```sh
kubectl create secret generic tzlab-dash-ai --from-env-file="$HOME/.tzlab-dash-ai" --dry-run=client -o yaml | kubectl apply -f -
kubectl rollout restart deployment/tzlab-dash
```

New links without artwork request an icon on save. Uploading a raster image with a blank name requests a name. You can also select **Suggest name and icon**. Existing names and uploaded artwork take precedence.

AI suggestions send the hostname, typed label and any submitted thumbnail to the selected provider. The server strips credentials, paths, query strings and fragments from the website field. Provider charges and quotas may apply. If the selected key is missing or the request fails, the server matches locally without contacting another provider. Unrecognized sites get a globe. Uploads without a match can use the filename.

The bundled SVG collection is supplemented by [Simple Icons](https://simpleicons.org/) and [Lucide](https://lucide.dev/). Brand marks belong to their respective owners.

## JSON API

- GET /api/items lists the dashboard. An optional `matchedImage` path lets older bookmarks display matching artwork without changing their saved image.
- POST /api/items creates an item. Example body `{"name":"Python","url":"https://python.org","parent":null,"image":"/icons/python.svg"}`. Null or omitted URL creates a folder. Parent is a folder ID or null. Images can also be PNG, JPEG or WebP data URLs. Request bodies must be under 500,000 characters.
- PUT /api/items/:id replaces the fields while preserving type and parent. Include the parent and image to retain them.
- DELETE /api/items/:id removes the item and any descendants.
- GET /api/suggest reports the active provider (`gemini`, `openai` or `local`) without exposing credentials.
- POST /api/suggest accepts optional name, URL (field `url`) and raster data URL (field `image`). Returns name, icon slug, status (`ai`, `offline` or `unavailable`) and the provider if an AI request was attempted. Use `/icons/{slug}.svg` for the image.

Send bodies as application/json. Run `npm test` for offline matching and mocked Gemini and OpenAI tests.

## Docker and GHCR

Build and run locally with a named volume for SQLite.

```sh
docker build -t tzlab-dash .
docker run -d --name tzlab-dash -p 127.0.0.1:3000:3000 \
  -v tzlab-dash-data:/data tzlab-dash
```

Open http://127.0.0.1:3000. If port 3000 is busy, use `-p 127.0.0.1:3001:3000` and visit port 3001. Add `--env-file .env` before the image name for optional AI settings. The volume starts with its own database. The build excludes the host database and .env.

The GHCR workflow runs on pushes to main and manual dispatches. It runs tests, builds for Linux amd64 and publishes `ghcr.io/teamzuzu/tzlab-dash:sha-<full-commit-sha>` using the built-in GitHub token. Only main updates `ghcr.io/teamzuzu/tzlab-dash:latest`. Use that image name in place of the final argument to docker run after publication.
