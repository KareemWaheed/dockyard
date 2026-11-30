// Containers poll groups by compose labels; action routes accept detected stacks;
// version info comes from labels first; Settings PUT keeps stack ids.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-autodetect-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');
process.env.NOTES_PATH = path.join(tmp, 'notes.json');

const BETA = '/home/ec2-user/stacks/beta/docker-compose.yml';
const MULTI = '/srv/app/docker-compose.yml,/srv/app/docker-compose.prod.yml';
const labels = (files, service, extra = {}) => ({
  'com.docker.compose.project.config_files': files,
  'com.docker.compose.project.working_dir': path.posix.dirname(files.split(',')[0]),
  'com.docker.compose.project': path.posix.basename(path.posix.dirname(files.split(',')[0])),
  'com.docker.compose.service': service,
  ...extra,
});
const inspectItem = (id, name, lbls) => ({
  Id: id, Name: `/${name}`, RestartCount: 0,
  Config: { Image: `${name}:1`, Env: [], Labels: lbls },
  State: { Status: 'running', StartedAt: '2026-01-01T00:00:00Z', FinishedAt: '0001-01-01T00:00:00Z', ExitCode: 0 },
});
const INSPECT = {
  aaa: inspectItem('aaa', 'beta-api', labels(BETA, 'api', {
    'com.dockyard.version-info.path': '/app/build-info.json', 'com.dockyard.version-info.format': 'json',
  })),
  bbb: inspectItem('bbb', 'beta-web', labels(BETA, 'web')),
  ccc: inspectItem('ccc', 'app', labels(MULTI, 'app')),
  ddd: inspectItem('ddd', 'portainer', {}),
};

