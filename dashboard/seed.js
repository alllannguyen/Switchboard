// Example images and the default app, set up on dashboard startup (disable with SWITCHBOARD_SEED=0).
//
// v1 and v2 are built from demo-app/ under two kinds of names:
// - switchboard-demo:1 and :2, the two tags the default app "demo" deploys to blue and green
//   (both sides of one app must run tags of the same image)
// - switchboard-sample-v1:latest and switchboard-sample-v2:latest, standalone images you can
//   register as apps of their own
const path = require('path');
const apps = require('./apps');
const store = require('./store');
const dockerOps = require('./docker');

const DEMO_DIR = path.join(dockerOps.ROOT, 'demo-app');

const RELEASES = [
  { version: '1', color: '#2563eb', message: 'The original release', tags: ['switchboard-demo:1', 'switchboard-sample-v1:latest'] },
  { version: '2', color: '#16a34a', message: 'The new release', tags: ['switchboard-demo:2', 'switchboard-sample-v2:latest'] },
];

// Shown in the UI's register form so either sample can be registered with one click.
const SAMPLE_APPS = [
  { id: 'sample-v1', image: 'switchboard-sample-v1', port: 3000, healthPath: '/health', tag: 'latest', description: 'v1, blue page: "The original release"' },
  { id: 'sample-v2', image: 'switchboard-sample-v2', port: 3000, healthPath: '/health', tag: 'latest', description: 'v2, green page: "The new release"' },
];

const DEFAULT_APP = { id: 'demo', image: 'switchboard-demo', port: 3000, healthPath: '/health' };

// Rebuild every start so the images always match demo-app/ (the build cache makes this fast).
// If a build fails (e.g. offline and node:22-alpine not cached) but the images exist, keep them.
async function buildSampleImages(log = console) {
  for (const r of RELEASES) {
    try {
      await dockerOps.buildImage(DEMO_DIR, { VERSION: r.version, COLOR: r.color, MESSAGE: r.message }, r.tags);
    } catch (err) {
      const present = await Promise.all(r.tags.map(dockerOps.imageExists));
      if (!present.every(Boolean)) throw new Error(`Could not build the v${r.version} demo image: ${err.message}`);
      log.warn(`Could not rebuild the v${r.version} demo image, using the existing one: ${err.message}`);
    }
  }
}

// Recreate the default app if it is missing: v1 live on blue, v2 deployed and idle on green.
// An existing "demo" app is left exactly as the user has it.
async function ensureDefaultApp() {
  if (store.load().apps[DEFAULT_APP.id]) return false;
  const id = DEFAULT_APP.id;
  await apps.register(DEFAULT_APP);
  const v1 = await apps.deploy(id, { tag: '1' });
  if (!v1.health.healthy) throw new Error('v1 of the default app did not become healthy');
  await apps.switchTraffic(id, 'switch');
  const v2 = await apps.deploy(id, { tag: '2' });
  if (!v2.health.healthy) throw new Error('v2 of the default app did not become healthy');
  return true;
}

async function run(log = console) {
  await buildSampleImages(log);
  return ensureDefaultApp();
}

module.exports = { RELEASES, SAMPLE_APPS, DEFAULT_APP, buildSampleImages, ensureDefaultApp, run };
