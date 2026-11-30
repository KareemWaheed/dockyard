const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-stacks-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');

const {
  groupContainers, syncDetectedStacks, resolveStackRef, resolveVersionInfo, rowsNeedingProject,
  resolveRowProject, composeArgs, stackKeyFromLabels, defaultStackName, isMultiFile, containerInStack,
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
  labels: files == null ? { ...extra.labels } : {
    [L.files]: files,
    [L.dir]: extra.dir || path.posix.dirname(files.split(',')[0]),
    [L.project]: extra.project || path.posix.basename(path.posix.dirname(files.split(',')[0])),
    [L.service]: extra.service || name,
    ...extra.labels,
  },
});
const row = (id, p, over = {}) => ({ id, server_id: 1, name: over.name || defaultStackName(p), path: p, version_info_json: '{}', auto: 0, hidden: 0, position: null, project: null, ...over });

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

// manual rows are one file, even with a comma; detected rows are file lists; -p when known
assert.strictEqual(composeArgs(row(1, '/a/dc.yml')), "-f '/a/dc.yml'");
assert.strictEqual(composeArgs(row(1, '/a/x,y/dc.yml')), "-f '/a/x,y/dc.yml'");
assert.strictEqual(isMultiFile(row(1, '/a/x,y/dc.yml')), false);
assert.strictEqual(composeArgs(row(1, '/a/dc.yml,/a/dc.prod.yml', { auto: 1, project: "le's" })), "-p 'le'\\''s' -f '/a/dc.yml' -f '/a/dc.prod.yml'");
assert.strictEqual(isMultiFile(row(1, '/a/dc.yml,/a/dc.prod.yml', { auto: 1 })), true);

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
  assert.strictEqual(beta.containers[0].stackName, 'Beta (stage)');
  assert.strictEqual(beta.containers[0].stackPath, BETA);
  assert.strictEqual(beta.containers[0].note, 'note:beta-api');
  assert.strictEqual(beta.containers[0].serviceName, 'beta-api');
  assert.strictEqual(stacks.at(-1).id, null, 'detected stacks without a row come last');
}

// a manual row with a non-normalised path still groups its containers and keeps its own path
{
  const { stacks } = groupContainers([c('beta-api', BETA)], [row(7, '/home/ec2-user/stacks/beta/./docker-compose.yml', { name: 'B' })]);
  assert.strictEqual(stacks.length, 1);
  assert.strictEqual(stacks[0].containers[0].stackPath, '/home/ec2-user/stacks/beta/./docker-compose.yml');
}

