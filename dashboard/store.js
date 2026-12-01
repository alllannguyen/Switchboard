// Persistent dashboard state (schema version 2): { version: 2, apps: { [id]: App } }.
// See docs/plans/multi-app.md for the App shape.
const fs = require('fs');
const path = require('path');
const { HttpError } = require('./validate');

const STATE_FILE = process.env.SWITCHBOARD_STATE_FILE || path.join(__dirname, 'state.json');
const LEGACY_FILE = path.join(path.dirname(STATE_FILE), 'state.v1.json');

const emptyState = () => ({ version: 2, apps: {} });

function load() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return emptyState();
    throw err;
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    // Never silently reset: that would forget every registered app and its live side.
    throw new HttpError(500, `${STATE_FILE} is not valid JSON. Fix or delete it.`);
  }
  if (state.version !== 2) {
    // The single-app format can't be migrated: its blue/green containers don't exist under the new names.
    fs.renameSync(STATE_FILE, LEGACY_FILE);
    console.warn(`Moved old single-app state to ${LEGACY_FILE}; starting with no apps.`);
    return emptyState();
  }
  state.apps ||= {};
  return state;
}

// Write to a temp file and rename, so a crash mid-write can't leave truncated JSON behind.
function save(state) {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, STATE_FILE);
}

function newApp(fields) {
  return {
    ...fields,
    active: null,
    sides: { blue: null, green: null },
    rollback: null,
    history: [],
  };
}

function log(app, action, detail) {
  app.history.unshift({ at: new Date().toISOString(), action, detail });
  app.history = app.history.slice(0, 50);
}

module.exports = { STATE_FILE, LEGACY_FILE, load, save, newApp, log };
