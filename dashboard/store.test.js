const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-store-'));
process.env.SWITCHBOARD_STATE_FILE = path.join(tmp, 'state.json');
const store = require('./store');

beforeEach(() => {
  for (const f of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, f));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('missing file gives an empty v2 state', () => {
  assert.deepEqual(store.load(), { version: 2, apps: {} });
});

test('save then load round-trips and leaves no temp files', () => {
  const state = { version: 2, apps: { shop: store.newApp({ id: 'shop', image: 'x', port: 1, healthPath: '/', env: {} }) } };
  store.save(state);
  assert.deepEqual(store.load(), state);
  assert.deepEqual(fs.readdirSync(tmp), ['state.json']);
});

test('old single-app state is moved aside, not migrated', () => {
  const old = { active: 'blue', envs: {}, rollback: null, history: [] };
  fs.writeFileSync(store.STATE_FILE, JSON.stringify(old));
  assert.deepEqual(store.load(), { version: 2, apps: {} });
  assert.equal(fs.existsSync(store.STATE_FILE), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.LEGACY_FILE, 'utf8')), old);
});

test('corrupt state is an error, never a silent reset', () => {
  fs.writeFileSync(store.STATE_FILE, '{"version": 2, "apps": {');
  assert.throws(() => store.load(), (e) => e.status === 500 && /not valid JSON/.test(e.message));
  assert.ok(fs.existsSync(store.STATE_FILE));
});

test('history keeps the newest 50 entries', () => {
  const app = store.newApp({ id: 'a' });
  for (let i = 0; i < 60; i++) store.log(app, 'deploy', `#${i}`);
  assert.equal(app.history.length, 50);
  assert.equal(app.history[0].detail, '#59');
});
