// Run with: node --test dashboard/
// Uses a fake `docker compose` so no containers are needed.
const { test, beforeEach, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-test-'));
const STATE_FILE = path.join(tmp, 'state.json');
const ENV_FILE = path.join(tmp, '.env');
const ACTIVE_CONF = path.join(tmp, 'active.conf');
process.env.SWITCHBOARD_STATE_FILE = STATE_FILE;
process.env.SWITCHBOARD_ENV_FILE = ENV_FILE;
process.env.SWITCHBOARD_ACTIVE_CONF = ACTIVE_CONF;

const { server, deps } = require('./server');

// ---------- fake docker compose + nginx ----------

let world;

function readEnvFile() {
  const vars = {};
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) vars[line.slice(0, i)] = line.slice(i + 1);
  }
  return vars;
}

const health = (env) => {
  const c = world[env];
  if (c.broken) throw new Error('wget: server returned error: HTTP/1.1 500');
  return JSON.stringify({ status: 'ok', version: c.version, env });
};

async function fakeCompose(...args) {
  const cmd = args.join(' ');
  if (cmd.startsWith('up -d --no-deps --force-recreate ')) {
    if (world.failUp) throw new Error('compose up failed');
    const env = args[args.length - 1];
    const vars = readEnvFile();
    const N = env.toUpperCase();
    world[env] = { version: vars[`${N}_VERSION`], broken: vars[`${N}_BROKEN`] === 'true' };
    return '';
  }
  const m = cmd.match(/^exec -T (blue|green) wget -qO- http:\/\/localhost:3000\/health$/);
  if (m) return health(m[1]);
  if (cmd === 'exec -T nginx nginx -t') return '';
  if (cmd === 'exec -T nginx nginx -s reload') {
    world.live = fs.readFileSync(ACTIVE_CONF, 'utf8').match(/server (\w+):3000/)[1];
    return '';
  }
  if (cmd === 'exec -T nginx wget -qO- http://127.0.0.1/health') return health(world.live);
  throw new Error(`unexpected compose call: ${cmd}`);
}

deps.compose = fakeCompose;
deps.sleep = async () => {};

// ---------- http helpers ----------

let base;
before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  r();
})));
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(method, route, body) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const deploy = (version, extra = {}) => api('POST', 'deploy', { version, message: `release ${version}`, color: '#16a34a', ...extra });
const state = async () => (await api('GET', 'state')).body;

beforeEach(() => {
  fs.rmSync(STATE_FILE, { force: true });
  fs.rmSync(ENV_FILE, { force: true });
  fs.writeFileSync(ACTIVE_CONF, 'upstream active {\n  server blue:3000;\n}\n');
  world = { blue: { version: '1', broken: false }, green: { version: '1', broken: false }, live: 'blue', failUp: false };
});

// ---------- tests ----------

test('nothing to roll back to on a fresh install', async () => {
  assert.equal((await state()).rollback, null);
  const res = await api('POST', 'rollback');
  assert.equal(res.status, 400);
  assert.equal(world.live, 'blue');
});

test('switch then rollback returns to the previous release, once', async () => {
  assert.equal((await deploy('2')).status, 200);
  assert.equal((await api('POST', 'switch')).body.active, 'green');
  assert.deepEqual((await state()).rollback, { env: 'blue', version: '1' });

  const res = await api('POST', 'rollback');
  assert.equal(res.status, 200);
  assert.equal(res.body.active, 'blue');
  assert.equal(world.live, 'blue');

  // A rollback is a one-step undo, not a toggle back to the bad release.
  assert.equal((await state()).rollback, null);
  assert.equal((await api('POST', 'rollback')).status, 400);
  assert.equal(world.live, 'blue');
});

test('deploying over the rollback target makes rollback unavailable', async () => {
  await deploy('2');
  await api('POST', 'switch'); // green v2 live, rollback -> blue v1
  await deploy('3'); // overwrites blue

  const s = await state();
  assert.equal(s.rollback, null);
  assert.match(s.history[0].detail, /rollback to v1 no longer available/);

  // Previously this sent traffic to the brand-new v3 on blue.
  assert.equal((await api('POST', 'rollback')).status, 400);
  assert.equal(world.live, 'green');
});

test('a failed deploy still invalidates the rollback target', async () => {
  await deploy('2');
  await api('POST', 'switch');
  world.failUp = true;
  assert.equal((await deploy('3')).status, 500);
  assert.equal((await state()).rollback, null);
});

test('rollback refuses when the target no longer runs the expected version', async () => {
  await deploy('2');
  await api('POST', 'switch');
  world.blue.version = '9'; // recreated outside the dashboard

  const res = await api('POST', 'rollback');
  assert.equal(res.status, 409);
  assert.match(res.body.error, /runs v9, expected v1/);
  assert.equal(world.live, 'green');
  assert.deepEqual((await state()).rollback, { env: 'blue', version: '1' });
});

test('rollback refuses an unhealthy target', async () => {
  await deploy('2');
  await api('POST', 'switch');
  world.blue.broken = true;

  const res = await api('POST', 'rollback');
  assert.equal(res.status, 409);
  assert.match(res.body.error, /Refusing to roll back: blue failed its health check/);
  assert.equal(world.live, 'green');
});

test('switch refuses a broken release', async () => {
  await deploy('2');
  await api('POST', 'switch');
  await deploy('3', { broken: true }); // to blue, clears rollback
  assert.equal((await api('POST', 'switch')).status, 409);
  assert.equal(world.live, 'green');
});

test('legacy state with `previous` does not enable rollback', async () => {
  fs.writeFileSync(STATE_FILE, JSON.stringify({
    active: 'green',
    envs: { blue: { version: '3', message: 'x', color: '#000000', broken: false }, green: { version: '2', message: 'x', color: '#000000', broken: false } },
    previous: 'blue',
    history: [],
  }));
  const s = await state();
  assert.equal(s.rollback, null);
  assert.equal('previous' in s, false);
  assert.equal((await api('POST', 'rollback')).status, 400);
});
