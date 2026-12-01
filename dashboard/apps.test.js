const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-apps-'));
const APPS_DIR = path.join(tmp, 'apps');
process.env.SWITCHBOARD_STATE_FILE = path.join(tmp, 'state.json');
process.env.SWITCHBOARD_APPS_DIR = APPS_DIR;

const { createFakeDocker } = require('./fake-docker');
const dockerOps = require('./docker');
const store = require('./store');
const apps = require('./apps');

let world;
beforeEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp);
  const fake = createFakeDocker({ appsDir: APPS_DIR });
  world = fake.world;
  dockerOps.deps.docker = fake.docker;
  dockerOps.deps.sleep = async () => {};
  apps.locks.clear();
  for (const t of ['1', '2', '3']) world.images.add(`shop:${t}`);
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const status = async (p) => p.then(() => 200, (e) => e.status || 500);
const shop = () => apps.register({ id: 'shop', image: 'shop', port: 8000, healthPath: '/healthz', env: { DB: 'postgres://x' } });
const live = (id = 'shop') => world.serve(id);

// ---------- register / first deploy ----------

test('a new app is served as 503 until its first switch', async () => {
  const app = await shop();
  assert.equal(app.active, null);
  assert.deepEqual(world.loaded.shop, { side: 'none', upstream: null, port: null });
  assert.equal(live(), null);
  assert.equal(await status(apps.switchTraffic('shop', 'switch')), 400);
});

test('first deploy goes to blue, switch makes it live, no rollback yet', async () => {
  await shop();
  const r = await apps.deploy('shop', { tag: '1' });
  assert.deepEqual(r, { side: 'blue', health: { deployed: true, healthy: true, image: 'shop:1' } });
  assert.deepEqual(await apps.switchTraffic('shop', 'switch'), { active: 'blue' });
  assert.equal(live().image, 'shop:1');
  assert.equal(live().env.DB, 'postgres://x');
  assert.equal(live().env.SWITCHBOARD_SIDE, 'blue');
  assert.equal((await apps.showApp('shop')).rollback, null);
});

test('duplicate and invalid registrations are rejected', async () => {
  await shop();
  assert.equal(await status(shop()), 409);
  assert.equal(await status(apps.register({ id: 'Bad', image: 'x', port: 1 })), 400);
});

// ---------- rollback semantics (ported from the single-app version) ----------

async function liveOnGreenV2() {
  await shop();
  await apps.deploy('shop', { tag: '1' });
  await apps.switchTraffic('shop', 'switch');
  await apps.deploy('shop', { tag: '2' });
  await apps.switchTraffic('shop', 'switch');
}

test('switch then rollback returns to the previous release, once', async () => {
  await liveOnGreenV2();
  assert.equal(live().image, 'shop:2');
  assert.deepEqual((await apps.showApp('shop')).rollback, { side: 'blue', image: 'shop', tag: '1' });

  assert.deepEqual(await apps.switchTraffic('shop', 'rollback'), { active: 'blue' });
  assert.equal(live().image, 'shop:1');
  assert.equal((await apps.showApp('shop')).rollback, null);
  assert.equal(await status(apps.switchTraffic('shop', 'rollback')), 400);
  assert.equal(live().image, 'shop:1');
});

test('deploying over the rollback target makes rollback unavailable', async () => {
  await liveOnGreenV2();
  await apps.deploy('shop', { tag: '3' });
  const app = await apps.showApp('shop');
  assert.equal(app.rollback, null);
  assert.match(app.history[0].detail, /rollback to 1 no longer available/);
  assert.equal(await status(apps.switchTraffic('shop', 'rollback')), 400);
  assert.equal(live().image, 'shop:2');
});

test('a failed docker run still invalidates the rollback target', async () => {
  await liveOnGreenV2();
  world.failRun = true;
  assert.equal(await status(apps.deploy('shop', { tag: '3' })), 500);
  assert.equal((await apps.showApp('shop')).rollback, null);
  assert.match((await apps.showApp('shop')).history[0].detail, /FAILED/);
});

test('a failed pull changes nothing', async () => {
  await liveOnGreenV2();
  const before = await apps.showApp('shop');
  const err = await apps.deploy('shop', { tag: '9' }).catch((e) => e);
  assert.equal(err.status, 502);
  assert.match(err.message, /Could not pull shop:9/);
  const afterwards = await apps.showApp('shop');
  assert.deepEqual(afterwards.rollback, before.rollback);
  assert.deepEqual(afterwards.sides, before.sides);
  assert.equal(world.containers.get('sb-shop-blue').image, 'shop:1');
});

test('missing images are pulled from the registry', async () => {
  await shop();
  world.registry.add('shop:7');
  assert.equal((await apps.deploy('shop', { tag: '7' })).health.healthy, true);
  assert.ok(world.calls.some((c) => c[0] === 'pull' && c[2] === 'shop:7'));
});