// ── manual rows: override file, symlinked dir, relative path, old containers ──
{
  // started without -f: Compose adds docker-compose.override.yml to the label
  const OVR = `${BETA},/home/ec2-user/stacks/beta/docker-compose.override.yml`;
  const { stacks } = groupContainers([c('beta-api', OVR)], [row(1, BETA, { name: 'Beta' })]);
  assert.deepStrictEqual(stacks.map((s) => [s.name, s.containers.map((x) => x.name)]), [['Beta', ['beta-api']]]);
  // ...but not a detected row with that first file
  const { stacks: s2 } = groupContainers([c('beta-api', OVR)], [row(1, BETA, { auto: 1 })]);
  assert.strictEqual(s2.find((s) => s.id === null).containers[0].name, 'beta-api');
}
{
  // symlinked directory: the row says /home/u/app, the containers were started from /srv/app
  const ROW = '/home/u/app/docker-compose.yml';
  const live = [c('web', '/srv/app/docker-compose.yml', { project: 'app' }), c('db', '/srv/app/docker-compose.yml', { project: 'app' })];
  const rows = [row(1, ROW, { name: 'App' })];
  assert.deepStrictEqual(rowsNeedingProject(live, rows).map((r) => r.id), [1]);
  const resolved = new Map([[1, { project: 'app', dirs: ['/home/u/app', '/srv/app'] }]]);
  const { stacks, standalone } = groupContainers(live, rows, { resolved });
  assert.deepStrictEqual(stacks.map((s) => [s.name, s.containers.map((x) => x.name)]), [['App', ['db', 'web']]]);
  assert.strictEqual(stacks[0].containers[0].stackPath, ROW);
  assert.deepStrictEqual(standalone, []);
}
{
  // relative row path (relative to the SSH user's home): readlink gives the real dir
  const live = [c('web', '/home/u/app/docker-compose.yml', { project: 'app' })];
  const rows = [row(1, 'app/docker-compose.yml', { name: 'Rel' })];
  const resolved = new Map([[1, { project: 'app', dirs: ['app', '/home/u/app'] }]]);
  assert.deepStrictEqual(groupContainers(live, rows, { resolved }).stacks[0].containers.map((x) => x.name), ['web']);
}
{
  // containers from an old Compose: project label only
  const live = [c('legacy-web', null, { labels: { [L.project]: 'legacy', [L.service]: 'web' } })];
  const rows = [row(1, '/home/u/legacy/docker-compose.yml', { name: 'Legacy' })];
  assert.deepStrictEqual(rowsNeedingProject(live, rows).map((r) => r.id), [1]);
  const resolved = new Map([[1, { project: 'legacy', dirs: ['/home/u/legacy'] }]]);
  const { stacks, standalone } = groupContainers(live, rows, { resolved });
  assert.strictEqual(stacks[0].containers[0].serviceName, 'web');
  assert.deepStrictEqual(standalone, []);
}
{
  // one project name, two directories: the old letsencrypt row does not take infra's containers
  const rows = [row(1, OLD_LE, { name: 'Old LE' })];
  const live = [c('nginx', INFRA, { project: 'letsencrypt-docker-compose' })];
  const resolved = new Map([[1, { project: 'letsencrypt-docker-compose', dirs: ['/home/ec2-user/letsencrypt-docker-compose'] }]]);
  const { stacks } = groupContainers(live, rows, { resolved });
  assert.deepStrictEqual(stacks.find((s) => s.id === 1).containers, []);
  assert.deepStrictEqual(stacks.find((s) => s.id === null).containers.map((x) => x.name), ['nginx']);
}
// nothing left over: no project lookup needed
assert.deepStrictEqual(rowsNeedingProject([c('beta-api', BETA)], [row(1, BETA), row(2, '/srv/later/docker-compose.yml')]), []);

