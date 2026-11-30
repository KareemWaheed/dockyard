// Compose stacks on a server come from two places:
//
//   - Manual rows (compose_stacks.auto = 0), registered in Settings: `path` is ONE compose file.
//     They work exactly as before stack detection: their containers are what
//     `<dc> -f <path> ps --all` returns, and commands use `-f <path>` only.
//   - Detected rows (auto = 1), inserted by the poll: every container no manual row claimed is
//     grouped by its `com.docker.compose.project.config_files` label (the full file list for a
//     multi-file stack). Commands use every file plus `-p <project>` from the label, so a stack
//     started with `-p` is addressed as it was started.
//
// Detected stacks are keyed by file list, not by project name: two compose files can run under
// one project name, and each container goes with the file(s) it was created from.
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
// A version-info label may only point at one of these files (the label is set by whoever
// builds the image; it must not turn "build info" into "cat any file in the container").
const VERSION_INFO_BASENAMES = ['git.properties', 'build-info.json', 'version.json'];

// "a.yml, b.yml" -> ['a.yml', 'b.yml'] as written. Only for detected file lists.
function stackFiles(stackPath) {
  return String(stackPath || '').split(',').map((f) => f.trim()).filter(Boolean);
}

// The compose files of a row: a manual row's path is one file, even if it contains a comma.
function rowFiles(row) {
  if (!row) return [];
  return row.auto ? stackFiles(row.path) : [String(row.path || '')];
}

// True for a detected stack started from several compose files.
function isMultiFile(row) {
  return rowFiles(row).length > 1;
}

// The `-p` project for a row's commands: detected rows only (manual rows run as before).
function composeProject(row) {
  return row?.auto && row.project ? row.project : null;
}

// Arguments that select a stack for `docker compose`. Manual row: `-f <path>`. Detected row:
// `-p <project>` (when known) and every compose file in order: a command with only some of a
// multi-file stack's files would recreate its containers without the others' settings.
function composeArgs(row) {
  const project = composeProject(row);
  return (project ? `-p ${shellQuote(project)} ` : '') + rowFiles(row).map((f) => `-f ${shellQuote(f)}`).join(' ');
}

// Comparable form of a detected file list: each file normalised (relative ones resolved
// against the project's working dir when it is known), joined with ','.
function normalizeStackPath(stackPath, workingDir) {
  return stackFiles(stackPath)
    .map((f) => (path.isAbsolute(f) || !workingDir ? path.normalize(f) : path.resolve(workingDir, f)))
    .join(',');
}

// Comparable form of a row's path.
function rowKey(row) {
  return row.auto ? normalizeStackPath(row.path) : path.normalize(String(row.path || '').trim());
}

const isComposeFile = (f) => path.isAbsolute(f) && /\.ya?ml$/i.test(f);

