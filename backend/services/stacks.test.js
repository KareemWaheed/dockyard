const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-stacks-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');

const {
  groupContainers, syncDetectedStacks, resolveStackRef, resolveVersionInfo, composeArgs,
  stackKeyFromLabels, defaultStackName, isMultiFile, labelsMatchDetectedRow,
} = require('./stacks');
const { recordOccupied, rowHasContainers } = require('./stack-presence');

const L = {
  files: 'com.docker.compose.project.config_files',
  dir: 'com.docker.compose.project.working_dir',
  project: 'com.docker.compose.project',
  service: 'com.docker.compose.service',
};
const c = (name, files, extra = {}) => ({
  name,
  status: 'running',
  managed: false,
  env: {},
  labels: files == null ? { ...extra.labels } : {
    [L.files]: files,
    [L.dir]: extra.dir || path.posix.dirname(files.split(',')[0]),
    [L.project]: extra.project || path.posix.basename(path.posix.dirname(files.split(',')[0])),
    [L.service]: extra.service || name,
    ...extra.labels,
  },
});
const row = (id, p, over = {}) => ({ id, server_id: 1, name: over.name || defaultStackName(p), path: p, version_info_json: '{}', auto: 0, hidden: 0, position: null, project: null, ...over });
// what `compose ps` returned for a manual row
const ps = (...names) => ({ list: names.map((n) => (typeof n === 'string' ? { name: n, serviceName: n, status: 'running', image: '' } : n)) });

// ── helpers ───────────────────────────────────────────────────────────────
assert.strictEqual(defaultStackName('/home/ec2-user/stacks/beta/docker-compose.yml'), 'beta');
assert.strictEqual(stackKeyFromLabels({}), null);
assert.strictEqual(stackKeyFromLabels({ [L.files]: '/a/b//docker-compose.yml' }), '/a/b/docker-compose.yml');
assert.strictEqual(stackKeyFromLabels({ [L.files]: 'docker-compose.yml,override.yml', [L.dir]: '/srv/app' }), '/srv/app/docker-compose.yml,/srv/app/override.yml');
// only absolute .yml/.yaml files are accepted
assert.strictEqual(stackKeyFromLabels({ [L.files]: 'docker-compose.yml' }), null, 'relative without a working dir');
assert.strictEqual(stackKeyFromLabels({ [L.files]: '/srv/app/compose.json' }), null);
assert.strictEqual(stackKeyFromLabels({ [L.files]: '-' }), null, 'compose file from stdin');
assert.strictEqual(stackKeyFromLabels({ [L.files]: '/srv/app/compose.YAML' }), '/srv/app/compose.YAML');

// manual rows: one -f, never split, never -p; detected rows: every file and -p
assert.strictEqual(composeArgs(row(1, '/a/dc.yml')), "-f '/a/dc.yml'");
assert.strictEqual(composeArgs(row(1, '/a/dc.yml', { project: 'stale' })), "-f '/a/dc.yml'", 'no -p for manual rows');
assert.strictEqual(composeArgs(row(1, '/a/x,y/dc.yml')), "-f '/a/x,y/dc.yml'");
assert.strictEqual(isMultiFile(row(1, '/a/x,y/dc.yml')), false);
assert.strictEqual(composeArgs(row(1, '/a/dc.yml,/a/dc.prod.yml', { auto: 1, project: "le's" })), "-p 'le'\\''s' -f '/a/dc.yml' -f '/a/dc.prod.yml'");
assert.strictEqual(composeArgs(row(1, '/a/dc.yml', { auto: 1 })), "-f '/a/dc.yml'", 'no -p until the project is known');
assert.strictEqual(isMultiFile(row(1, '/a/dc.yml,/a/dc.prod.yml', { auto: 1 })), true);

const BETA = '/home/ec2-user/stacks/beta/docker-compose.yml';
const INFRA = '/home/ec2-user/stacks/infra/docker-compose.yml';
const OLD_LE = '/home/ec2-user/letsencrypt-docker-compose/docker-compose.yml';
const MULTI = '/srv/app/docker-compose.yml,/srv/app/docker-compose.prod.yml';

