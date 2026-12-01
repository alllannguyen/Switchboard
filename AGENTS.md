# AGENTS.md

Blue-green deploys for user-supplied Docker images: Compose runs only Nginx, and a Node dashboard
on the host starts app containers and writes Nginx config. See `README.md` for usage and
`docs/plans/multi-app.md` for the design.

## Commands
- Stack: `docker compose up -d` (port from `SWITCHBOARD_HTTP_PORT`, default 8080). Dashboard: `node dashboard/server.js` (binds 127.0.0.1:9000, `PORT` overrides).
- Tests: `node --test dashboard/` (Node 20+). Runs `*.test.js` with a fake docker CLI (`dashboard/fake-docker.js`). Don't name helpers `test-*.js`, because Node runs those as tests.
- No `package.json`, no npm deps, no lint, no CI. Node built-ins only; keep it that way. The root `node_modules/`, and the empty `backend/`, `frontend/`, `tests/` and `dist/` dirs, are untracked leftovers that nothing uses.

## How it is wired (`dashboard/`)
- `server.js` (HTTP routes, CSRF checks) → `apps.js` (operations and per-app lock) → `docker.js` (all docker/nginx calls) plus `store.js` (state) and the pure `validate.js` and `nginx-conf.js`.
- Every external call goes through `docker.deps.docker(...args)` (`execFile`, no shell). A new docker invocation must also be handled in `fake-docker.js`, or the tests throw "unexpected call".
- Containers are `sb-<id>-<side>` on the `switchboard` network, with labels `switchboard.app` and `switchboard.side`. Nginx is the fixed container name `switchboard-nginx`. Override with `SWITCHBOARD_NGINX_CONTAINER`/`SWITCHBOARD_NETWORK`.
- Health checks run `wget` **from the Nginx container** (busybox; non-2xx exits non-zero), never inside the app container, because user images may not have wget.
- The generated `nginx/switchboard/apps/<id>.conf` uses `set $sb_upstream ...; proxy_pass $sb_upstream;` plus the Docker DNS `resolver` in `nginx.conf`. This keeps `nginx -t` passing when a container is missing; don't change it to a static `upstream`. `/__switchboard/side` lets the dashboard confirm a reload took effect.
- Each `app.sides[side]` stores the image, tag, port, health path and env it was deployed with. Nginx config and health checks use those values, not the app's current settings (PATCH only affects future deploys).
- Rollback is `app.rollback = {side, image, tag}`. A switch sets it. A rollback clears it (one-step undo). A deploy to that side clears it, and saves before `docker run` so a failed deploy can't leave it stale. A failed pull changes nothing.
- Never hold state across an `await`: `saveApp()` re-reads `state.json` and replaces one app, because operations on different apps run concurrently.

## Gotchas
- Runtime state is gitignored: `dashboard/state.json` (holds env values, including secrets, in plaintext), `dashboard/state.v1.json` (the old format, moved aside), and `nginx/switchboard/apps/*.conf`. On startup the dashboard regenerates the confs from state and deletes stray ones.
- Write requests need `Content-Type: application/json`. Requests with a foreign `Origin` get 403.
- End-to-end check without touching a user's running stack: write a scratch compose file with a different `container_name`, network name, host port and an `apps` dir mounted at `/etc/nginx/switchboard/apps`. Then run the dashboard with `SWITCHBOARD_NGINX_CONTAINER`, `SWITCHBOARD_NETWORK`, `SWITCHBOARD_APPS_DIR`, `SWITCHBOARD_STATE_FILE` and `PORT` pointing at it. The repo compose file hardcodes `switchboard-nginx`/`switchboard`, so `-p` alone conflicts with a running stack. Traffic: `curl -H 'Host: <id>.localhost' localhost:<port>`. App containers (`sb-*`) are global, so only delete ones you created.
- `seed.js` runs at dashboard startup, after Nginx sync. It rebuilds v1/v2 from `demo-app/` (build args `VERSION`, `COLOR`, `MESSAGE`) as `switchboard-demo:1/2` plus `switchboard-sample-v1/v2:latest`. It then recreates the app `demo` (v1 live on blue, v2 idle on green) only if `demo` is missing. Set `SWITCHBOARD_SEED=0` in e2e runs that shouldn't build or create apps.
- The demo app's `BROKEN=true` env makes every route return 500.
- `index.html` re-renders every 5s, but keeps form values and `<details>` state on the same route. Use `navigate()`, not `location.hash =`, after an action so its result message isn't cleared.