(async () => {
  // resolveRowProject parses `readlink -f` + `config --format json`
  const cmds = [];
  const ex = (out) => async (_c, cmd) => { cmds.push(cmd); return out; };
  assert.deepStrictEqual(await resolveRowProject(ex('/srv/app\n{"name":"myproj","services":{}}'), null, 'docker-compose', row(1, '/home/u/app/docker-compose.yml')),
    { project: 'myproj', dirs: ['/home/u/app', '/srv/app'] });
  assert.ok(cmds[0].includes("readlink -f -- '/home/u/app'") && cmds[0].includes("docker-compose -f '/home/u/app/docker-compose.yml' config --format json"), cmds[0]);
  // no `name` in the output: Compose's default from the directory
  assert.strictEqual((await resolveRowProject(ex('/srv/My.App\n{"services":{}}'), null, 'dc', row(1, '/x/dc.yml'))).project, 'myapp');
  assert.strictEqual(await resolveRowProject(ex('/srv/app\n'), null, 'dc', row(1, '/x/dc.yml')), null, 'config failed');
  assert.strictEqual(await resolveRowProject(async () => { throw new Error('ssh'); }, null, 'dc', row(1, '/x/dc.yml')), null);

  // ── version info: label first, then the stack row ───────────────────────
  const vi = { web: { path: '/app/git.properties', format: 'properties' } };
  const labels = { 'com.dockyard.version-info.path': '/app/build-info.json', 'com.dockyard.version-info.format': 'json' };
  assert.deepStrictEqual(resolveVersionInfo(labels, 'web', vi), { path: '/app/build-info.json', format: 'json', source: 'label' });
  assert.deepStrictEqual(resolveVersionInfo({}, 'web', vi), { path: '/app/git.properties', format: 'properties', source: 'stack' });
  assert.strictEqual(resolveVersionInfo({}, 'api', vi), null);
  assert.strictEqual(resolveVersionInfo({ ...labels, 'com.dockyard.version-info.format': 'yaml' }, 'web', vi).source, 'stack', 'unknown format ignored');
  assert.strictEqual(resolveVersionInfo({ 'com.dockyard.version-info.path': '/x/version.json' }, 'api', {}).format, 'json', 'format from extension');
  assert.strictEqual(resolveVersionInfo({ 'com.dockyard.version-info.path': '/etc/shadow', 'com.dockyard.version-info.format': 'properties' }, 'api', {}), null, 'only known file names');
  assert.strictEqual(resolveVersionInfo({ 'com.dockyard.version-info.path': 'git.properties' }, 'api', {}), null, 'absolute paths only');

  const withLabel = c('api', BETA, { labels });
  const { stacks } = groupContainers([withLabel, c('web', BETA), c('db', BETA)], [row(1, BETA, { version_info_json: JSON.stringify(vi) })]);
  assert.deepStrictEqual(Object.fromEntries(stacks[0].containers.map((x) => [x.name, x.hasVersionInfo])), { api: true, db: false, web: true });

  assert.strictEqual(containerInStack(withLabel.labels, row(1, BETA)), true);
  assert.strictEqual(containerInStack(withLabel.labels, row(1, INFRA, { auto: 1 })), false);
  assert.strictEqual(containerInStack(c('x', null, { labels: { [L.project]: 'legacy' } }).labels, row(1, '/l/dc.yml', { project: 'legacy' })), true);
  assert.strictEqual(containerInStack(c('x', INFRA, { project: 'p' }).labels, row(1, OLD_LE, { auto: 1, project: 'p' })), false, 'detected rows only by files');

  // ── DB: sync + resolve ──────────────────────────────────────────────────
  const db = require('../db');
  const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('st','st','h','u')").run().lastInsertRowid;
  db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Beta', ?)").run(sid, BETA);
  const symRow = Number(db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Sym', '/home/u/sym/docker-compose.yml')").run(sid).lastInsertRowid);
  const live = [
    ...containers,
    c('x', '/srv/two/docker-compose.yml'),
    c('y', '/srv/two/docker-compose.prod.yml'),
    c('symweb', '/srv/sym/docker-compose.yml', { project: 'sym' }),
  ];
  const resolved = new Map([[symRow, { project: 'sym', dirs: ['/home/u/sym', '/srv/sym'] }]]);
  const inserted = syncDetectedStacks(db, sid, live, resolved);
  assert.strictEqual(inserted, 5, 'infra, old LE, multi, two, two/prod: beta is registered, symweb is claimed by Sym');
  assert.strictEqual(syncDetectedStacks(db, sid, live, resolved), 0, 'idempotent');
  const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(sid);
  assert.ok(!rows.some((r) => r.path === '/srv/sym/docker-compose.yml'), 'a claimed container makes no auto row');
  assert.strictEqual(rows.find((r) => r.path === BETA).project, 'beta', 'manual row gets its label project');
  assert.strictEqual(rows.find((r) => r.id === symRow).project, 'sym', 'manual row gets its resolved project');
  assert.strictEqual(rows.find((r) => r.path === INFRA).project, 'letsencrypt-docker-compose', 'auto row stores the label project');
  const names = rows.map((r) => r.name);
  assert.ok(names.includes('two') && names.includes('two/docker-compose.prod.yml'), `same-dir names are disambiguated: ${names}`);

  assert.strictEqual(resolveStackRef(db, sid, '0').path, BETA, 'plain number = index in id order');
  assert.strictEqual(resolveStackRef(db, sid, 1).id, rows[1].id);
  assert.strictEqual(resolveStackRef(db, sid, `id:${rows[2].id}`).path, rows[2].path);
  assert.strictEqual(resolveStackRef(db, sid, { id: rows[2].id }).path, rows[2].path);
  assert.strictEqual(resolveStackRef(db, sid, INFRA).path, INFRA);
  assert.strictEqual(resolveStackRef(db, sid, { path: '/home/ec2-user/stacks/infra/./docker-compose.yml' }).path, INFRA);
  assert.strictEqual(resolveStackRef(db, sid, '99'), null);
  assert.strictEqual(resolveStackRef(db, sid, 'id:99999'), null);

  console.log('stacks tests passed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
