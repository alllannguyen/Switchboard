const http = require('http');

const PORT = process.env.PORT || 3000;
const VERSION = process.env.APP_VERSION || '1';
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Env values are arbitrary text, so escape before putting them in HTML/CSS.
const MESSAGE = esc(process.env.APP_MESSAGE || 'Hello from Switchboard');
const COLOR = /^#[0-9a-fA-F]{6}$/.test(process.env.APP_COLOR || '') ? process.env.APP_COLOR : '#2563eb';
const VERSION_HTML = esc(VERSION);
const BROKEN = process.env.BROKEN === 'true';
// Set by Switchboard on every container it starts.
const ENV_NAME = process.env.SWITCHBOARD_SIDE || 'unknown';

const page = () => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Demo App v${VERSION_HTML}</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center;
           font-family: system-ui, sans-serif; background: ${COLOR}; color: #fff; }
    main { text-align: center; }
    h1 { font-size: 6rem; margin: 0; }
  </style>
</head>
<body>
  <main>
    <h1>v${VERSION_HTML}</h1>
    <p>${MESSAGE}</p>
    <p><small>served by ${ENV_NAME}</small></p>
  </main>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    const status = BROKEN ? 500 : 200;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: BROKEN ? 'unhealthy' : 'ok', version: VERSION, env: ENV_NAME }));
    return;
  }
  if (BROKEN) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal Server Error');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page());
});

server.listen(PORT, () => console.log(`demo-app v${VERSION} listening on ${PORT}`));