// ── detected stacks (no manual rows) ──────────────────────────────────────
const containers = [
  c('beta-api', BETA),
  c('beta-web', BETA),
  // two compose files under one project name: each container goes with its own file
  c('nginx', INFRA, { project: 'letsencrypt-docker-compose' }),
  c('certbot', OLD_LE, { project: 'letsencrypt-docker-compose' }),
  c('app', MULTI, { service: 'app' }),
  c('portainer', null), // no compose labels
];
{
  const { stacks, standalone } = groupContainers(containers, []);
  const byPath = Object.fromEntries(stacks.map((s) => [s.path, s]));
  assert.deepStrictEqual(byPath[BETA].containers.map((x) => x.name), ['beta-api', 'beta-web']);
  assert.strictEqual(byPath[BETA].name, 'beta');
  assert.deepStrictEqual(byPath[INFRA].containers.map((x) => x.name), ['nginx']);
  assert.deepStrictEqual(byPath[OLD_LE].containers.map((x) => x.name), ['certbot']);
  assert.strictEqual(byPath[INFRA].project, 'letsencrypt-docker-compose');
  assert.strictEqual(byPath[MULTI].containers[0].stackPath, MULTI, 'multi-file stack keeps the whole file list');
  assert.deepStrictEqual(standalone.map((x) => x.name), ['portainer']);
  assert.strictEqual(standalone[0].standalone, true);
}

// ── manual rows: membership is their compose ps ──────────────────────────
{
  // started without -f: the label lists the override file too; ps still lists the container
  const OVR = `${BETA},/home/ec2-user/stacks/beta/docker-compose.override.yml`;
  const live = [c('beta-api', OVR, { service: 'api' })];
  const rows = [row(1, BETA, { name: 'Beta' })];
  const manual = new Map([[1, ps({ name: 'beta-api', serviceName: 'api', status: 'running', image: 'x' })]]);
  const { stacks, standalone } = groupContainers(live, rows, { manual });
  assert.deepStrictEqual(stacks.map((s) => [s.name, s.containers.map((x) => [x.name, x.serviceName, x.stackPath])]), [['Beta', [['beta-api', 'api', BETA]]]]);
  assert.deepStrictEqual(standalone, []);
  assert.strictEqual(composeArgs(rows[0]), `-f '${BETA}'`, 'actions use the single -f, as before');
}
{
  // two files in one dir and one project: the manual row takes only what its ps returns
  const live = [
    c('web', '/srv/app/docker-compose.yml', { project: 'app' }),
    c('admin', '/srv/app/docker-compose.admin.yml', { project: 'app' }),
  ];
  const rows = [row(1, '/srv/app/docker-compose.yml', { name: 'App' })];
  const manual = new Map([[1, ps('web')]]);
  const { stacks } = groupContainers(live, rows, { manual });
  assert.deepStrictEqual(stacks.map((s) => [s.name, s.containers.map((x) => x.name)]), [['App', ['web']], ['app', ['admin']]]);
}
{
  // a container ps lists but inspect missed is shown as on master
  const { stacks } = groupContainers([], [row(1, BETA)], { manual: new Map([[1, ps('gone')]]) });
  assert.deepStrictEqual(stacks[0].containers.map((x) => [x.name, x.managed]), [['gone', false]]);
}
{
  // a manual row with no containers still shows, empty
  const { stacks } = groupContainers([], [row(1, '/srv/later/docker-compose.yml', { name: 'Later' })], { manual: new Map([[1, ps()]]) });
  assert.deepStrictEqual(stacks.map((s) => [s.name, s.containers]), [['Later', []]]);
}
{
  // a container with a manual row's file that its ps did not list: standalone, never detected
  const { stacks, standalone } = groupContainers([c('stray', BETA, { project: 'other' })], [row(1, BETA)], { manual: new Map([[1, ps()]]) });
  assert.deepStrictEqual(stacks.map((s) => s.id), [1]);
  assert.deepStrictEqual(standalone.map((x) => x.name), ['stray']);
}
{
  // a hidden manual row drops its containers
  const { stacks, standalone } = groupContainers([c('beta-api', BETA)], [row(1, BETA, { hidden: 1 })], { manual: new Map([[1, ps('beta-api')]]) });
  assert.deepStrictEqual(stacks, []);
  assert.deepStrictEqual(standalone, []);
}

