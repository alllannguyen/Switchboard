// A fake `docker` CLI for tests: containers, local images, a registry, and an Nginx that
// loads the per-app confs from APPS_DIR on reload. Not a test file itself (the name must not match test-*.js).
const fs = require('fs');
const path = require('path');

function createFakeDocker({ appsDir, nginx = 'switchboard-nginx' }) {
  const world = {
    containers: new Map(), // name -> { image, env, labels, running }
    images: new Set(), // local image refs
    registry: new Set(), // pullable refs
    loaded: {}, // app id -> { side, upstream } as Nginx last loaded it
    failNginxTest: false,
    failRun: false,
    calls: [],
    // Health of a container; by default healthy unless BROKEN=true.
    isHealthy: (c) => c.env.BROKEN !== 'true',
  };

  function parseConfs() {
    const loaded = {};
    for (const f of fs.existsSync(appsDir) ? fs.readdirSync(appsDir) : []) {
      if (!f.endsWith('.conf')) continue;
      const text = fs.readFileSync(path.join(appsDir, f), 'utf8');
      const side = text.match(/return 200 "(\w+)";/)[1];
      const upstream = (text.match(/set \$sb_upstream http:\/\/([\w-]+):(\d+);/) || []).slice(1);
      loaded[f.slice(0, -5)] = { side, upstream: upstream[0] || null, port: upstream[1] ? Number(upstream[1]) : null };
    }
    return loaded;
  }

  function health(container, port) {
    const c = world.containers.get(container);
    if (!c || !c.running) throw new Error(`wget: bad address '${container}:${port}'`);
    if (!world.isHealthy(c)) throw new Error('wget: server returned error: HTTP/1.1 500 Internal Server Error');
    return 'ok';
  }

  async function docker(...args) {
    world.calls.push(args);
    const [cmd, ...rest] = args;

    if (cmd === 'image' && rest[0] === 'inspect') {
      if (!world.images.has(rest[rest.length - 1])) throw new Error('Error: No such image');
      return 'sha256:fake';
    }
    if (cmd === 'build') {
      if (world.failBuild) throw new Error('ERROR: failed to resolve source metadata for docker.io/library/node:22-alpine');
      const buildArgs = {};
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '-t') world.images.add(rest[++i]);
        else if (rest[i] === '--build-arg') { const [k, ...v] = rest[++i].split('='); buildArgs[k] = v.join('='); }
      }
      (world.builds ||= []).push(buildArgs);
      return 'sha256:built';
    }
    if (cmd === 'pull') {
      const ref = rest[rest.length - 1];
      if (!world.registry.has(ref)) throw new Error(`Error response from daemon: manifest for ${ref} not found`);
      world.images.add(ref);
      return ref;
    }
    if (cmd === 'rm') {
      const name = rest[rest.length - 1];
      if (!world.containers.delete(name)) throw new Error(`Error response from daemon: No such container: ${name}`);
      return name;
    }
    if (cmd === 'run') {
      if (world.failRun) throw new Error('docker: Error response from daemon: failed to start');
      const c = { env: {}, labels: {}, running: true };
      let name;
      for (let i = 1; i < rest.length - 1; i++) {
        const flag = rest[i];
        if (flag === '--name') name = rest[++i];
        else if (flag === '-e') { const [k, ...v] = rest[++i].split('='); c.env[k] = v.join('='); }
        else if (flag === '--label') { const [k, v] = rest[++i].split('='); c.labels[k] = v; }
        else if (flag === '--network' || flag === '--restart') i++;
      }
      c.image = rest[rest.length - 1];
      if (!world.images.has(c.image)) throw new Error(`Unable to find image '${c.image}' locally`);
      if (world.containers.has(name)) throw new Error(`Conflict. The container name "/${name}" is already in use`);
      world.containers.set(name, c);
      return 'containerid';
    }
    if (cmd === 'inspect') {
      const c = world.containers.get(rest[rest.length - 1]);
      if (!c) throw new Error('Error: No such object');
      return `${c.running} ${c.image}`;
    }
    if (cmd === 'exec' && rest[0] === nginx) {
      const sub = rest.slice(1);
      if (sub.join(' ') === 'nginx -t') {
        if (world.failNginxTest) throw new Error('nginx: [emerg] invalid config');
        parseConfs();
        return '';
      }
      if (sub.join(' ') === 'nginx -s reload') {
        world.loaded = parseConfs();
        return '';
      }
      if (sub[0] === 'wget') {
        const url = sub[sub.length - 1];
        const host = sub.includes('--header') ? sub[sub.indexOf('--header') + 1].replace('Host: ', '') : null;
        if (url === 'http://127.0.0.1/__switchboard/side') {
          const app = world.loaded[host.replace('.localhost', '')];
          if (!app) throw new Error('wget: server returned error: HTTP/1.1 404 Not Found');
          return app.side;
        }
        const m = url.match(/^http:\/\/([\w-]+):(\d+)\//);
        if (m) return health(m[1], m[2]);
      }
    }
    throw new Error(`fake docker: unexpected call: docker ${args.join(' ')}`);
  }

  // What a user hitting http://<id>.localhost would reach right now.
  world.serve = (id) => {
    const app = world.loaded[id];
    if (!app || !app.upstream) return null;
    const c = world.containers.get(app.upstream);
    return c && c.running ? { container: app.upstream, image: c.image, env: c.env } : null;
  };

  return { docker, world };
}

module.exports = { createFakeDocker };
