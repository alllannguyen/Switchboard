// App operations: register, update, remove, deploy, switch, rollback.
//
// Concurrency: one operation per app at a time (409 otherwise). Different apps run in parallel,
// so state is never held across an await: saveApp() re-reads the file and replaces only this
// app's entry, synchronously.
const store = require('./store');
const dockerOps = require('./docker');
const { HttpError, validateApp, validatePatch, validateDeploy, validateId } = require('./validate');

const SIDES = ['blue', 'green'];
const other = (side) => (side === 'blue' ? 'green' : 'blue');
const ref = (r) => `${r.image}:${r.tag}`;

const locks = new Set();
async function withLock(id, fn) {
  if (locks.has(id)) throw new HttpError(409, `Another operation on ${id} is in progress`);
  locks.add(id);
  try {
    return await fn();
  } finally {
    locks.delete(id);
  }
}

function getApp(id) {
  const app = store.load().apps[validateId(id)];
  if (!app) throw new HttpError(404, `No app called ${id}`);
  return app;
}

function saveApp(app) {
  const state = store.load();
  state.apps[app.id] = app;
  store.save(state);
}

// ---------- reads ----------

async function view(app) {
  const [blue, green] = await Promise.all(SIDES.map((s) => dockerOps.checkHealth(app.id, s, app.sides[s])));
  return { ...app, health: { blue, green }, busy: locks.has(app.id) };
}

async function listApps() {
  const apps = Object.values(store.load().apps).sort((a, b) => a.id.localeCompare(b.id));
  return Promise.all(apps.map(view));
}

const showApp = async (id) => view(getApp(id));

// ---------- registration ----------

async function register(body) {
  const fields = validateApp(body);
  return withLock(fields.id, async () => {
    if (store.load().apps[fields.id]) throw new HttpError(409, `An app called ${fields.id} already exists`);
    const app = store.newApp(fields);
    await dockerOps.applyConf(app); // serves a 503 until the first switch
    store.log(app, 'register', `${app.image} on port ${app.port}, health ${app.healthPath}`);
    saveApp(app);
    return view(app);
  });
}

// Settings apply from the next deploy on. Deployed sides keep the settings they were deployed with.
async function update(id, body) {
  const changes = validatePatch(body);
  return withLock(id, async () => {
    const app = getApp(id);
    Object.assign(app, changes);
    store.log(app, 'update', `changed ${Object.keys(changes).join(', ')}; applies from the next deploy`);
    saveApp(app);
    return view(app);
  });
}

function remove(id) {
  return withLock(id, async () => {
    getApp(id);
    for (const side of SIDES) await dockerOps.removeContainer(id, side);
    await dockerOps.removeConf(id);
    const state = store.load();
    delete state.apps[id];
    store.save(state);
    return { removed: id };
  });
}

// ---------- deploy / switch / rollback ----------

const idleSide = (app) => (app.active ? other(app.active) : 'blue');

// Deploy a tag to the side that is NOT receiving traffic, then health-check it.
async function deploy(id, body) {
  const { tag, env } = validateDeploy(body);
  return withLock(id, async () => {
    const app = getApp(id);
    const side = idleSide(app);
    const record = {
      image: app.image, tag, port: app.port, healthPath: app.healthPath,
      env: { ...app.env, ...env }, deployedAt: new Date().toISOString(),
    };

    // Pull first: if the image doesn't exist, nothing has changed yet and rollback is intact.
    await dockerOps.ensureImage(ref(record));

    // Recreating this side destroys the release a rollback would return to.
    let note = '';
    if (app.rollback && app.rollback.side === side) {
      note = ` (rollback to ${app.rollback.tag} no longer available)`;
      app.rollback = null;
    }
    app.sides[side] = record;
    // Persist before touching containers, so a failed run cannot leave a stale rollback behind.
    saveApp(app);

    try {
      await dockerOps.startContainer(id, side, record);
    } catch (err) {
      store.log(app, 'deploy', `${tag} to ${side}: FAILED${note}`);
      saveApp(app);
      throw new HttpError(500, `docker run failed: ${err.message}`);
    }
    const health = await dockerOps.waitHealthy(id, side, record);
    store.log(app, 'deploy', `${tag} to ${side}: ${health.healthy ? 'healthy' : 'UNHEALTHY'}${note}`);
    saveApp(app);
    return { side, health };
  });
}

// action is 'switch' (send traffic to the idle side) or 'rollback' (undo the last switch).
function switchTraffic(id, action) {
  return withLock(id, async () => {
    const app = getApp(id);
    const from = app.active;
    let side;
    if (action === 'rollback') {
      if (!app.rollback) throw new HttpError(400, 'Nothing to roll back to');
      side = app.rollback.side;
    } else {
      side = idleSide(app);
    }
    const record = app.sides[side];
    if (!record) throw new HttpError(400, `Nothing has been deployed to ${side} yet`);

    const verb = action === 'rollback' ? 'roll back' : 'switch';
    const health = await dockerOps.checkHealth(id, side, record);
    if (!health.healthy) throw new HttpError(409, `Refusing to ${verb}: ${side} failed its health check`);
    if (action === 'rollback' && health.image !== ref(app.rollback)) {
      throw new HttpError(409, `Refusing to roll back: ${side} runs ${health.image}, expected ${ref(app.rollback)}`);
    }

    await dockerOps.applyConf({ ...app, active: side });
    app.active = side;
    // A rollback is a one-step undo; a switch makes the old live release the rollback target.
    app.rollback = action === 'rollback' || !from ? null : { side: from, image: app.sides[from].image, tag: app.sides[from].tag };
    store.log(app, action, `traffic moved to ${side} (${record.tag})`);
    saveApp(app);
    return { active: side };
  });
}

// On startup: make Nginx match state.json.
const syncNginx = () => dockerOps.syncConfs(store.load().apps);

module.exports = { listApps, showApp, register, update, remove, deploy, switchTraffic, syncNginx, locks };
