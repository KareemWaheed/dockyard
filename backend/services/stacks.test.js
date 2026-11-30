const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-stacks-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');

const {
  groupContainers, syncDetectedStacks, resolveStackRef, resolveVersionInfo,
  composeFileFlags, stackKeyFromLabels, defaultStackName,
} = require('./stacks');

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
  labels: files == null ? { ...extra } : {
    [L.files]: files,
    [L.dir]: path.posix.dirname(files.split(',')[0]),
    [L.project]: extra.project || path.posix.basename(path.posix.dirname(files.split(',')[0])),
    [L.service]: extra.service || name,
    ...extra.labels,
  },
});
const row = (id, p, over = {}) => ({ id, server_id: 1, name: over.name || defaultStackName(p), path: p, version_info_json: '{}', auto: 0, hidden: 0, position: null, ...over });

// ── key + name helpers ────────────────────────────────────────────────────
assert.strictEqual(defaultStackName('/home/ec2-user/stacks/beta/docker-compose.yml'), 'beta');
assert.strictEqual(stackKeyFromLabels({}), null);
assert.strictEqual(stackKeyFromLabels({ [L.files]: '/a/b//docker-compose.yml' }), '/a/b/docker-compose.yml');
// relative files (older compose) resolve against the working dir
assert.strictEqual(stackKeyFromLabels({ [L.files]: 'docker-compose.yml,override.yml', [L.dir]: '/srv/app' }), '/srv/app/docker-compose.yml,/srv/app/override.yml');
assert.strictEqual(composeFileFlags('/a/dc.yml'), "-f '/a/dc.yml'");
assert.strictEqual(composeFileFlags('/a/dc.yml,/a/dc.prod.yml'), "-f '/a/dc.yml' -f '/a/dc.prod.yml'");

// ── grouping ──────────────────────────────────────────────────────────────
const BETA = '/home/ec2-user/stacks/beta/docker-compose.yml';
const INFRA = '/home/ec2-user/stacks/infra/docker-compose.yml';
const OLD_LE = '/home/ec2-user/letsencrypt-docker-compose/docker-compose.yml';
const MULTI = '/srv/app/docker-compose.yml,/srv/app/docker-compose.prod.yml';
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
  assert.strictEqual(standalone[0].stackPath, null);
}

// rows override name, keep order, hide, and show empty manual stacks
{
  const rows = [
    row(1, '/srv/notyet/docker-compose.yml', { name: 'Not started' }), // manual, no containers
    row(2, BETA, { name: 'Beta (stage)', position: 0 }),
    row(3, INFRA, { auto: 1, hidden: 1 }),
    row(4, '/srv/gone/docker-compose.yml', { auto: 1 }), // auto, containers removed
    row(5, BETA, { name: 'duplicate' }), // duplicate path: oldest row wins
  ];
  const { stacks } = groupContainers(containers, rows, { note: (n) => `note:${n}` });
  const names = stacks.map((s) => s.name);
  assert.strictEqual(names[0], 'Beta (stage)', 'position orders first');
  assert.ok(names.includes('Not started'), 'manual row with no containers still shows');
  assert.ok(!names.includes('infra'), 'hidden row is left out');
  assert.ok(!stacks.some((s) => s.containers.some((x) => x.name === 'nginx')), 'hidden stack containers are dropped, not standalone');
  assert.ok(!names.includes('gone'), 'auto row without containers is left out');
  assert.ok(!names.includes('duplicate'));
  const beta = stacks[0];
  assert.strictEqual(beta.id, 2);
  assert.strictEqual(beta.index, 1, 'index is the position among rows in id order');
  assert.strictEqual(beta.containers[0].stackName, 'Beta (stage)');
  assert.strictEqual(beta.containers[0].stackPath, BETA);
  assert.strictEqual(beta.containers[0].note, 'note:beta-api');
  assert.strictEqual(beta.containers[0].serviceName, 'beta-api');
  // detected stacks without a row yet come last, with default names
  assert.strictEqual(stacks.at(-1).id, null);
}

