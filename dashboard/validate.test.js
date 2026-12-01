const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isImage, validateApp, validatePatch, validateDeploy } = require('./validate');

const app = { id: 'shop', image: 'ghcr.io/me/shop', port: 8000, healthPath: '/healthz' };
const rejects = (fn, re) => assert.throws(fn, (e) => e.status === 400 && re.test(e.message));

test('accepts common image references', () => {
  for (const s of ['nginx', 'traefik/whoami', 'ghcr.io/me/shop', 'localhost:5000/a/b', 'registry.example.com:443/team/app-x', 'my_org/app__name', 'switchboard-demo']) {
    assert.ok(isImage(s), s);
  }
});

test('rejects tags, digests, uppercase and junk in image references', () => {
  for (const s of ['nginx:1.27', 'nginx@sha256:abc', 'Shop', 'a//b', '-a', 'a/', '', 'a b', 'a;rm -rf /', 'me/shop:latest']) {
    assert.equal(isImage(s), false, s);
  }
});

test('validateApp normalises and defaults', () => {
  assert.deepEqual(validateApp({ ...app, port: '8000', healthPath: undefined, env: { A: 1, B: 'x y "$z"' } }), {
    id: 'shop', image: 'ghcr.io/me/shop', port: 8000, healthPath: '/health', env: { A: '1', B: 'x y "$z"' },
  });
});

test('validateApp rejects bad fields', () => {
  rejects(() => validateApp({ ...app, id: 'Shop' }), /id/);
  rejects(() => validateApp({ ...app, id: '1shop' }), /id/);
  rejects(() => validateApp({ ...app, id: 'a'.repeat(32) }), /id/);
  rejects(() => validateApp({ ...app, port: 0 }), /port/);
  rejects(() => validateApp({ ...app, port: 70000 }), /port/);
  rejects(() => validateApp({ ...app, port: 80.5 }), /port/);
  rejects(() => validateApp({ ...app, healthPath: 'health' }), /healthPath/);
  rejects(() => validateApp({ ...app, healthPath: '/a b' }), /healthPath/);
  rejects(() => validateApp({ ...app, env: ['A=1'] }), /env/);
  rejects(() => validateApp({ ...app, env: { '1A': 'x' } }), /invalid/);
  rejects(() => validateApp({ ...app, env: { SWITCHBOARD_SIDE: 'x' } }), /reserved/);
  rejects(() => validateApp({ ...app, env: { A: { nested: 1 } } }), /must be a string/);
  rejects(() => validateApp({ ...app, env: { A: 'x\0y' } }), /NUL/);
});

test('validatePatch only accepts known, changeable fields', () => {
  assert.deepEqual(validatePatch({ port: 9000 }), { port: 9000 });
  rejects(() => validatePatch({}), /nothing to update/);
  rejects(() => validatePatch({ id: 'other' }), /cannot be changed/);
});

test('validateDeploy checks the tag', () => {
  assert.deepEqual(validateDeploy({ tag: '1.4.0-rc_1' }), { tag: '1.4.0-rc_1', env: {} });
  rejects(() => validateDeploy({ tag: '' }), /tag/);
  rejects(() => validateDeploy({ tag: '-x' }), /tag/);
  rejects(() => validateDeploy({ tag: 'a:b' }), /tag/);
  rejects(() => validateDeploy({}), /tag/);
});
