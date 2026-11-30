// Compose stacks are detected from the labels Docker Compose puts on every container it
// creates, so a stack shows up on the dashboard without being registered first.
//
// A stack is keyed by its compose file path(s) (`com.docker.compose.project.config_files`),
// not by its project name: two compose files can run under one project name, and each
// container belongs to the file(s) it was created from. Rows in `compose_stacks` with the
// same path override the detected stack (display name, version info, order, hidden).
const path = require('path').posix;
const { shellQuote } = require('./shell');

const LABELS = {
  configFiles: 'com.docker.compose.project.config_files',
  workingDir: 'com.docker.compose.project.working_dir',
  project: 'com.docker.compose.project',
  service: 'com.docker.compose.service',
  versionInfoPath: 'com.dockyard.version-info.path',
  versionInfoFormat: 'com.dockyard.version-info.format',
};

const VERSION_INFO_FORMATS = ['json', 'properties'];

// "a.yml, b.yml" -> ['a.yml', 'b.yml'] as written (used to build commands).
function stackFiles(stackPath) {
  return String(stackPath || '').split(',').map((f) => f.trim()).filter(Boolean);
}

function isMultiFile(stackPath) {
  return stackFiles(stackPath).length > 1;
}

// The `-f` flags for a stack: every compose file, in order. Running a command with only some
// of a multi-file stack's files would recreate its containers without the others' settings.
function composeFileFlags(stackPath) {
  const files = stackFiles(stackPath);
  return (files.length ? files : [stackPath]).map((f) => `-f ${shellQuote(f)}`).join(' ');
}

// Comparable form of a stack path: each file normalised (relative ones resolved against the
// project's working dir when it is known), joined with ','.
function normalizeStackPath(stackPath, workingDir) {
  return stackFiles(stackPath)
    .map((f) => (path.isAbsolute(f) || !workingDir ? path.normalize(f) : path.resolve(workingDir, f)))
    .join(',');
}

// The stack key a container carries, or null when it was not created by Compose (or by a
// Compose too old to record its files).
function stackKeyFromLabels(labels) {
  const files = labels?.[LABELS.configFiles];
  if (!files || !stackFiles(files).length) return null;
  return normalizeStackPath(files, labels[LABELS.workingDir]);
}

// Default display name: the directory of the (first) compose file, e.g. `beta` for
// /home/ec2-user/stacks/beta/docker-compose.yml.
function defaultStackName(stackPath) {
  const first = stackFiles(stackPath)[0] || '';
  return path.basename(path.dirname(first)) || path.basename(first) || first;
}

// Where a container keeps its build metadata. Labels on the container win
// (`com.dockyard.version-info.path` + `.format`), then the stack row's version_info_json.
// Returns { path, format, source } or null.
function resolveVersionInfo(labels, serviceName, stackVersionInfo) {
  const labelPath = labels?.[LABELS.versionInfoPath];
  if (labelPath) {
    const fmt = labels[LABELS.versionInfoFormat];
    const format = fmt
      ? (VERSION_INFO_FORMATS.includes(fmt) ? fmt : null)
      : (labelPath.endsWith('.json') ? 'json' : 'properties');
    if (format) return { path: labelPath, format, source: 'label' };
  }
  const cfg = stackVersionInfo?.[serviceName];
  if (cfg?.path) return { path: cfg.path, format: cfg.format === 'json' ? 'json' : 'properties', source: 'stack' };
  return null;
}

function parseVersionInfoJson(row) {
  try { return JSON.parse(row?.version_info_json || '{}') || {}; } catch { return {}; }
}

const byId = (a, b) => a.id - b.id;
// Settings order first (rows saved from Settings have a position), then creation order.
const byDisplayOrder = (a, b) => {
  const pa = a.position ?? Number.MAX_SAFE_INTEGER;
  const pb = b.position ?? Number.MAX_SAFE_INTEGER;
  return pa - pb || a.id - b.id;
};

// Detected stacks: Map key -> { path, project }.
function detectStacks(containers) {
  const found = new Map();
  for (const c of containers) {
    const key = stackKeyFromLabels(c.labels);
    if (key && !found.has(key)) found.set(key, { path: key, project: c.labels[LABELS.project] || '' });
  }
  return found;
}