// a manual row with a non-normalised path still groups its containers and keeps its own path
{
  const { stacks } = groupContainers([c('beta-api', BETA)], [row(7, '/home/ec2-user/stacks/beta/./docker-compose.yml', { name: 'B' })]);
  assert.strictEqual(stacks.length, 1);
  assert.strictEqual(stacks[0].containers[0].stackPath, '/home/ec2-user/stacks/beta/./docker-compose.yml');
}

// ── version info: label first, then the stack row ─────────────────────────
{
  const vi = { web: { path: '/app/git.properties', format: 'properties' } };
  const labels = { 'com.dockyard.version-info.path': '/app/build-info.json', 'com.dockyard.version-info.format': 'json' };
  assert.deepStrictEqual(resolveVersionInfo(labels, 'web', vi), { path: '/app/build-info.json', format: 'json', source: 'label' });
  assert.deepStrictEqual(resolveVersionInfo({}, 'web', vi), { path: '/app/git.properties', format: 'properties', source: 'stack' });
  assert.strictEqual(resolveVersionInfo({}, 'api', vi), null);
  // unknown format label is ignored -> falls back to the row
  assert.strictEqual(resolveVersionInfo({ ...labels, 'com.dockyard.version-info.format': 'yaml' }, 'web', vi).source, 'stack');
  // path label alone: format from the extension
  assert.strictEqual(resolveVersionInfo({ 'com.dockyard.version-info.path': '/x/info.json' }, 'api', {}).format, 'json');

  const withLabel = c('api', BETA, { labels: labels });
  const { stacks } = groupContainers([withLabel, c('web', BETA), c('db', BETA)], [row(1, BETA, { version_info_json: JSON.stringify(vi) })]);
  const flags = Object.fromEntries(stacks[0].containers.map((x) => [x.name, x.hasVersionInfo]));
  assert.deepStrictEqual(flags, { api: true, db: false, web: true });
}

// ── DB: sync + resolve ────────────────────────────────────────────────────
const db = require('../db');
const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('st','st','h','u')").run().lastInsertRowid;
db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Beta', ?)").run(sid, BETA);
const inserted = syncDetectedStacks(db, sid, [
  ...containers,
  c('x', '/srv/app/docker-compose.yml'),
  c('y', '/srv/app/docker-compose.prod.yml'),
]);
assert.strictEqual(inserted, 5, 'every new compose file list gets an auto row (beta already registered)');
assert.strictEqual(syncDetectedStacks(db, sid, containers), 0, 'idempotent');
const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(sid);
assert.strictEqual(rows[0].auto, 0);
assert.ok(rows.slice(1).every((r) => r.auto === 1));
const names = rows.map((r) => r.name);
assert.ok(names.includes('app') && names.includes('app/docker-compose.prod.yml'), `same-dir names are disambiguated: ${names}`);

assert.strictEqual(resolveStackRef(db, sid, '0').path, BETA, 'plain number = index (current add-service URL)');
assert.strictEqual(resolveStackRef(db, sid, 1).id, rows[1].id);
assert.strictEqual(resolveStackRef(db, sid, `id:${rows[2].id}`).path, rows[2].path);
assert.strictEqual(resolveStackRef(db, sid, { id: rows[2].id }).path, rows[2].path);
assert.strictEqual(resolveStackRef(db, sid, INFRA).path, INFRA);
assert.strictEqual(resolveStackRef(db, sid, { path: '/home/ec2-user/stacks/infra/./docker-compose.yml' }).path, INFRA);
assert.strictEqual(resolveStackRef(db, sid, '99'), null);
assert.strictEqual(resolveStackRef(db, sid, 'id:99999'), null);

// index stays tied to id order when a middle row is hidden
db.prepare('UPDATE compose_stacks SET hidden = 1 WHERE id = ?').run(rows[1].id);
const all = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(sid);
const { stacks: shown } = groupContainers(containers, all);
for (const s of shown.filter((x) => x.id !== null)) {
  assert.strictEqual(resolveStackRef(db, sid, String(s.index)).path, s.path, `index ${s.index} resolves to ${s.path}`);
}

console.log('stacks tests passed');
