# AGENTS.md

Blue-green deploy demo: Docker Compose (nginx + `blue` + `green`) driven by a Node dashboard. See `README.md` for usage.

## Commands
- Stack: `docker compose up -d --build` (site on :8080). Dashboard: `node dashboard/server.js` (binds 127.0.0.1:9000, `PORT` overrides).
- No `package.json`, no npm deps, no lint, no CI. Everything uses Node built-ins only; keep it that way (both `dashboard/` and `demo-app/`).
- Tests: `node --test dashboard/` (Node 20+). `dashboard/server.test.js` replaces `deps.compose`/`deps.sleep` with a fake Docker/Nginx and points `SWITCHBOARD_STATE_FILE`, `SWITCHBOARD_ENV_FILE`, `SWITCHBOARD_ACTIVE_CONF` at a temp dir. New Docker or Nginx calls in `server.js` must go through `compose()` and be added to `fakeCompose`, or the tests throw "unexpected compose call".
- Real end-to-end check: start the stack, then use the API. If host port 8080 is taken, use a Compose override with `ports: !override` and export `COMPOSE_FILE`. The dashboard inherits it. Afterwards, restore `active.conf` and delete `.env`/`state.json`.
- Verify by hand: `curl localhost:9000/api/state`, `POST /api/deploy` (JSON `{version,message,color,broken}`), `POST /api/switch`, `POST /api/rollback`.

## How it is wired
- The dashboard runs on the **host** and shells out to `docker compose` with cwd = repo root. It needs Docker access and the stack already running.
- App ports are not published. Health checks run with `docker compose exec -T <env> wget ... /health`, and traffic checks run inside the nginx container. Don't add host port mappings to check health.
- Deploy always goes to the inactive env: it writes the repo-root `.env` (`BLUE_*`/`GREEN_*` vars consumed by `docker-compose.yml`), then runs `compose up -d --no-deps --force-recreate <env>`. Changing env var names means updating both `writeEnvFile()` and `docker-compose.yml`.
- Switch rewrites `nginx/switchboard/active.conf` (upstream `active`), runs `nginx -t` then `nginx -s reload`, and polls `/health` through nginx until `env` matches. On failure it restores the old file. The `env` field in the demo app's `/health` response is load-bearing for this.
- `nginx/switchboard/` is bind-mounted read-write. `nginx/nginx.conf` is read-only.
- All mutating operations go through `exclusive()`. A concurrent call gets a 409 instead of being queued.
- `state.rollback` is `{ env, version }` (the release that was live before the last switch). A switch sets it. A rollback clears it, since rollback is a one-step undo and not a toggle. A deploy clears it too, because a deploy always targets that env. The deploy saves state *before* `compose up` so a failed deploy can't leave a stale target. An old `previous` field is dropped on load on purpose.

## Gotchas
- `nginx/switchboard/active.conf` is tracked but rewritten on every switch. Don't commit runtime changes to it; the committed version points at `blue`.
- `dashboard/state.json` and `.env` are gitignored runtime state. If you delete `state.json`, the dashboard assumes `blue` is active even when `active.conf` points at green. Nothing reconciles the two.
- `parseSettings()` rejects quotes, `$`, backslashes and newlines in `message` because the value is written into `.env`, where Compose interpolates it. Keep that validation if you touch it.
- `BROKEN=true` makes the demo app return 500 on every route, including `/health`. That is how "broken release" is simulated.