test('rollback refuses when the target runs a different image', async () => {
  await liveOnGreenV2();
  world.containers.get('sb-shop-blue').image = 'shop:3'; // recreated outside Switchboard
  const err = await apps.switchTraffic('shop', 'rollback').catch((e) => e);
  assert.equal(err.status, 409);
  assert.match(err.message, /runs shop:3, expected shop:1/);
  assert.equal(live().image, 'shop:2');
});

test('rollback and switch refuse an unhealthy target', async () => {
  await liveOnGreenV2();
  world.containers.get('sb-shop-blue').env.BROKEN = 'true';
  const err = await apps.switchTraffic('shop', 'rollback').catch((e) => e);
  assert.equal(err.status, 409);
  assert.match(err.message, /Refusing to roll back: blue failed its health check/);

  await apps.deploy('shop', { tag: '3', env: { BROKEN: 'true' } });
  assert.equal((await apps.showApp('shop')).health.blue.healthy, false);
  assert.equal(await status(apps.switchTraffic('shop', 'switch')), 409);
  assert.equal(live().image, 'shop:2');
});

// ---------- nginx safety ----------

test('a rejected nginx config leaves traffic and the conf file untouched', async () => {
  await liveOnGreenV2();
  const confBefore = fs.readFileSync(path.join(APPS_DIR, 'shop.conf'), 'utf8');
  await apps.deploy('shop', { tag: '3' });
  world.failNginxTest = true;
  assert.equal(await status(apps.switchTraffic('shop', 'switch')), 500);
  assert.equal(fs.readFileSync(path.join(APPS_DIR, 'shop.conf'), 'utf8'), confBefore);
  assert.equal((await apps.showApp('shop')).active, 'green');
  assert.equal(live().image, 'shop:2');
});

test('changing the port only applies to new deploys', async () => {
  await liveOnGreenV2();
  await apps.update('shop', { port: 9000 });
  assert.equal(world.loaded.shop.port, 8000);
  await apps.deploy('shop', { tag: '3' });
  await apps.switchTraffic('shop', 'switch');
  assert.equal(world.loaded.shop.port, 9000);
  assert.equal(world.loaded.shop.upstream, 'sb-shop-blue');
});

// ---------- multiple apps ----------

test('apps are independent and can operate concurrently', async () => {
  world.images.add('blog:1');
  await shop();
  await apps.register({ id: 'blog', image: 'blog', port: 80 });
  await Promise.all([apps.deploy('shop', { tag: '1' }), apps.deploy('blog', { tag: '1' })]);
  await Promise.all([apps.switchTraffic('shop', 'switch'), apps.switchTraffic('blog', 'switch')]);
  assert.equal(live('shop').image, 'shop:1');
  assert.equal(live('blog').image, 'blog:1');
  assert.deepEqual((await apps.listApps()).map((a) => [a.id, a.active]), [['blog', 'blue'], ['shop', 'blue']]);
});

test('a second operation on the same app gets 409', async () => {
  await shop();
  const first = apps.deploy('shop', { tag: '1' });
  assert.equal(await status(apps.deploy('shop', { tag: '2' })), 409);
  await first;
});

test('removing an app deletes its containers and conf, others keep serving', async () => {
  world.images.add('blog:1');
  await liveOnGreenV2();
  await apps.register({ id: 'blog', image: 'blog', port: 80 });
  await apps.deploy('blog', { tag: '1' });
  await apps.switchTraffic('blog', 'switch');

  await apps.remove('shop');
  assert.equal(world.containers.has('sb-shop-blue'), false);
  assert.equal(world.containers.has('sb-shop-green'), false);
  assert.equal(fs.existsSync(path.join(APPS_DIR, 'shop.conf')), false);
  assert.equal(world.loaded.shop, undefined);
  assert.equal(live('blog').image, 'blog:1');
  assert.equal(await status(apps.showApp('shop')), 404);
});

test('syncNginx rewrites confs from state and drops strays', async () => {
  await liveOnGreenV2();
  fs.writeFileSync(path.join(APPS_DIR, 'shop.conf'), 'garbage');
  fs.writeFileSync(path.join(APPS_DIR, 'ghost.conf'), 'server {}');
  await apps.syncNginx();
  assert.deepEqual(fs.readdirSync(APPS_DIR), ['shop.conf']);
  assert.equal(live().image, 'shop:2');
});

test('state written by one app does not clobber another', async () => {
  world.images.add('blog:1');
  await shop();
  await apps.register({ id: 'blog', image: 'blog', port: 80 });
  await Promise.all([apps.deploy('shop', { tag: '1' }), apps.deploy('blog', { tag: '1' })]);
  const state = store.load();
  assert.equal(state.apps.shop.sides.blue.tag, '1');
  assert.equal(state.apps.blog.sides.blue.tag, '1');
});
