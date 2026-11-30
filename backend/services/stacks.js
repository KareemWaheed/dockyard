// Compose stacks are detected from the labels Docker Compose puts on every container it
// creates, so a stack shows up on the dashboard without being registered first.
//
// A stack is keyed by its compose file path(s) (`com.docker.compose.project.config_files`),
// not by its project name: two compose files can run under one project name, and each
// container belongs to the file(s) it was created from. Rows in `compose_stacks` with the
// same path override the detected stack (display name, version info, order, hidden).
//
// Rows are either manual (auto = 0: registered in Settings, `path` is ONE compose file) or
// detected (auto = 1: inserted by the poll, `path` is the label's file list, comma-joined).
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
  return row.auto ? stackFiles(row.path) : [String(row.path || '').trim()];
}

// True for a detected stack started from several compose files. Takes a row (preferred) or
// a detected file list.
function isMultiFile(rowOrPath) {
  if (rowOrPath && typeof rowOrPath === 'object') return rowFiles(rowOrPath).length > 1;
  return stackFiles(rowOrPath).length > 1;
}

// Arguments that select a stack for `docker compose`: `-p <project>` when the row's project
// is known (a stack started with `-p` resolves to another project without it), then every
// compose file in order (a command with only some of a multi-file stack's files would
// recreate its containers without the others' settings).
function composeArgs(row) {
  const project = row?.project ? `-p ${shellQuote(row.project)} ` : '';
  return project + rowFiles(row).map((f) => `-f ${shellQuote(f)}`).join(' ');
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

// Compose's default project name for a directory (lowercase, [a-z0-9_-] only).
function defaultProjectName(dir) {
  return path.basename(dir || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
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

// Row a container's labels point at, without project fallback: the row with the same file
// list, or a manual row whose file is the first of the list (a stack started with no -f
// picks up docker-compose.override.yml as a second file).
function labelMatcher(rows) {
  const ordered = [...rows].sort(byId);
  const byKey = new Map();
  for (const r of ordered) {
    const k = rowKey(r);
    if (!byKey.has(k)) byKey.set(k, r); // duplicate paths: the oldest row wins
  }
  return {
    ordered,
    byKey,
    match(key) {
      if (!key) return null;
      const exact = byKey.get(key);
      if (exact) return exact;
      const first = byKey.get(stackFiles(key)[0]);
      return first && !first.auto ? first : null;
    },
  };
}

// Assigns containers to rows. `resolved` (Map rowId -> { project, dirs }) is the project of
// manual rows that got no container by labels; such a row claims the left-over containers of
// that project whose working dir is one of `dirs` (or that carry no working dir / file
// labels: containers from an old Compose). Returns
//   { members: Map rowId -> containers, detected: Map key -> containers, standalone }
function assignContainers(containers, rows, resolved = new Map()) {
  const m = labelMatcher(rows);
  const members = new Map();
  const pending = [];
  for (const c of containers) {
    const row = m.match(stackKeyFromLabels(c.labels));
    if (row) {
      if (!members.has(row.id)) members.set(row.id, []);
      members.get(row.id).push(c);
    } else pending.push(c);
  }

  const claimed = new Set();
  for (const row of m.ordered) {
    const r = resolved.get(row.id);
    if (row.auto || members.has(row.id) || !r?.project) continue;
    const dirs = new Set((r.dirs || []).filter(Boolean).map((d) => path.normalize(d)));
    const mine = pending.filter((c) => {
      if (claimed.has(c) || c.labels?.[LABELS.project] !== r.project) return false;
      const wd = c.labels[LABELS.workingDir];
      return wd ? dirs.has(path.normalize(wd)) : true;
    });
    if (!mine.length) continue;
    mine.forEach((c) => claimed.add(c));
    members.set(row.id, mine);
  }

  const detected = new Map();
  const standalone = [];
  for (const c of pending) {
    if (claimed.has(c)) continue;
    const key = stackKeyFromLabels(c.labels);
    if (!key) { standalone.push(c); continue; }
    if (!detected.has(key)) detected.set(key, []);
    detected.get(key).push(c);
  }
  return { members, detected, standalone };
}

// Manual rows that got no container by their labels while some containers are still
// unassigned: the poll resolves their project (resolveRowProject) so they can claim them.
function rowsNeedingProject(containers, rows) {
  const { members, detected, standalone } = assignContainers(containers, rows);
  if (!detected.size && !standalone.some((c) => c.labels?.[LABELS.project])) return [];
  return rows.filter((r) => !r.auto && !members.has(r.id));
}

// Runs on the server: the real directory of a manual row's compose file and the project name
// Compose gives it (top-level `name:`, COMPOSE_PROJECT_NAME in .env, or the directory).
// Returns { project, dirs } or null when the file cannot be read by Compose.
async function resolveRowProject(exec, conn, dc, row) {
  const file = rowFiles(row)[0];
  const dir = path.dirname(file);
  let out;
  try {
    out = await exec(conn, `readlink -f -- ${shellQuote(dir)} 2>/dev/null; echo; ${dc} -f ${shellQuote(file)} config --format json 2>/dev/null || true`);
  } catch {
    return null;
  }
  const nl = out.indexOf('\n');
  const realDir = out.slice(0, nl).trim();
  let cfg;
  try { cfg = JSON.parse(out.slice(nl + 1)); } catch { return null; }
  const project = cfg?.name || defaultProjectName(realDir || dir);
  return project ? { project, dirs: [dir, realDir] } : null;
}

// Inserts an `auto` row for every detected file list that has none, and records each row's
// compose project (from its containers' label, or the one resolved for a manual row), which
// commands pass as `-p`. Returns the number of rows inserted.
function syncDetectedStacks(db, serverId, containers, resolved = new Map()) {
  const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(serverId);
  const { members, detected } = assignContainers(containers, rows, resolved);
  const names = new Set(rows.map((r) => r.name));
  const insert = db.prepare('INSERT INTO compose_stacks (server_id, name, path, version_info_json, auto, hidden, project) VALUES (?, ?, ?, ?, 1, 0, ?)');
  const setProject = db.prepare('UPDATE compose_stacks SET project = ? WHERE id = ?');
  let inserted = 0;
  db.transaction(() => {
    for (const row of rows) {
      const project = members.get(row.id)?.[0]?.labels?.[LABELS.project] || resolved.get(row.id)?.project;
      if (project && project !== row.project) setProject.run(project, row.id);
    }
    for (const [key, list] of detected) {
      let name = defaultStackName(key);
      // Two compose files in one directory: `app/docker-compose.prod.yml` instead of `app` twice.
      if (names.has(name)) name = `${name}/${path.basename(stackFiles(key)[0])}`;
      insert.run(serverId, name, key, '{}', list[0].labels[LABELS.project] || null);
      names.add(name);
      inserted++;
    }
  })();
  return inserted;
}

// Groups inspected containers ({ name, labels, ... }) into stacks using the server's
// compose_stacks rows. Returns { stacks, standalone }.
//   - one stack per compose file list; rows with the same path give its name / order / version info
//   - a row whose path has no containers still shows (a stack not started yet), unless it
//     was inserted by detection (auto) — then the project is gone and it is left out
//   - hidden rows are left out together with their containers
//   - containers without compose labels are standalone
function groupContainers(containers, rows, { note = () => '', resolved = new Map() } = {}) {
  const { members, detected, standalone } = assignContainers(containers, rows, resolved);
  const ordered = [...rows].sort(byId);
  const indexOf = new Map(ordered.map((r, i) => [r.id, i]));
  const seen = new Set();
  const entries = [];
  for (const r of ordered) {
    const k = rowKey(r);
    if (seen.has(k)) continue; // duplicate path: only the oldest row shows
    seen.add(k);
    entries.push({ row: r, list: members.get(r.id) || [] });
  }
  entries.sort((a, b) => byDisplayOrder(a.row, b.row));
  // A detected path with no row (not synced) still shows last, with its default name.
  for (const [key, list] of detected) {
    entries.push({ row: { id: null, path: key, name: defaultStackName(key), auto: 1, hidden: 0, position: null }, list });
  }

  const stacks = [];
  for (const { row, list } of entries) {
    if (row.hidden) continue;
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
      project: list[0]?.labels?.[LABELS.project] || row.project || null,
      containers: enriched,
    });
  }
  return {
    stacks,
    standalone: standalone.map((c) => ({ ...c, note: note(c.name), stackPath: null, stackName: null, standalone: true })),
  };
}

// Whether a container (by its labels) belongs to a stack row: same file list, a manual row
// whose file is the list's first, or the row's recorded project.
function containerInStack(labels, row) {
  if (!row) return false;
  const key = stackKeyFromLabels(labels);
  const k = rowKey(row);
  if (key && (key === k || (!row.auto && stackFiles(key)[0] === k))) return true;
  // A manual row can own containers by project (see assignContainers); a detected row only by files.
  return !row.auto && !!row.project && labels?.[LABELS.project] === row.project;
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
      || rows.find((r) => rowKey(r) === normalizeStackPath(p))
      || rows.find((r) => rowKey(r) === path.normalize(p.trim()))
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
  composeArgs,
  normalizeStackPath,
  stackKeyFromLabels,
  defaultStackName,
  defaultProjectName,
  resolveVersionInfo,
  parseVersionInfoJson,
  assignContainers,
  rowsNeedingProject,
  resolveRowProject,
  syncDetectedStacks,
  groupContainers,
  containerInStack,
  resolveStackRef,
};