// The stack key a container carries, or null when it was not created by Compose (or by a
// Compose too old to record its files), or when a file is not an absolute .yml/.yaml path.
function stackKeyFromLabels(labels) {
  const files = labels?.[LABELS.configFiles];
  if (!files || !stackFiles(files).length) return null;
  const key = normalizeStackPath(files, labels[LABELS.workingDir]);
  return stackFiles(key).every(isComposeFile) ? key : null;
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
  if (labelPath && path.isAbsolute(labelPath) && VERSION_INFO_BASENAMES.includes(path.basename(labelPath))) {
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

// Splits the host's containers between rows.
//   containers: inspected containers ({ name, labels, ... })
//   manual: Map manual rowId -> { list: [{ name, serviceName, status, image }] } (its `compose ps`)
//           or { error } when that ps failed
// A container goes to the manual row whose ps listed it (the oldest row if several did); the
// rest are grouped by file list into detected rows. `members` maps rowId -> containers;
// `detected` maps a file list with no row yet -> containers; `standalone` has no usable file
// label. A file list that is some manual row's path is never detected: that row's ps decides.
function assignContainers(containers, rows, manual = new Map()) {
  const ordered = [...rows].sort(byId);
  const byName = new Map(containers.map((c) => [c.name, c]));
  const members = new Map();
  const claimed = new Set();
  for (const row of ordered) {
    if (row.auto) continue;
    const list = [];
    for (const item of manual.get(row.id)?.list || []) {
      if (claimed.has(item.name)) continue;
      claimed.add(item.name);
      const info = byName.get(item.name);
      // A container `ps` lists but inspect missed (it went away meanwhile): shown as on master.
      list.push(info
        ? { ...item, ...info, serviceName: item.serviceName || info.labels?.[LABELS.service] || item.name }
        : { ...item, managed: false, env: {}, labels: {} });
    }
    members.set(row.id, list);
  }

  const manualByKey = new Map();
  const autoByKey = new Map();
  for (const r of ordered) {
    const byKey = r.auto ? autoByKey : manualByKey;
    if (!byKey.has(rowKey(r))) byKey.set(rowKey(r), r);
  }

  const detected = new Map();
  const standalone = [];
  for (const c of containers) {
    if (claimed.has(c.name)) continue;
    const key = stackKeyFromLabels(c.labels);
    const manualRow = key && manualByKey.get(key);
    // The file of a manual row whose ps failed: its container is unknown this poll, not standalone.
    if (manualRow && manual.get(manualRow.id)?.error) continue;
    if (!key || manualRow) { standalone.push(c); continue; }
    const member = { ...c, serviceName: c.labels?.[LABELS.service] || c.name };
    const row = autoByKey.get(key);
    const bucket = row ? members : detected;
    const id = row ? row.id : key;
    if (!bucket.has(id)) bucket.set(id, []);
    bucket.get(id).push(member);
  }
  return { members, detected, standalone };
}

// True when a manual row's `compose ps` failed this poll. Its containers are then unknown, so
// the poll must not turn them into detected stacks.
const anyManualFailed = (manual) => [...manual.values()].some((m) => m.error);

// Inserts an `auto` row for every file list with no row (skipped on a poll where a manual
// row's ps failed) and refreshes each detected row's project from its current containers'
// label. Returns the number of rows inserted.
function syncDetectedStacks(db, serverId, containers, manual = new Map()) {
  const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(serverId);
  const { members, detected } = assignContainers(containers, rows, manual);
  const names = new Set(rows.map((r) => r.name));
  const insert = db.prepare('INSERT INTO compose_stacks (server_id, name, path, version_info_json, auto, hidden, project) VALUES (?, ?, ?, ?, 1, 0, ?)');
  const setProject = db.prepare('UPDATE compose_stacks SET project = ? WHERE id = ?');
  let inserted = 0;
  db.transaction(() => {
    for (const row of rows) {
      if (!row.auto) continue;
      const project = members.get(row.id)?.[0]?.labels?.[LABELS.project];
      if (project && project !== row.project) setProject.run(project, row.id);
    }
    if (anyManualFailed(manual)) return;
    for (const [key, list] of detected) {
      let name = defaultStackName(key);
      // Two compose files in one directory: `app/docker-compose.prod.yml` instead of `app` twice.
      if (names.has(name)) name = `${name}/${path.basename(stackFiles(key)[0])}`;
      insert.run(serverId, name, key, '{}', list[0].labels?.[LABELS.project] || null);
      names.add(name);
      inserted++;
    }
  })();
  return inserted;
}

// Groups the host's containers into stacks. Returns { stacks, standalone }.
//   - a manual row shows its `compose ps` containers, its ps error, or nothing (not started)
//   - a detected row shows the containers with its file list; with none it is left out
//   - hidden rows are left out together with their containers
//   - a file list with no row yet (not synced) shows last with its default name, except on a
//     poll where a manual row's ps failed (its containers may be among them)
//   - containers without a usable file label are standalone
function groupContainers(containers, rows, { note = () => '', manual = new Map() } = {}) {
  const { members, detected, standalone } = assignContainers(containers, rows, manual);
  const ordered = [...rows].sort(byId);
  const indexOf = new Map(ordered.map((r, i) => [r.id, i]));
  const seen = new Set();
  const entries = [];
  for (const r of ordered) {
    const k = rowKey(r);
    if (seen.has(k)) continue; // duplicate path: only the oldest row shows
    seen.add(k);
    entries.push({ row: r, list: members.get(r.id) || [], error: r.auto ? null : manual.get(r.id)?.error || null });
  }
  entries.sort((a, b) => byDisplayOrder(a.row, b.row));
  if (!anyManualFailed(manual)) {
    for (const [key, list] of detected) {
      entries.push({ row: { id: null, path: key, name: defaultStackName(key), auto: 1, hidden: 0, position: null }, list, error: null });
    }
  }

  const stacks = [];
  for (const { row, list, error } of entries) {
    if (row.hidden) continue;
    if (!list.length && row.auto) continue;
    const vi = parseVersionInfoJson(row);
    const enriched = list
      .map((c) => ({
        ...c,
        note: note(c.name),
        stackPath: row.path,
        stackName: row.name,
        hasVersionInfo: !!resolveVersionInfo(c.labels, c.serviceName, vi),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    stacks.push({
      id: row.id,
      index: row.id === null ? null : indexOf.get(row.id),
      name: row.name,
      path: row.path,
      auto: !!row.auto,
      project: row.auto ? (list[0]?.labels?.[LABELS.project] || row.project || null) : null,
      containers: enriched,
      ...(error && { error }),
    });
  }
  return {
    stacks,
    standalone: standalone.map((c) => ({ ...c, note: note(c.name), stackPath: null, stackName: null, standalone: true })),
    // rows (hidden ones too) that have containers this poll
    occupied: [...members].filter(([, list]) => list.length).map(([id]) => id),
  };
}

// Whether a container's labels carry a detected row's file list. (A manual row's members are
// what its `compose ps` lists; callers check that themselves.)
function labelsMatchDetectedRow(labels, row) {
  return !!row?.auto && stackKeyFromLabels(labels) === rowKey(row);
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
    const p = String(by.path);
    return rows.find((r) => r.path === p)
      || rows.find((r) => rowKey(r) === (r.auto ? normalizeStackPath(p) : path.normalize(p.trim())))
      || null;
  }
  if (by.index != null) return Number.isInteger(Number(by.index)) ? rows[Number(by.index)] || null : null;
  return null;
}

module.exports = {
  LABELS,
  stackFiles,
  rowFiles,
  rowKey,
  isMultiFile,
  composeProject,
  composeArgs,
  normalizeStackPath,
  stackKeyFromLabels,
  defaultStackName,
  resolveVersionInfo,
  parseVersionInfoJson,
  assignContainers,
  syncDetectedStacks,
  groupContainers,
  labelsMatchDetectedRow,
  resolveStackRef,
};
