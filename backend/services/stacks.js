// Compose stacks on a server come from two places:
//
//   - Manual rows (compose_stacks.auto = 0), registered in Settings: `path` is ONE compose file.
//     They work exactly as before stack detection: their containers are what
//     `<dc> -f <path> ps --all` returns, and commands use `-f <path>` only.
//   - Detected rows (auto = 1), inserted by the poll: every container no manual row claimed is
//     grouped by its compose file list (`com.docker.compose.project.config_files`, the full list
//     for a multi-file stack) and its project (`com.docker.compose.project`). Commands use every
//     file plus `-p <project>`, so a stack started with `-p` is addressed as it was started.
//
// Detected stacks are keyed by file list AND project: two compose files can run under one
// project name (two stacks), and one file can run as two projects (two stacks too).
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

// Comparable form of a row's compose file(s).
function filesKey(row) {
  return row.auto ? normalizeStackPath(row.path) : path.normalize(String(row.path || '').trim());
}

// What makes a row unique: a manual row's file; a detected row's files and project.
function rowKey(row) {
  return row.auto ? `${filesKey(row)}\n${row.project || ''}` : filesKey(row);
}

const isComposeFile = (f) => path.isAbsolute(f) && /\.ya?ml$/i.test(f);

// The file list a container carries, or null when it was not created by Compose (or by a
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
//           or { error, exitCode } when that ps failed
// Each manual row gets its full ps list (a container two manual rows list shows under both, as
// on master). The other containers are grouped by (file list, project) into detected rows:
// `members` maps rowId -> containers; `detected` maps a group with no row yet ->
// { files, project, list }; `standalone` has no usable file label. A container whose file list
// is a manual row's path is never detected: standalone if that row's ps did not list it, left
// out if that ps failed (it may be one of its containers).
function assignContainers(containers, rows, manual = new Map()) {
  const ordered = [...rows].sort(byId);
  const byName = new Map(containers.map((c) => [c.name, c]));
  const members = new Map();
  const claimed = new Set();
  for (const row of ordered) {
    if (row.auto) continue;
    const list = (manual.get(row.id)?.list || []).map((item) => {
      claimed.add(item.name);
      const info = byName.get(item.name);
      // A container `ps` lists but inspect missed (it went away meanwhile): shown as on master.
      return info
        ? { ...item, ...info, serviceName: item.serviceName || info.labels?.[LABELS.service] || item.name }
        : { ...item, managed: false, env: {}, labels: {} };
    });
    members.set(row.id, list);
  }

  const manualByFiles = new Map();
  const autoByFiles = new Map(); // files -> detected rows, oldest first
  for (const r of ordered) {
    const k = filesKey(r);
    if (!r.auto) { if (!manualByFiles.has(k)) manualByFiles.set(k, r); continue; }
    if (!autoByFiles.has(k)) autoByFiles.set(k, []);
    autoByFiles.get(k).push(r);
  }
  // The detected row for a (files, project): the one with that project, else a row whose
  // project is not recorded yet (it takes the first project seen).
  const taken = new Set();
  const chosen = new Map(); // `${files}\n${project}` -> row (or null), decided once per group
  const autoRowFor = (files, project) => {
    const key = `${files}\n${project}`;
    if (!chosen.has(key)) {
      const candidates = autoByFiles.get(files) || [];
      const row = candidates.find((r) => r.project === project)
        || candidates.find((r) => !r.project && !taken.has(r.id))
        || null;
      if (row) taken.add(row.id);
      chosen.set(key, row);
    }
    return chosen.get(key);
  };

  const detected = new Map();
  const standalone = [];
  for (const c of containers) {
    if (claimed.has(c.name)) continue;
    const files = stackKeyFromLabels(c.labels);
    if (!files) { standalone.push(c); continue; }
    const manualRow = manualByFiles.get(files);
    if (manualRow) {
      if (!manual.get(manualRow.id)?.error) standalone.push(c);
      continue;
    }
    const project = c.labels?.[LABELS.project] || '';
    const member = { ...c, serviceName: c.labels?.[LABELS.service] || c.name };
    const row = autoRowFor(files, project);
    if (row) {
      if (!members.has(row.id)) members.set(row.id, []);
      members.get(row.id).push(member);
      continue;
    }
    const key = `${files}\n${project}`;
    if (!detected.has(key)) detected.set(key, { files, project, list: [] });
    detected.get(key).list.push(member);
  }
  return { members, detected, standalone };
}

// Detected groups that may be containers of a manual row whose ps failed with an exit code
// (a real failure, e.g. its file was deleted; a lost channel or timeout does not count) and is
// not hidden: same directory as that row's file, by first file or working dir. No detected row
// is inserted for them on that poll.
function gatedByFailedManual(group, rows, manual) {
  const dirs = rows
    .filter((r) => !r.auto && !r.hidden && manual.get(r.id)?.error && manual.get(r.id).exitCode != null)
    .map((r) => path.dirname(filesKey(r)));
  if (!dirs.length) return false;
  const first = stackFiles(group.files)[0];
  const wd = group.list[0]?.labels?.[LABELS.workingDir];
  return dirs.some((d) => path.dirname(first) === d || (wd && path.normalize(wd) === d));
}