const calls = [];
let failInspectOnce = false;
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    disconnect: () => {},
    exec: async (_c, cmd) => {
      calls.push(cmd);
      if (cmd.startsWith('docker ps -a')) return Object.keys(INSPECT).join('\n') + '\n';
      const ins = /^docker inspect ((?:'\w+' ?)+)$/.exec(cmd);
      if (ins && failInspectOnce) { failInspectOnce = false; throw new Error('Error: No such object: zzz'); }
      if (ins) return JSON.stringify(ins[1].split(' ').map((q) => INSPECT[q.replace(/'/g, '')]));
      const lbl = /^docker inspect --format '\{\{json \.Config\.Labels\}\}' '(.+)'$/.exec(cmd);
      if (lbl) {
        const item = Object.values(INSPECT).find((i) => i.Name === `/${lbl[1]}`);
        if (!item) throw new Error('No such object');
        return JSON.stringify(item.Config.Labels);
      }
      if (cmd.includes(' exec -T ')) return cmd.includes('build-info.json') ? '{"version":"9.9.9"}' : 'git.tags=v1.2.3\n';
      return '';
    },
    readFile: async () => { throw new Error('no files in this test'); },
    writeFile: async () => {},
  },
};

const express = require('express');
const db = require('../db');
const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('stage','stage','h','u')").run().lastInsertRowid;
// a registered stack that is not started yet, and a registered override for beta
db.prepare("INSERT INTO compose_stacks (server_id, name, path, version_info_json) VALUES (?, 'Later', '/srv/later/docker-compose.yml', '{}')").run(sid);
db.prepare("INSERT INTO compose_stacks (server_id, name, path, version_info_json) VALUES (?, 'Beta', ?, ?)")
  .run(sid, BETA, JSON.stringify({ web: { path: '/app/git.properties', format: 'properties' }, api: { path: '/app/git.properties', format: 'properties' } }));

const app = express();
app.use(express.json());
app.use('/api/servers', require('./servers'));
app.use('/api/containers', require('./containers'));
app.use('/api/settings', require('./settings'));
const server = http.createServer(app);

server.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const json = (url, method = 'GET', body) =>
    fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    // ── poll ──
    const r = await json('/servers/stage/containers');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(calls.filter((c) => c.startsWith('docker inspect')).length, 1, 'one batch inspect');
    assert.ok(!calls.some((c) => c.includes(' ps --all')), 'no per-stack compose ps');
    const byName = Object.fromEntries(r.body.stacks.map((s) => [s.name, s]));
    assert.deepStrictEqual(Object.keys(byName).sort(), ['Beta', 'Later', 'app']);
    assert.deepStrictEqual(byName.Later.containers, [], 'registered stack without containers shows empty');
    assert.deepStrictEqual(byName.Beta.containers.map((c) => [c.name, c.serviceName, c.stackPath]), [
      ['beta-api', 'api', BETA], ['beta-web', 'web', BETA],
    ]);
    assert.ok(byName.Beta.containers.every((c) => c.hasVersionInfo));
    assert.strictEqual(byName.app.containers[0].stackPath, MULTI);
    assert.strictEqual(byName.app.containers[0].hasVersionInfo, false);
    assert.deepStrictEqual(r.body.standalone.map((c) => c.name), ['portainer']);
    const autoRow = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? AND path = ?').get(sid, MULTI);
    assert.strictEqual(autoRow.auto, 1, 'detected stack is stored as an auto row');
    assert.strictEqual(byName.app.id, autoRow.id);
    assert.strictEqual(byName.app.index, 2);

    // a container removed between ps and inspect: listed again once
    failInspectOnce = true;
    calls.length = 0;
    const retried = await json('/servers/stage/containers');
    assert.strictEqual(retried.status, 200, JSON.stringify(retried.body));
    assert.strictEqual(calls.filter((c) => c.startsWith('docker ps -a')).length, 2);

    // ── actions on a detected multi-file stack ──
    calls.length = 0;
    const restart = await json('/containers/stage/app/restart', 'POST', { stackPath: MULTI, serviceName: 'app', stackName: 'app' });
    assert.strictEqual(restart.status, 200, JSON.stringify(restart.body));
    assert.ok(calls.includes("docker compose -f '/srv/app/docker-compose.yml' -f '/srv/app/docker-compose.prod.yml' restart 'app'"), calls.join('\n'));
    for (const action of ['update-tag', 'update-env', 'toggle-managed']) {
      const e = await json(`/containers/stage/app/${action}`, 'POST', { stackPath: MULTI, serviceName: 'app', newTag: '2', key: 'A', value: 'b' });
      assert.strictEqual(e.status, 400, action);
      assert.match(e.body.error, /several compose files/);
    }
    const unknown = await json('/containers/stage/app/restart', 'POST', { stackPath: '/etc/evil.yml', serviceName: 'app' });
    assert.strictEqual(unknown.status, 400, 'paths that are neither registered nor detected are still refused');

    // ── version info: label wins over the stack row; row used otherwise ──
    calls.length = 0;
    const vApi = await json('/containers/stage/beta-api/version-info', 'POST', { stackPath: BETA, serviceName: 'api' });
    assert.strictEqual(vApi.status, 200, JSON.stringify(vApi.body));
    assert.strictEqual(vApi.body.version, '9.9.9');
    assert.ok(calls.some((c) => c.endsWith("exec -T 'api' cat '/app/build-info.json'")), calls.join('\n'));
    const vWeb = await json('/containers/stage/beta-web/version-info', 'POST', { stackPath: BETA, serviceName: 'web' });
    assert.strictEqual(vWeb.body.version, '1.2.3');
    // a label for another service is not used (service name from the request must match)
    const vMismatch = await json('/containers/stage/beta-api/version-info', 'POST', { stackPath: BETA, serviceName: 'web' });
    assert.strictEqual(vMismatch.body.version, '1.2.3');
    const vNone = await json('/containers/stage/app/version-info', 'POST', { stackPath: MULTI, serviceName: 'app' });
    assert.strictEqual(vNone.status, 404);

    // ── Settings PUT upserts by id ──
    const before = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(sid);
    const later = before.find((s) => s.name === 'Later');
    const beta = before.find((s) => s.path === BETA);
    const put = await json(`/settings/servers/${sid}`, 'PUT', {
      name: 'stage', host: 'h', ssh_username: 'u', docker_compose_cmd: 'docker compose',
      stacks: [
        { id: autoRow.id, name: 'App (prod)', path: '/changed/should/be/ignored.yml', hidden: true, versionInfo: {} },
        { id: beta.id, name: 'Beta renamed', path: BETA, versionInfo: {} },
        { name: 'New', path: '/srv/new/docker-compose.yml', versionInfo: {} },
        // no id but an existing path (what the old frontend sends): the row is kept
        { name: 'Later 2', path: later.path, versionInfo: {} },
      ],
    });
    assert.strictEqual(put.status, 200, JSON.stringify(put.body));
    const after = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(sid);
    const get = (id) => after.find((s) => s.id === id);
    assert.strictEqual(get(autoRow.id).name, 'App (prod)');
    assert.strictEqual(get(autoRow.id).path, MULTI, 'a detected row keeps its path');
    assert.strictEqual(get(autoRow.id).hidden, 1);
    assert.strictEqual(get(autoRow.id).position, 0);
    assert.strictEqual(get(beta.id).name, 'Beta renamed');
    assert.strictEqual(get(later.id).name, 'Later 2');
    assert.ok(after.some((s) => s.name === 'New' && s.auto === 0));
    assert.strictEqual(after.length, 4, 'rows left out of the payload are deleted');

    const settings = await json('/settings/servers');
    const st = settings.body.find((s) => s.id === Number(sid)).stacks;
    assert.deepStrictEqual(st.map((s) => s.name), ['App (prod)', 'Beta renamed', 'New', 'Later 2'], 'GET returns stacks in saved order');
    assert.strictEqual(st[0].auto, 1);
    assert.strictEqual(st[0].hidden, 1);

    // hidden stack disappears from the poll together with its containers
    const r2 = await json('/servers/stage/containers');
    assert.ok(!r2.body.stacks.some((s) => s.path === MULTI));
    assert.ok(!r2.body.standalone.some((c) => c.name === 'app'));
    assert.deepStrictEqual(r2.body.stacks.map((s) => s.name), ['Beta renamed', 'New', 'Later 2']);

    console.log('stack autodetect route tests passed');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
