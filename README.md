# Switchboard

Blue-green deployments for any app packaged as a Docker image, on one machine, with Docker and Nginx.
Register an app, deploy a tag to the idle side, health-check it, switch traffic with no dropped
requests, and roll back if something goes wrong.

## Layout

| Path | Purpose |
| --- | --- |
| `dashboard/` | Node dashboard and API (no dependencies). Starts app containers and writes Nginx config |
| `nginx/` | Reverse proxy. `nginx/switchboard/apps/<id>.conf` is generated per app |
| `docker-compose.yml` | Runs Nginx and creates the `switchboard` network |
| `demo-app/` | Example app image for trying it out |
| `docs/plans/` | Design notes |

## Quick start

Requires Docker with Compose, and Node 20+.

```sh
docker compose up -d          # Nginx on http://localhost:8080
node dashboard/server.js      # dashboard on http://localhost:9000
```

On first start the dashboard builds the example images and sets up the default `demo` app (see
below). If Nginx isn't up yet, the dashboard waits for it.

If port 8080 is taken, put `SWITCHBOARD_HTTP_PORT=8085` in a `.env` file in the repo root (or
export it) before `docker compose up -d`. The dashboard reads the real port from Docker.

Each app is served at `http://<app-id>.localhost:<port>`. Browsers resolve `*.localhost` to your
machine. With curl, send the host explicitly: `curl -H 'Host: demo.localhost' localhost:8080`.

## Example apps

On every start, the dashboard builds two releases from `demo-app/`:

| Release | Page | Image names |
| --- | --- | --- |
| v1 | blue, "The original release" | `switchboard-demo:1`, `switchboard-sample-v1:latest` |
| v2 | green, "The new release" | `switchboard-demo:2`, `switchboard-sample-v2:latest` |

Docker's build cache makes this fast. If a build fails, for example when offline, the existing
images are kept.

### The default app, `demo`

The dashboard makes sure an app called `demo` exists. It starts with **v1 live on blue** and
**v2 deployed and healthy on green**, so you can try it straight away:

1. Open http://demo.localhost:8080. It shows v1, served by blue.
2. Click **Switch traffic to green**. The page shows v2.
3. Click **Roll back to blue (1)**. The page shows v1 again.
4. Deploy tag `2` with the env override `BROKEN=true`. The release fails its health check and
   Switch is refused.

If you remove `demo`, it is recreated with v1 live and v2 idle the next time the dashboard starts.
An existing `demo` is never changed. Set `SWITCHBOARD_SEED=0` to turn off the example images and the
default app.

### The two sample apps

`sample-v1` and `sample-v2` are standalone images you can register as apps of their own. In the
"Register an app" form, click **sample-v1** or **sample-v2** under *Examples* to fill in the form,
click **Register**, then deploy tag `latest`. Without the UI, use image `switchboard-sample-v1`
(or `-v2`), port `3000`, health path `/health`, tag `latest`.

The demo also reads `APP_MESSAGE` and `APP_COLOR` (`#rrggbb`) from its environment, so a deploy can
override them.

## Deploying your own app

Switchboard doesn't build anything. It needs:

| Setting | Example | Meaning |
| --- | --- | --- |
| ID | `shop` | Lowercase name, used in the hostname and container names |
| Image | `ghcr.io/me/shop` | Without a tag. Each deploy picks a tag |
| Container port | `8000` | The port your app listens on inside the container |
| Health path | `/healthz` | Any 2xx response counts as healthy |
| Environment | `DATABASE_URL=...` | Passed to every deploy. A deploy can add overrides |

On deploy, the image is used from the local Docker cache, or pulled if missing (private registries
use the host's `docker login`). Containers are named `sb-<id>-blue` and `sb-<id>-green`, get the
env var `SWITCHBOARD_SIDE`, and are never published on host ports. All traffic goes through Nginx.

Changing settings only affects future deploys. A running side keeps the image, port and health
path it was deployed with.

### Rollback

Rollback undoes the last switch, returning traffic to the release that was live before it. The
button shows which one. It is a one-step undo:

- It is cleared after use.
- The next deploy also clears it, because that deploy overwrites the side holding the old release.
- Before moving traffic, the dashboard checks the target is healthy and still runs the expected image.

### API

The UI uses this API, which also suits CI. Write requests must send
`Content-Type: application/json`, and cross-origin requests are refused.

| Request | Body |
| --- | --- |
| `GET /api/info` | Whether Nginx is running, and its port |
| `GET /api/samples` | The example apps offered in the register form |
| `GET /api/apps`, `GET /api/apps/:id` | |
| `POST /api/apps` | `{id, image, port, healthPath, env}` |
| `PATCH /api/apps/:id` | `{image?, port?, healthPath?, env?}` |
| `DELETE /api/apps/:id` | Removes both containers and the route |
| `POST /api/apps/:id/deploy` | `{tag, env?}` |
| `POST /api/apps/:id/switch`, `POST /api/apps/:id/rollback` | |

```sh
curl -X POST -H 'Content-Type: application/json' -d '{"tag":"1.5.0"}' localhost:9000/api/apps/shop/deploy
```

## How it works

- Deploys go to the side not receiving traffic. The container is replaced, then polled through
  Nginx's network until healthy.
- Switching rewrites the app's Nginx config, validates it with `nginx -t`, reloads gracefully,
  and waits until Nginx really serves the new side. If any step fails, the old config is restored.
- `dashboard/state.json` is the source of truth. On startup the dashboard regenerates every app's
  Nginx config from it.

## Tests

```sh
node --test dashboard/   # fakes docker; no containers needed
```

## Limitations

- **Databases:** both sides share whatever the app's env points at. Schema changes must work with
  the old and new release at the same time (expand/contract migrations), or a rollback can break.
- **Secrets:** env values are stored in plaintext in `dashboard/state.json`, which is gitignored.
- **Scope:** one host, HTTP only, no image builds. The dashboard listens on 127.0.0.1 only and
  has no login.

## Upgrading from the single-app version

```sh
docker compose down --remove-orphans   # removes the old nginx, blue and green containers
docker compose up -d
```

The old `dashboard/state.json` is moved to `dashboard/state.v1.json` on first start. The
`BLUE_*`/`GREEN_*` lines in `.env` are no longer used, so delete them.