// Name for a new detected row: its directory; `<dir> (<project>)` when that file list already
// has a stack under another project; `<dir>/<file>` when another file in that directory has it.
function detectedName(files, project, rows, names) {
  const base = defaultStackName(files);
  const sameFiles = rows.some((r) => r.auto && filesKey(r) === files);
  const candidates = sameFiles
    ? [`${base} (${project})`]
    : [base, `${base}/${path.basename(stackFiles(files)[0])}`, `${base} (${project})`];
  const free = candidates.find((n) => !names.has(n));
  if (free) return free;
  let i = 2;
  while (names.has(`${candidates.at(-1)} ${i}`)) i++;
  return `${candidates.at(-1)} ${i}`;
}

// Inserts a detected row for every group with no row (except groups that may belong to a
// failed manual row) and records the project of detected rows that had none. Returns the
// number of rows inserted.
function syncDetectedStacks(db, serverId, containers, manual = new Map()) {
  const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(serverId);
  const { members, detected } = assignContainers(containers, rows, manual);
  const names = new Set(rows.map((r) => r.name));
  const insert = db.prepare('INSERT INTO compose_stacks (server_id, name, path, version_info_json, auto, hidden, project) VALUES (?, ?, ?, ?, 1, 0, ?)');
  const setProject = db.prepare('UPDATE compose_stacks SET project = ? WHERE id = ?');
  const all = [...rows];
  let inserted = 0;
  db.transaction(() => {
    for (const row of rows) {
      if (!row.auto || row.project) continue;
      const project = members.get(row.id)?.[0]?.labels?.[LABELS.project];
      if (project) setProject.run(project, row.id);
    }
    for (const group of detected.values()) {
      if (gatedByFailedManual(group, rows, manual)) continue;
      const name = detectedName(group.files, group.project, all, names);
      insert.run(serverId, name, group.files, '{}', group.project || null);
      all.push({ auto: 1, path: group.files, project: group.project });
      names.add(name);
      inserted++;
    }
  })();
  return inserted;
}

// Groups the host's containers into stacks. Returns { stacks, standalone, occupied }.
//   - a manual row shows its `compose ps` containers, its ps error, or nothing (not started);
//     with two manual rows for one file the oldest shows
//   - a detected row shows the containers of its files and project; with none it is left out
//   - hidden rows are left out together with their containers
//   - a group with no row yet shows last, with its default name (actions need its row, which
//     the next poll inserts)
//   - containers without a usable file label are standalone
function groupContainers(containers, rows, { note = () => '', manual = new Map() } = {}) {
  const { members, detected, standalone } = assignContainers(containers, rows, manual);
  const ordered = [...rows].sort(byId);
  const indexOf = new Map(ordered.map((r, i) => [r.id, i]));
  const seen = new Set();
  const entries = [];
  for (const r of ordered) {
    const k = rowKey(r);
    if (seen.has(k)) continue; // duplicate: only the oldest row shows
    seen.add(k);
    const m = r.auto ? null : manual.get(r.id);
    entries.push({ row: r, list: members.get(r.id) || [], error: m?.error || null });
  }
  entries.sort((a, b) => byDisplayOrder(a.row, b.row));
  const groups = [...detected.values()];
  for (const g of groups) {
    const ambiguous = groups.some((o) => o !== g && o.files === g.files) || ordered.some((r) => r.auto && filesKey(r) === g.files);
    const name = defaultStackName(g.files) + (ambiguous && g.project ? ` (${g.project})` : '');
    entries.push({ row: { id: null, path: g.files, name, auto: 1, hidden: 0, position: null, project: g.project }, list: g.list, error: null });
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
        stackId: row.id,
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
      project: row.auto ? (row.project || list[0]?.labels?.[LABELS.project] || null) : null,
      containers: enriched,
      ...(error && { error }),
    });
  }
  return {
    stacks,
    standalone: standalone.map((c) => ({ ...c, note: note(c.name), stackId: null, stackPath: null, stackName: null, standalone: true })),
    // rows (hidden ones too) that have containers this poll
    occupied: [...members].filter(([, list]) => list.length).map(([id]) => id),
  };
}

// Whether a container's labels carry a detected row's file list and project (both must match).
// (A manual row's members are what its `compose ps` lists; callers check that themselves.)
function labelsMatchDetectedRow(labels, row) {
  if (!row?.auto || stackKeyFromLabels(labels) !== filesKey(row)) return false;
  return (labels?.[LABELS.project] || '') === (row.project || '');
}

// Manual rows first, then by id: a path that a manual and a detected row share means the
// manual row.
const manualFirst = (a, b) => (a.auto ? 1 : 0) - (b.auto ? 1 : 0) || a.id - b.id;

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
    const sorted = [...rows].sort(manualFirst);
    return sorted.find((r) => r.path === p)
      || sorted.find((r) => filesKey(r) === (r.auto ? normalizeStackPath(p) : path.normalize(p.trim())))
      || null;
  }
  if (by.index != null) return Number.isInteger(Number(by.index)) ? rows[Number(by.index)] || null : null;
  return null;
}

module.exports = {
  LABELS,
  stackFiles,
  rowFiles,
  filesKey,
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
