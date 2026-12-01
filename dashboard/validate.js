// Pure input validation for the app API. Every value that reaches docker or nginx passes through here.

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const bad = (message) => new HttpError(400, message);

const ID = /^[a-z][a-z0-9-]{0,30}$/;
const TAG = /^\w[\w.-]{0,127}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IMAGE_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const REGISTRY = /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/;
const HEALTH_PATH = /^\/[\x21-\x7e]{0,200}$/;

// An image reference without tag or digest: [registry[:port]/]name[/name...]
function isImage(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length > 255) return false;
  const parts = s.split('/');
  const first = parts[0];
  if (parts.length > 1 && REGISTRY.test(first) && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    parts.shift();
  }
  return parts.every((p) => IMAGE_COMPONENT.test(p));
}

function id(v) {
  if (typeof v !== 'string' || !ID.test(v)) throw bad('id must be 1-31 chars: lowercase letters, digits and -, starting with a letter');
  return v;
}

function image(v) {
  if (!isImage(v)) throw bad('image must be a lowercase image name without a tag, e.g. ghcr.io/me/shop');
  return v;
}

function port(v) {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw bad('port must be an integer from 1 to 65535');
  return n;
}

function healthPath(v) {
  if (typeof v !== 'string' || !HEALTH_PATH.test(v)) throw bad('healthPath must start with / and contain no spaces');
  return v;
}

function tag(v) {
  if (typeof v !== 'string' || !TAG.test(v)) throw bad('tag must be 1-128 chars: letters, digits, _ . - (not starting with . or -)');
  return v;
}

// Values go to `docker run -e` through execFile, never a shell, so any text is safe.
function env(v) {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw bad('env must be an object of KEY: "value" pairs');
  const keys = Object.keys(v);
  if (keys.length > 100) throw bad('env can have at most 100 variables');
  const out = {};
  for (const k of keys) {
    if (!ENV_KEY.test(k)) throw bad(`env key "${k}" is invalid: use letters, digits and _, not starting with a digit`);
    if (k.startsWith('SWITCHBOARD_')) throw bad(`env key "${k}" is reserved for Switchboard`);
    const val = v[k];
    if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') throw bad(`env value for ${k} must be a string`);
    const s = String(val);
    if (s.length > 4096 || s.includes('\0')) throw bad(`env value for ${k} is too long or contains a NUL byte`);
    out[k] = s;
  }
  return out;
}

const validateApp = (b = {}) => ({
  id: id(b.id),
  image: image(b.image),
  port: port(b.port),
  healthPath: healthPath(b.healthPath ?? '/health'),
  env: env(b.env),
});

function validatePatch(b = {}) {
  const out = {};
  if (b.id !== undefined) throw bad('id cannot be changed');
  if (b.image !== undefined) out.image = image(b.image);
  if (b.port !== undefined) out.port = port(b.port);
  if (b.healthPath !== undefined) out.healthPath = healthPath(b.healthPath);
  if (b.env !== undefined) out.env = env(b.env);
  if (Object.keys(out).length === 0) throw bad('nothing to update: send image, port, healthPath or env');
  return out;
}

const validateDeploy = (b = {}) => ({ tag: tag(b.tag), env: env(b.env) });

module.exports = { HttpError, isImage, validateId: id, validateApp, validatePatch, validateDeploy };