// a manual row whose ps failed: the error shows on it; its containers are neither standalone
// nor detected on that poll; existing detected rows still show
{
  const live = [c('beta-api', BETA), c('beta-web', BETA), c('nginx', INFRA), c('new', '/srv/new/docker-compose.yml')];
  const rows = [row(1, BETA, { name: 'Beta' }), row(2, INFRA, { auto: 1 })];
  const manual = new Map([[1, { error: 'Command failed (exit 1): no such file' }]]);
  const { stacks, standalone, occupied } = groupContainers(live, rows, { manual });
  assert.deepStrictEqual(stacks.map((s) => [s.name, s.containers.map((x) => x.name), s.error || null]), [
    ['Beta', [], 'Command failed (exit 1): no such file'],
    ['infra', ['nginx'], null],
  ]);
  assert.deepStrictEqual(standalone, []);
  assert.deepStrictEqual(occupied, [2]);
}

// rows override name, keep order, hide, and show empty manual stacks
{
  const rows = [
    row(1, '/srv/notyet/docker-compose.yml', { name: 'Not started' }),
    row(2, BETA, { name: 'Beta (stage)', position: 0, auto: 1 }),
    row(3, INFRA, { auto: 1, hidden: 1 }),
    row(4, '/srv/gone/docker-compose.yml', { auto: 1 }), // auto, containers removed
    row(5, BETA, { name: 'duplicate', auto: 1 }), // duplicate path: oldest row wins
  ];
  const { stacks, occupied } = groupContainers(containers, rows, { note: (n) => `note:${n}`, manual: new Map([[1, ps()]]) });
  const names = stacks.map((s) => s.name);
  assert.strictEqual(names[0], 'Beta (stage)', 'position orders first');
  assert.ok(names.includes('Not started'));
  assert.ok(!names.includes('infra'), 'hidden row is left out');
  assert.ok(!stacks.some((s) => s.containers.some((x) => x.name === 'nginx')), 'hidden stack containers are dropped, not standalone');
  assert.ok(!names.includes('gone'), 'auto row without containers is left out');
  assert.ok(!names.includes('duplicate'));
  assert.strictEqual(stacks[0].containers[0].note, 'note:beta-api');
  assert.strictEqual(stacks.at(-1).id, null, 'detected stacks without a row come last');
  assert.deepStrictEqual(occupied.sort(), [2, 3], 'hidden rows with containers count as occupied');
}

// ── version info: label first, then the stack row ─────────────────────────
{
  const vi = { web: { path: '/app/git.properties', format: 'properties' } };
  const labels = { 'com.dockyard.version-info.path': '/app/build-info.json', 'com.dockyard.version-info.format': 'json' };
  assert.deepStrictEqual(resolveVersionInfo(labels, 'web', vi), { path: '/app/build-info.json', format: 'json', source: 'label' });
  assert.deepStrictEqual(resolveVersionInfo({}, 'web', vi), { path: '/app/git.properties', format: 'properties', source: 'stack' });
  assert.strictEqual(resolveVersionInfo({}, 'api', vi), null);
  assert.strictEqual(resolveVersionInfo({ ...labels, 'com.dockyard.version-info.format': 'yaml' }, 'web', vi).source, 'stack', 'unknown format ignored');
  assert.strictEqual(resolveVersionInfo({ 'com.dockyard.version-info.path': '/x/version.json' }, 'api', {}).format, 'json');
  assert.strictEqual(resolveVersionInfo({ 'com.dockyard.version-info.path': '/etc/shadow', 'com.dockyard.version-info.format': 'properties' }, 'api', {}), null, 'only known file names');
  assert.strictEqual(resolveVersionInfo({ 'com.dockyard.version-info.path': 'git.properties' }, 'api', {}), null, 'absolute paths only');

  const { stacks } = groupContainers([c('api', BETA, { labels }), c('web', BETA), c('db', BETA)], [row(1, BETA, { version_info_json: JSON.stringify(vi), auto: 1 })]);
  assert.deepStrictEqual(Object.fromEntries(stacks[0].containers.map((x) => [x.name, x.hasVersionInfo])), { api: true, db: false, web: true });

  assert.strictEqual(labelsMatchDetectedRow(c('x', MULTI).labels, row(1, MULTI, { auto: 1 })), true);
  assert.strictEqual(labelsMatchDetectedRow(c('x', INFRA).labels, row(1, OLD_LE, { auto: 1 })), false);
  assert.strictEqual(labelsMatchDetectedRow(c('x', BETA).labels, row(1, BETA)), false, 'manual rows go by their ps');
}

