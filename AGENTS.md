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
- End-to-end check without touching a user's running stack: use `docker compose -p <other> up -d` with another `SWITCHBOARD_HTTP_PORT`, `PORT=<other>` for the dashboard and `SWITCHBOARD_STATE_FILE` in a temp dir. Traffic: `curl -H 'Host: <id>.localhost' localhost:<port>`. Clean up with `docker rm -f $(docker ps -aq --filter label=switchboard.app)`, then `compose -p <other> down`, then delete `nginx/switchboard/apps/*.conf`. Note the fixed names: two stacks can't both have the `switchboard-nginx` container or the `switchboard` network.
- The demo image bakes in its version: `docker build --build-arg VERSION=2 -t switchboard-demo:2 demo-app`. Env `BROKEN=true` makes every route return 500.
