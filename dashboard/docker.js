// Everything that touches Docker or Nginx. All calls go through deps.docker so tests can fake them.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { HttpError } = require('./validate');
const { containerName, renderAppConf, SIDE_PATH } = require('./nginx-conf');

const ROOT = path.resolve(__dirname, '..');
const NGINX = process.env.SWITCHBOARD_NGINX_CONTAINER || 'switchboard-nginx';
const NETWORK = process.env.SWITCHBOARD_NETWORK || 'switchboard';
const APPS_DIR = process.env.SWITCHBOARD_APPS_DIR || path.join(ROOT, 'nginx', 'switchboard', 'apps');

const run = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: ROOT, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || stdout || err.message).trim()));
      resolve(stdout.trim());
    });
  });

const deps = {
  docker: (...args) => run('docker', args),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
const docker = (...args) => deps.docker(...args);

// ---------- images and containers ----------

async function buildImage(dir, buildArgs, tags) {
  const args = ['build', '-q'];
  for (const [k, v] of Object.entries(buildArgs)) args.push('--build-arg', `${k}=${v}`);
  for (const t of tags) args.push('-t', t);
  args.push(dir);
  await docker(...args);
}

const imageExists = (ref) => docker('image', 'inspect', '--format', '{{.Id}}', ref).then(() => true, () => false);

async function ensureImage(ref) {
  if (await imageExists(ref)) return;
  try {
    await docker('pull', '-q', ref);
  } catch (err) {
    throw new HttpError(502, `Could not pull ${ref}: ${err.message}`);
  }
}

async function removeContainer(id, side) {
  try {
    await docker('rm', '-f', containerName(id, side));
  } catch (err) {
    if (!/no such container/i.test(err.message)) throw err;
  }
}

// record: { image, tag, port, env } as stored in app.sides[side]
async function startContainer(id, side, record) {
  await removeContainer(id, side);
  const args = [
    'run', '-d',
    '--name', containerName(id, side),
    '--network', NETWORK,
    '--restart', 'unless-stopped',
    '--label', `switchboard.app=${id}`,
    '--label', `switchboard.side=${side}`,
    '-e', `SWITCHBOARD_SIDE=${side}`,
  ];
  for (const [k, v] of Object.entries(record.env)) args.push('-e', `${k}=${v}`);
  args.push(`${record.image}:${record.tag}`);
  await docker(...args);
}

// The image the container was started from, or null if it does not exist.
async function runningImage(id, side) {
  try {
    const out = await docker('inspect', '--format', '{{.State.Running}} {{.Config.Image}}', containerName(id, side));
    const [running, image] = out.split(' ');
    return running === 'true' ? image : null;
  } catch {
    return null;
  }
}

// Checked from the Nginx container: it shares the network and always has busybox wget,
// which exits non-zero on connection errors and non-2xx responses.
async function checkHealth(id, side, record) {
  if (!record) return { deployed: false, healthy: false, image: null };
  const url = `http://${containerName(id, side)}:${record.port}${record.healthPath}`;
  const [image, healthy] = await Promise.all([
    runningImage(id, side),
    docker('exec', NGINX, 'wget', '-q', '-T', '2', '-O', '-', url).then(() => true, () => false),
  ]);
  return { deployed: true, healthy: healthy && image !== null, image };
}

async function waitHealthy(id, side, record, attempts = 15, delayMs = 1000) {
  let result;
  for (let i = 0; i < attempts; i++) {
    result = await checkHealth(id, side, record);
    if (result.healthy) return result;
    await deps.sleep(delayMs);
  }
  return result;
}

// ---------- nginx ----------

const confPath = (id) => path.join(APPS_DIR, `${id}.conf`);
const render = (app) => renderAppConf({ id: app.id, active: app.active, port: app.active && app.sides[app.active].port });

async function testAndReload() {
  await docker('exec', NGINX, 'nginx', '-t');
  await docker('exec', NGINX, 'nginx', '-s', 'reload');
}

// Reloads are asynchronous: poll until Nginx answers with the expected side for this app.
async function waitForSide(id, side, attempts = 20, delayMs = 250) {
  for (let i = 0; i < attempts; i++) {
    try {
      const out = await docker('exec', NGINX, 'wget', '-q', '-T', '2', '-O', '-', '--header', `Host: ${id}.localhost`, `http://127.0.0.1${SIDE_PATH}`);
      if (out === side) return true;
    } catch {}
    await deps.sleep(delayMs);
  }
  return false;
}

function restore(id, previous) {
  if (previous === null) fs.rmSync(confPath(id), { force: true });
  else fs.writeFileSync(confPath(id), previous);
}

// Write the app's conf for app.active, validate, reload and confirm. On failure the old
// conf is restored, so traffic is left exactly as it was.
async function applyConf(app) {
  fs.mkdirSync(APPS_DIR, { recursive: true });
  const file = confPath(app.id);
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  fs.writeFileSync(file, render(app));
  try {
    await testAndReload();
  } catch (err) {
    restore(app.id, previous);
    throw new HttpError(500, `Nginx rejected the config, traffic left unchanged: ${err.message}`);
  }
  if (!(await waitForSide(app.id, app.active || 'none'))) {
    restore(app.id, previous);
    await testAndReload().catch(() => {});
    throw new HttpError(500, `Nginx reloaded but did not start routing ${app.id} to ${app.active || 'nothing'}`);
  }
}

async function removeConf(id) {
  fs.rmSync(confPath(id), { force: true });
  await testAndReload();
}

// Make the conf directory match state exactly (state.json is the source of truth), then reload.
async function syncConfs(apps) {
  fs.mkdirSync(APPS_DIR, { recursive: true });
  for (const f of fs.readdirSync(APPS_DIR)) {
    if (f.endsWith('.conf') && !apps[f.slice(0, -5)]) fs.rmSync(path.join(APPS_DIR, f));
  }
  for (const app of Object.values(apps)) fs.writeFileSync(confPath(app.id), render(app));
  await testAndReload();
}

module.exports = {
  deps, ROOT, NGINX, NETWORK, APPS_DIR,
  buildImage, imageExists, ensureImage, startContainer, removeContainer, runningImage, checkHealth, waitHealthy,
  applyConf, removeConf, syncConfs,
};
