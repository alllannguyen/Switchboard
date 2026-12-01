// HTTP API and static UI for Switchboard. Operations live in apps.js.
const http = require('http');
const fs = require('fs');
const path = require('path');
const apps = require('./apps');
const dockerOps = require('./docker');
const seed = require('./seed');
const { HttpError } = require('./validate');

const PORT = process.env.PORT || 9000;

// Nginx's published host port (set via SWITCHBOARD_HTTP_PORT in compose), read from Docker itself.
async function info() {
  try {
    const out = await dockerOps.deps.docker('port', dockerOps.NGINX, '80');
    const m = out.match(/:(\d+)\s*$/m);
    return { nginxRunning: true, httpPort: m ? Number(m[1]) : null };
  } catch {
    return { nginxRunning: false, httpPort: null };
  }
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 100_000) {
        reject(new HttpError(413, 'Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
  });

const ID = '([^/]+)';
const routes = [
  ['GET', '/api/info', () => info()],
  ['GET', '/api/samples', () => seed.SAMPLE_APPS],
  ['GET', '/api/apps', () => apps.listApps()],
  ['POST', '/api/apps', async (req) => apps.register(await readBody(req))],
  ['GET', `/api/apps/${ID}`, (req, id) => apps.showApp(id)],
  ['PATCH', `/api/apps/${ID}`, async (req, id) => apps.update(id, await readBody(req))],
  ['DELETE', `/api/apps/${ID}`, (req, id) => apps.remove(id)],
  ['POST', `/api/apps/${ID}/deploy`, async (req, id) => apps.deploy(id, await readBody(req))],
  ['POST', `/api/apps/${ID}/switch`, (req, id) => apps.switchTraffic(id, 'switch')],
  ['POST', `/api/apps/${ID}/rollback`, (req, id) => apps.switchTraffic(id, 'rollback')],
].map(([method, pattern, handler]) => ({ method, re: new RegExp(`^${pattern}$`), handler }));

// The API can start arbitrary containers, so block cross-site requests: a foreign page could
// otherwise POST a text/plain "simple request" that skips CORS preflight.
function checkCsrf(req) {
  if (req.method === 'GET') return;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) throw new HttpError(403, 'Cross-origin requests are not allowed');
  if ((req.method === 'POST' || req.method === 'PATCH') && !/^application\/json\b/.test(req.headers['content-type'] || '')) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
}

const server = http.createServer(async (req, res) => {
  const send = (status, type, body) => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(body);
  };
  const sendJson = (status, obj) => send(status, 'application/json', JSON.stringify(obj));

  try {
    const url = req.url.split('?')[0];
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      return send(200, 'text/html; charset=utf-8', fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    let pathMatched = false;
    for (const r of routes) {
      const m = url.match(r.re);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== req.method) continue;
      checkCsrf(req);
      return sendJson(200, await r.handler(req, ...m.slice(1).map(decodeURIComponent)));
    }
    sendJson(pathMatched ? 405 : 404, { error: pathMatched ? 'Method not allowed' : 'Not found' });
  } catch (err) {
    if (!err.status) console.error(err);
    sendJson(err.status || 500, { error: err.message });
  }
});

// Sync Nginx from state (waiting for Nginx if the stack isn't up yet), then set up the
// example images and the default "demo" app.
async function startup() {
  for (let warned = false; ; ) {
    try {
      await apps.syncNginx();
      break;
    } catch (err) {
      if (!warned) console.warn(`Waiting for Nginx; start it with: docker compose up -d (${err.message})`);
      warned = true;
      await dockerOps.deps.sleep(5000);
    }
  }
  console.log('Nginx config synced from state');
  if (process.env.SWITCHBOARD_SEED === '0') return;
  try {
    console.log('Building the v1/v2 example images...');
    const created = await seed.run();
    console.log(created ? 'Created the default app "demo": v1 live on blue, v2 ready on green' : 'Example images ready; default app "demo" already exists');
  } catch (err) {
    console.error(`Could not set up the example images or default app: ${err.message}`);
  }
}

if (require.main === module) {
  startup();
  server.listen(PORT, '127.0.0.1', () => console.log(`switchboard dashboard on http://localhost:${PORT}`));
}

module.exports = { server };
