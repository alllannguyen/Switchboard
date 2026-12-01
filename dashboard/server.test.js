// HTTP layer: routing, status codes and cross-site protection. Operation semantics are in apps.test.js.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-server-'));
const APPS_DIR = path.join(tmp, 'apps');
process.env.SWITCHBOARD_STATE_FILE = path.join(tmp, 'state.json');
process.env.SWITCHBOARD_APPS_DIR = APPS_DIR;

const { createFakeDocker } = require('./fake-docker');
const dockerOps = require('./docker');
const { server } = require('./server');

let world;
let base;
before(() => new Promise((r) => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  r();
})));
after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(process.env.SWITCHBOARD_STATE_FILE, { force: true });
  fs.rmSync(APPS_DIR, { recursive: true, force: true });
  const fake = createFakeDocker({ appsDir: APPS_DIR });
  world = fake.world;
  const docker = fake.docker;
  dockerOps.deps.docker = async (...args) => {
    if (args[0] === 'port') {
      if (world.nginxDown) throw new Error('No such container');
      return '0.0.0.0:8085\n[::]:8085';
    }
    return docker(...args);
  };
  dockerOps.deps.sleep = async () => {};
  world.images.add('demo:1');
});

async function api(method, route, body, headers = {}) {
  const res = await fetch(base + route, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('full flow over HTTP', async () => {
  assert.equal((await api('POST', '/api/apps', { id: 'demo', image: 'demo', port: 3000 })).status, 200);
  assert.equal((await api('POST', '/api/apps/demo/deploy', { tag: '1' })).body.side, 'blue');
  assert.deepEqual((await api('POST', '/api/apps/demo/switch', {})).body, { active: 'blue' });
  const list = await api('GET', '/api/apps');
  assert.equal(list.body.length, 1);
  assert.equal(list.body[0].health.blue.healthy, true);
  assert.equal(world.serve('demo').image, 'demo:1');
  assert.equal((await api('GET', '/api/apps/demo')).body.active, 'blue');
  assert.deepEqual((await api('DELETE', '/api/apps/demo')).body, { removed: 'demo' });
  assert.equal((await api('GET', '/api/apps/demo')).status, 404);
});

test('info reports the published Nginx port, or that Nginx is down', async () => {
  assert.deepEqual((await api('GET', '/api/info')).body, { nginxRunning: true, httpPort: 8085 });
  world.nginxDown = true;
  assert.deepEqual((await api('GET', '/api/info')).body, { nginxRunning: false, httpPort: null });
});

test('validation errors are 400 with a message', async () => {
  const r = await api('POST', '/api/apps', { id: 'demo', image: 'demo:latest', port: 3000 });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /without a tag/);
});

test('unknown paths are 404, wrong methods 405', async () => {
  assert.equal((await api('GET', '/api/nope')).status, 404);
  assert.equal((await api('PUT', '/api/apps', {})).status, 405);
});

test('cross-site requests are refused', async () => {
  const form = await fetch(`${base}/api/apps`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ id: 'evil', image: 'evil', port: 80 }),
  });
  assert.equal(form.status, 415);
  const foreign = await api('POST', '/api/apps', { id: 'evil', image: 'evil', port: 80 }, { Origin: 'http://evil.example' });
  assert.equal(foreign.status, 403);
  assert.equal((await api('GET', '/api/apps')).body.length, 0);
});

test('serves the UI', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<title>Switchboard<\/title>/);
});