// ── presence for Settings Remove ──────────────────────────────────────────
recordOccupied(1, [5], 1000);
assert.strictEqual(rowHasContainers(1, 5, 2000), true);
assert.strictEqual(rowHasContainers(1, 6, 2000), false);
assert.strictEqual(rowHasContainers(1, 6, 1000 + 3 * 60 * 1000), null, 'stale poll');
assert.strictEqual(rowHasContainers(2, 6, 2000), null, 'no poll');

// ── DB: sync + resolve ────────────────────────────────────────────────────
const db = require('../db');
const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('st','st','h','u')").run().lastInsertRowid;
const betaId = Number(db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Beta', ?)").run(sid, BETA).lastInsertRowid);
const live = [...containers, c('x', '/srv/two/docker-compose.yml'), c('y', '/srv/two/docker-compose.prod.yml')];
const manualOk = new Map([[betaId, ps('beta-api', 'beta-web')]]);
// a poll where a manual ps failed inserts nothing
assert.strictEqual(syncDetectedStacks(db, sid, live, new Map([[betaId, { error: 'boom' }]])), 0);
const inserted = syncDetectedStacks(db, sid, live, manualOk);
assert.strictEqual(inserted, 5, 'infra, old LE, multi, two, two/prod (beta is the manual row)');
assert.strictEqual(syncDetectedStacks(db, sid, live, manualOk), 0, 'idempotent');
let rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(sid);
assert.strictEqual(rows.find((r) => r.id === betaId).project, null, 'manual rows store no project');
const infraRow = rows.find((r) => r.path === INFRA);
assert.strictEqual(infraRow.project, 'letsencrypt-docker-compose', 'auto row stores the label project');
const names = rows.map((r) => r.name);
assert.ok(names.includes('two') && names.includes('two/docker-compose.prod.yml'), `same-dir names are disambiguated: ${names}`);
// the project is refreshed from the current containers
syncDetectedStacks(db, sid, [c('nginx', INFRA, { project: 'infra' })], manualOk);
assert.strictEqual(db.prepare('SELECT project FROM compose_stacks WHERE id = ?').get(infraRow.id).project, 'infra');

rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(sid);
assert.strictEqual(resolveStackRef(db, sid, '0').path, BETA, 'plain number = index in id order');
assert.strictEqual(resolveStackRef(db, sid, 1).id, rows[1].id);
assert.strictEqual(resolveStackRef(db, sid, `id:${rows[2].id}`).path, rows[2].path);
assert.strictEqual(resolveStackRef(db, sid, { id: rows[2].id }).path, rows[2].path);
assert.strictEqual(resolveStackRef(db, sid, INFRA).path, INFRA);
assert.strictEqual(resolveStackRef(db, sid, { path: '/home/ec2-user/stacks/infra/./docker-compose.yml' }).path, INFRA);
assert.strictEqual(resolveStackRef(db, sid, '99'), null);
assert.strictEqual(resolveStackRef(db, sid, 'id:99999'), null);

console.log('stacks tests passed');