// Groups inspected containers ({ name, labels, ... }) into stacks using the server's
// compose_stacks rows. Returns { stacks, standalone }.
//   - one stack per compose file list; rows with the same path give its name / order / version info
//   - a row whose path has no containers still shows (a stack not started yet), unless it
//     was inserted by detection (auto) — then the project is gone and it is left out
//   - hidden rows are left out together with their containers
//   - containers without compose labels are standalone
function groupContainers(containers, rows, { note = () => '' } = {}) {
  const ordered = [...rows].sort(byId);
  const indexOf = new Map(ordered.map((r, i) => [r.id, i]));
  const rowByKey = new Map();
  for (const r of ordered) {
    const key = normalizeStackPath(r.path);
    if (!rowByKey.has(key)) rowByKey.set(key, r); // duplicate paths: the oldest row wins
  }

  const members = new Map(); // key -> containers
  const standalone = [];
  for (const c of containers) {
    const key = stackKeyFromLabels(c.labels);
    if (!key) {
      standalone.push({ ...c, note: note(c.name), stackPath: null, stackName: null, standalone: true });
      continue;
    }
    if (!members.has(key)) members.set(key, []);
    members.get(key).push(c);
  }

  // A detected path with no row (not synced yet) still shows, with its default name.
  const entries = [...rowByKey.entries()].map(([key, row]) => ({ key, row }));
  for (const key of members.keys()) {
    if (!rowByKey.has(key)) entries.push({ key, row: { id: null, path: key, name: defaultStackName(key), auto: 1, hidden: 0, position: null } });
  }
  entries.sort((a, b) => (a.row.id === null) - (b.row.id === null) || (a.row.id === null ? 0 : byDisplayOrder(a.row, b.row)));

  const stacks = [];
  for (const { key, row } of entries) {
    if (row.hidden) continue;
    const list = members.get(key) || [];
    if (!list.length && row.auto) continue;
    const vi = parseVersionInfoJson(row);
    const enriched = list
      .map((c) => {
        const serviceName = c.labels?.[LABELS.service] || c.name;
        return {
          ...c,
          serviceName,
          note: note(c.name),
          stackPath: row.path,
          stackName: row.name,
          hasVersionInfo: !!resolveVersionInfo(c.labels, serviceName, vi),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    stacks.push({
      id: row.id,
      index: row.id === null ? null : indexOf.get(row.id),
      name: row.name,
      path: row.path,
      auto: !!row.auto,
      project: list[0]?.labels?.[LABELS.project] || null,
      containers: enriched,
    });
  }
  return { stacks, standalone };
}

// Inserts an `auto` compose_stacks row for every detected compose file that has none, so
// action routes (which only accept a registered path) and Settings work for it. Returns the
// number of rows inserted.
function syncDetectedStacks(db, serverId, containers) {
  const detected = detectStacks(containers);
  if (!detected.size) return 0;
  const rows = db.prepare('SELECT id, name, path FROM compose_stacks WHERE server_id = ?').all(serverId);
  const known = new Set(rows.map((r) => normalizeStackPath(r.path)));
  const names = new Set(rows.map((r) => r.name));
  const insert = db.prepare('INSERT INTO compose_stacks (server_id, name, path, version_info_json, auto, hidden) VALUES (?, ?, ?, ?, 1, 0)');
  let inserted = 0;
  db.transaction(() => {
    for (const { path: key } of detected.values()) {
      if (known.has(key)) continue;
      let name = defaultStackName(key);
      // Two compose files in one directory: `app/docker-compose.prod.yml` instead of `app` twice.
      if (names.has(name)) name = `${name}/${path.basename(stackFiles(key)[0])}`;
      insert.run(serverId, name, key, '{}');
      known.add(key);
      names.add(name);
      inserted++;
    }
  })();
  return inserted;
}

// Finds a server's stack row by id, path or index. `ref` is either an object
// ({ id } | { path } | { index }) or a URL parameter: `id:12`, an absolute path, or a plain
// number, which is an index into the server's rows in id order (what add-service has always
// used). Returns the row or null.
function resolveStackRef(db, serverId, ref) {
  const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(serverId);
  let by = ref;
  if (typeof ref === 'number') by = { index: ref };
  else if (typeof ref === 'string') {
    const s = ref.trim();
    if (/^id:\d+$/.test(s)) by = { id: Number(s.slice(3)) };
    else if (/^\d+$/.test(s)) by = { index: Number(s) };
    else by = { path: s };
  }
  if (!by || typeof by !== 'object') return null;
  if (by.id != null) return rows.find((r) => r.id === Number(by.id)) || null;
  if (by.path != null) {
    const key = normalizeStackPath(by.path);
    return rows.find((r) => r.path === by.path) || rows.find((r) => normalizeStackPath(r.path) === key) || null;
  }
  if (by.index != null) return Number.isInteger(Number(by.index)) ? rows[Number(by.index)] || null : null;
  return null;
}

module.exports = {
  LABELS,
  stackFiles,
  isMultiFile,
  composeFileFlags,
  normalizeStackPath,
  stackKeyFromLabels,
  defaultStackName,
  resolveVersionInfo,
  parseVersionInfoJson,
  detectStacks,
  groupContainers,
  syncDetectedStacks,
  resolveStackRef,
};
