# Plan: blue-green deploys for user-supplied apps

Status: implemented (commits 75508a5..HEAD on main). Deviations from this plan:
- Each deployed side stores its own image, port and health path; PATCH never affects a live side.
- Write requests also require JSON and a same-origin `Origin`, since the API can run arbitrary images.
- `GET /api/info` reports whether Nginx is running and its real published port.

## Goal

Today Switchboard deploys one hardcoded demo app whose blue and green containers are defined in
`docker-compose.yml`. After this change, a user can register **any app packaged as a Docker image**
and Switchboard runs the full loop for it: deploy a tag to the idle side, health-check it, switch
traffic, roll back.

Switchboard does not need to know how an app is built or started. The contract is:

| Field | Example | Notes |
| --- | --- | --- |
| `id` | `shop` | `^[a-z][a-z0-9-]{0,30}$`. Used in container names and the hostname. |
| `image` | `ghcr.io/me/shop` | No tag. The tag is chosen per deploy. |
| `port` | `8000` | Port the container listens on. |
| `healthPath` | `/healthz` | Any 2xx response is healthy. |
| `env` | `{ "DATABASE_URL": "..." }` | Passed to every deploy. A deploy can add overrides. |

Each app is served at `http://<id>.localhost:<port>`. Browsers resolve `*.localhost` to the local
machine, so no DNS setup is needed.

## Non-goals

- Building images from source. The user builds and pushes; Switchboard only runs tags.
- Databases and schema migrations. Both sides share whatever the app's `env` points at, and
  migrations must stay backward compatible. Document this as a limitation.
