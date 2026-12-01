const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-seed-'));
const APPS_DIR = path.join(tmp, 'apps');
process.env.SWITCHBOARD_STATE_FILE = path.join(tmp, 'state.json');
process.env.SWITCHBOARD_APPS_DIR = APPS_DIR;

const { createFakeDocker } = require('./fake-docker');
const dockerOps = require('./docker');
const apps = require('./apps');
const seed = require('./seed');

let world;
const quiet = { warn: () => {} };
beforeEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp);
  const fake = createFakeDocker({ appsDir: APPS_DIR });
  world = fake.world;
  dockerOps.deps.docker = fake.docker;
  dockerOps.deps.sleep = async () => {};
  apps.locks.clear();
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('builds v1 and v2 under the demo tags and the standalone sample names', async () => {
  await seed.buildSampleImages(quiet);
  for (const ref of ['switchboard-demo:1', 'switchboard-demo:2', 'switchboard-sample-v1:latest', 'switchboard-sample-v2:latest']) {
    assert.ok(world.images.has(ref), ref);
  }
  assert.deepEqual(world.builds.map((b) => b.VERSION), ['1', '2']);
  assert.notEqual(world.builds[0].COLOR, world.builds[1].COLOR);
});

test('default app starts with v1 live on blue and v2 ready on green', async () => {
  assert.equal(await seed.run(quiet), true);
  const demo = await apps.showApp('demo');
  assert.equal(demo.active, 'blue');
  assert.equal(demo.sides.blue.tag, '1');
  assert.equal(demo.sides.green.tag, '2');
  assert.equal(demo.health.green.healthy, true);
  assert.equal(world.serve('demo').image, 'switchboard-demo:1');
  // Ready to switch, and rollback works after that.
  await apps.switchTraffic('demo', 'switch');
  assert.equal(world.serve('demo').image, 'switchboard-demo:2');
  await apps.switchTraffic('demo', 'rollback');
  assert.equal(world.serve('demo').image, 'switchboard-demo:1');
});

test('an existing demo app is left alone', async () => {
  await seed.run(quiet);
  await apps.switchTraffic('demo', 'switch');
  assert.equal(await seed.run(quiet), false);
  assert.equal((await apps.showApp('demo')).active, 'green');
});

test('the default app comes back after being removed', async () => {
  await seed.run(quiet);
  await apps.remove('demo');
  assert.equal(await seed.run(quiet), true);
  assert.equal((await apps.showApp('demo')).active, 'blue');
});

test('both samples can be registered and deployed as their own apps', async () => {
  await seed.buildSampleImages(quiet);
  for (const s of seed.SAMPLE_APPS) {
    await apps.register(s);
    assert.equal((await apps.deploy(s.id, { tag: s.tag })).health.healthy, true);
    await apps.switchTraffic(s.id, 'switch');
  }
  assert.equal(world.serve('sample-v1').image, 'switchboard-sample-v1:latest');
  assert.equal(world.serve('sample-v2').image, 'switchboard-sample-v2:latest');
});

test('a failed rebuild falls back to existing images, but fails if they are missing', async () => {
  world.failBuild = true;
  await assert.rejects(seed.buildSampleImages(quiet), /Could not build the v1 demo image/);
  for (const ref of ['switchboard-demo:1', 'switchboard-demo:2', 'switchboard-sample-v1:latest', 'switchboard-sample-v2:latest']) world.images.add(ref);
  const warnings = [];
  await seed.buildSampleImages({ warn: (m) => warnings.push(m) });
  assert.equal(warnings.length, 2);
});
