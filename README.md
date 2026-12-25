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

Optional local .env file (ignored by Git)

```
OPENAI_API_KEY=your-key-here
OPENAI_MODEL=gpt-4.1-mini
```

After editing .env, run `docker compose up -d` or restart the Node.js process. New links without artwork request an icon on save. Uploading a raster image with a blank name requests a name. The suggestion button also runs matching manually. Existing names and uploaded artwork take precedence. With a key, these actions can incur API charges and send the hostname, typed label and any submitted thumbnail to OpenAI. URL paths and query strings are omitted from the URL field. Without a key or after an API error the server matches names and domains locally. Unrecognized sites get a globe. Uploads without a match can use the filename.

Icons come from [Simple Icons](https://simpleicons.org/) and [Lucide](https://lucide.dev/). Brand marks belong to their respective owners.

## JSON API

- GET /api/items lists the dashboard.
- POST /api/items creates an item. Example body `{"name":"Python","url":"https://python.org","parent":null,"image":"/icons/python.svg"}`. Null or omitted URL creates a folder. Parent is a folder ID or null. Images can also be PNG, JPEG or WebP data URLs. Request bodies must be under 500,000 characters.
- PUT /api/items/:id replaces the fields while preserving type and parent. Include the parent and image to retain them.
- DELETE /api/items/:id removes the item and any descendants.
- POST /api/suggest accepts optional name, URL (field `url`) and raster data URL (field `image`). Returns name, icon slug and status. Use `/icons/{slug}.svg` for the image.

Send bodies as application/json. Run `npm test` for offline matching and mocked OpenAI tests.

## Docker and GHCR

Build and run locally with a named volume for SQLite.

```sh
docker build -t tzlab-dash .
docker run -d --name tzlab-dash -p 127.0.0.1:3000:3000 \
  -v tzlab-dash-data:/data tzlab-dash
```

Open http://127.0.0.1:3000. If port 3000 is busy, use `-p 127.0.0.1:3001:3000` and visit port 3001. Add `--env-file .env` before the image name for optional OpenAI settings. The volume starts with its own database. The build excludes the host database and .env.

The GHCR workflow runs on pushes to main and manual dispatches. It runs tests, builds for Linux amd64 and publishes `ghcr.io/teamzuzu/tzlab-dash:sha-<full-commit-sha>` using the built-in GitHub token. Only main updates `ghcr.io/teamzuzu/tzlab-dash:latest`. Use that image name in place of the final argument to docker run after publication.