- Multiple hosts, TLS, registry credentials (the host's `docker login` is used as is), and
  resource limits.
- Canary releases, automatic rollback, and external URL targets. These are follow-ups, and the
  design below must not block them.

## Design

### Runtime layout

- **Docker Compose runs only Nginx** and a named network, `switchboard`. The `blue` and `green`
  services are removed. The Nginx container gets a fixed name, `switchboard-nginx`, and its host
  port comes from `${SWITCHBOARD_HTTP_PORT:-8080}`, so a port conflict no longer means editing
  tracked files.
- **The dashboard creates app containers itself** with the plain Docker CLI, called through
  `execFile` (no shell):
  `docker run -d --name sb-<id>-<side> --network switchboard --label switchboard.app=<id> --label switchboard.side=<side> -e K=V ... <image>:<tag>`.
  A deploy removes the existing `sb-<id>-<side>` container first. Containers are not given
  host ports.
- **The dashboard still runs on the host.** Everything happens through `deps.docker(...args)`, a
  single function the tests replace.

### Health checks

The current check runs `wget` inside the app container, which breaks for user images that don't
ship `wget`. Instead, run checks from the Nginx container. It is on the same network and is
always alpine, so it has busybox `wget`:

```
docker exec switchboard-nginx wget -q -T 2 -O - http://sb-<id>-<side>:<port><healthPath>
```

busybox `wget` exits non-zero on non-2xx responses, so healthy means exit code 0. The demo app's
JSON body (with its `env` field) is no longer relied on.

### Nginx config

- `nginx.conf` keeps `events`/`http`, adds `resolver 127.0.0.11 valid=5s;` (Docker's DNS), a
  `default_server` that returns 404 with a short hint, and `include /etc/nginx/switchboard/apps/*.conf;`.
- Each app gets its own generated file, `nginx/switchboard/apps/<id>.conf`, written by a pure
  function `renderAppConf(app)`:

  ```nginx
  server {
    listen 80;
    server_name shop.localhost;
    location = /__switchboard/side { return 200 "green"; }
    location / {
      set $sb_upstream http://sb-shop-green:8000;
      proxy_pass $sb_upstream;
      proxy_set_header Host $host;
      proxy_set_header X-Real-IP $remote_addr;
    }
  }
  ```

  - `proxy_pass` uses a variable, so Nginx resolves the container name per request. Without
    this, `nginx -t` and reload fail whenever the target container doesn't exist, for example
    after an app is removed or before its first deploy.
  - `/__switchboard/side` replaces the old check of `env` in `/health`. After a reload, the
    dashboard polls it, sending the app's `Host` header, until it returns the new side. This
    confirms the reload has taken effect.
  - An app with no live side renders a `return 503` server block.
- `nginx/switchboard/apps/` is gitignored (keep a `.gitkeep`). The tracked
  `nginx/switchboard/active.conf` is deleted, which also fixes the "file always shows as modified"
  annoyance.
- **`state.json` is the source of truth.** On startup the dashboard regenerates every app's conf
  from state, then validates and reloads Nginx. This partly fixes the old drift problem between
  state and Nginx.
- Switching keeps the current safety net: write the conf, run `nginx -t`, reload, poll for the
  new side, and restore the previous file if any step fails.

### State (`dashboard/state.json`, schema version 2)

```json
{
  "version": 2,
  "apps": {
    "shop": {
      "id": "shop", "image": "ghcr.io/me/shop", "port": 8000, "healthPath": "/healthz",
      "env": { "DATABASE_URL": "..." },
      "active": "green",
      "sides": {
        "blue":  { "tag": "1.4.0", "env": {}, "deployedAt": "..." },
        "green": { "tag": "1.5.0", "env": {}, "deployedAt": "..." }
      },
      "rollback": { "side": "blue", "tag": "1.4.0" },
      "history": []
    }
  }
}
```

- A state file without `"version": 2` (the old single-app format) is renamed to
  `state.v1.json` and replaced with an empty v2 state. It is not migrated, because the old demo
  containers no longer exist under the new names.
- Env values, including secrets, are stored in plaintext. They're gitignored, but call this out
  in the README.

### Operation semantics

These carry over from the current code, scoped to one app at a time:

- **First deploy:** `active` is `null`, so the deploy targets `blue`, and Switch then makes `blue`
  live. In general, the deploy and switch target is `active ? other(active) : 'blue'`.
- **Deploy** goes to the idle side and clears `rollback` if it targets the rollback side. State is
  saved before `docker run`, so a failed deploy can't leave a stale rollback target.
- **Switch** refuses an unhealthy target and sets `rollback = { side: from, tag }`.
- **Rollback** is a one-step undo. It refuses if the target is unhealthy or isn't running the
  expected tag, checked with `docker inspect --format '{{.Config.Image}}' sb-<id>-<side>`.
- **Locking:** `exclusive()` becomes a lock per app. Different apps can deploy at the same time,
  but two operations on the same app still return 409.
- **Image availability:** if `docker image inspect <image>:<tag>` fails, run `docker pull`. A pull
  failure fails the deploy with Docker's error message.
- **Removing an app:** `docker rm -f` both containers, delete the conf, reload Nginx, and delete
  the app from state.
- **Validation:**
  - id regex; port in 1–65535; `healthPath` must start with `/`.
  - Image references match `^[a-z0-9][a-z0-9._/:-]*$` with no tag or digest. A `:` is allowed only
    in a registry `host:port`.
  - Tags match `^[\w][\w.-]{0,127}$`.
  - Env keys match `^[A-Za-z_][A-Za-z0-9_]*$`.
  - Env values can be anything, because they go through `execFile` arguments and never through a
    shell or `.env` interpolation.

### HTTP API

| Method and path | Body | Result |
| --- | --- | --- |
| `GET /api/apps` | | Every app with live health for both sides |
| `POST /api/apps` | `{id, image, port, healthPath, env}` | Registers an app (409 if the id exists) |
| `GET /api/apps/:id` | | One app with health |
| `PATCH /api/apps/:id` | `{image?, port?, healthPath?, env?}` | Applies from the next deploy onwards |
| `DELETE /api/apps/:id` | | Removes the app (see above) |
| `POST /api/apps/:id/deploy` | `{tag, env?}` | `{side, health}` |
| `POST /api/apps/:id/switch` | | `{active}` |
| `POST /api/apps/:id/rollback` | | `{active}` |

The old `/api/state`, `/api/deploy`, `/api/switch` and `/api/rollback` endpoints are removed.
Routing moves from the exact-match `routes` object to a small matcher that supports `:id`.

### Code layout (`dashboard/`, still Node built-ins only)

| File | Responsibility |
| --- | --- |
| `validate.js` | Pure validation for registering, patching and deploying |
| `nginx-conf.js` | Pure `renderAppConf(app)` |
| `store.js` | Load/save/migrate state; paths overridable through the existing `SWITCHBOARD_*` env vars |
| `docker.js` | `deps` (`docker`, `sleep`), container run/remove/inspect, health checks, Nginx test/reload/poll |
| `apps.js` | Operations: register, patch, remove, deploy, switch, rollback, plus the per-app lock |
| `server.js` | HTTP routing and static `index.html`; regenerates confs on startup |

### Demo app

`demo-app/` becomes the example image. Its version is baked in at build time
(`ARG VERSION` → `ENV APP_VERSION`), so the image tag and the page agree:

```sh
docker build --build-arg VERSION=2 -t switchboard-demo:2 demo-app
```

`BROKEN`, `APP_MESSAGE` and `APP_COLOR` stay as env vars, so "simulate a broken release" becomes a
per-deploy env override (`BROKEN=true`). `APP_ENV` is set by Switchboard on every container as
`SWITCHBOARD_SIDE=<side>`, so the demo can keep showing which side it's on.

### UI (`dashboard/index.html`)

- An app list with each app's live side, tag and health, a link to `http://<id>.localhost:<port>`,
  and a "Register app" form (env entered as `KEY=value` lines).
- Selecting an app (`#/apps/<id>`) shows today's view, scoped to that app: blue and green cards
  showing tag and health, a deploy form (tag plus optional env overrides), Switch, "Roll back to
  … (tag)", history, and Remove.
- The live-site link uses the port reported by `GET /api/apps` (from `SWITCHBOARD_HTTP_PORT`)
  instead of a hardcoded 8080.

## Commits

Every commit keeps `node --test dashboard/` green. Commits 1–5 add new modules alongside the
current code. Commit 6 switches over.

1. **Add this plan** (`docs/plans/multi-app.md`).
2. **Compose: fixed network and Nginx container names, configurable host port.** Adds
   `SWITCHBOARD_HTTP_PORT`. Still non-breaking, because `blue`/`green` stay for now. Until
   commit 6, the dashboard overwrites `.env` on every deploy, so export the variable in the
   shell instead of putting it in `.env`.
3. **Add `validate.js` and `nginx-conf.js` with unit tests.** Includes conf snapshots for a live
   app, a not-yet-live app, and the side endpoint.
4. **Add `store.js` (v2 state and v1 migration) with tests.**
5. **Add `docker.js` and `apps.js` with tests** against an extended fake. The fake models
   containers by name, images and pulls, the Nginx conf directory and reload, and the side
   endpoint. The tests port every current rollback scenario to the per-app API and add:
   - first deploy and switch
   - two apps operating at the same time
   - a pull failure
   - removing an app
   - restoring the conf when `nginx -t` fails
6. **Switch over.** In one commit:
   - New HTTP routes and the startup conf regeneration
   - `nginx.conf` gets the resolver, default server and include
   - Delete `active.conf` and gitignore `apps/`
   - Remove `blue`/`green` from Compose
   - Delete the old single-app code and tests

   The UI is broken between this commit and commit 7. That is acceptable on `main` for a
   personal project; otherwise use a branch and merge 6–7 together.
7. **UI: app list, registration and the per-app view.**
8. **Demo app: bake the version in at build time; read the side from `SWITCHBOARD_SIDE`.**
9. **Docs: README (new workflow, limitations, secrets note) and AGENTS.md.**

## Verification

- Unit tests: `node --test dashboard/` after every commit.
- End to end after commit 8, against real Docker (use `SWITCHBOARD_HTTP_PORT` if 8080 is taken):
  1. Build `switchboard-demo:1` and `:2`. Register `demo` (port 3000, `/health`).
  2. Deploy 1 and switch: `curl -H 'Host: demo.localhost' localhost:$PORT` shows v1.
  3. Deploy 2 and switch, then roll back to 1. Deploy 3 and confirm rollback is gone.
  4. Deploy with `BROKEN=true` and confirm Switch is refused.
  5. Register a second, unrelated image (e.g. `traefik/whoami`, port 80, `/health`) and check both
     hostnames route independently.
  6. Restart the dashboard and confirm both apps' confs are regenerated and still route.
  7. Remove `demo`: its containers and conf are gone and `whoami` still serves.
- Clean up test containers (`docker rm -f $(docker ps -aq --filter label=switchboard.app)`) and
  the state file afterwards.

## Risks and open questions

- **`localhost` subdomains:** browsers resolve `*.localhost` themselves, but `curl` and some tools
  need `-H 'Host: …'` or `--resolve`. Document this.
- **Re-resolving container names (`valid=5s`):** after a deploy recreates a container, its IP
  changes. Nginx re-resolves per request, so this is fine. Requests that are in flight while the
  *idle* side is recreated are unaffected, because that side isn't receiving traffic.
- **Long pulls:** `docker pull` can take minutes and holds the app lock. The UI shows "Deploying…"
  until it finishes. Streaming progress is a follow-up.
- **Port fallback:** existing users on a custom port (e.g. 8085) should set
  `SWITCHBOARD_HTTP_PORT` instead of editing `docker-compose.yml`.
