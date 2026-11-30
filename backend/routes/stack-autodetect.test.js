// Containers poll groups by compose labels; action routes accept detected stacks and pass the
// stack's project; version info comes from labels first; Settings PUT keeps stack ids and
// only deletes rows the client knew about.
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
const SYM_ROW = '/home/u/sym/docker-compose.yml'; // registered through a symlinked dir
const SYM_REAL = '/srv/sym/docker-compose.yml';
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
  eee: inspectItem('eee', 'symweb', labels(SYM_REAL, 'web', { 'com.docker.compose.project': 'symproj' })),
};
const READLINK = { '/home/u/sym': '/srv/sym', '/srv/later': '/srv/later' };
const CONFIG_NAME = { [SYM_ROW]: 'symproj', '/srv/later/docker-compose.yml': 'later' };

const calls = [];
const mode = { vanished: false, garbageOnce: false };
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    disconnect: () => {},
    exec: async (_c, cmd) => {
      calls.push(cmd);
      if (cmd.startsWith('docker ps -a')) return [...Object.keys(INSPECT), ...(mode.vanished ? ['zzz'] : [])].join('\n') + '\n';
      const ins = /^docker inspect ((?:'\w+' ?)+) 2>\/dev\/null; true$/.exec(cmd);
      if (ins) {
        if (mode.garbageOnce) { mode.garbageOnce = false; return '[{"Id": "aa'; }
        // a vanished id is left out (docker prints the others and exits 1, hidden by `; true`)
        return JSON.stringify(ins[1].split(' ').map((q) => INSPECT[q.replace(/'/g, '')]).filter(Boolean));
      }
      const lbl = /^docker inspect --format '\{\{json \.Config\.Labels\}\}' '(.+)'$/.exec(cmd);
      if (lbl) {
        const item = Object.values(INSPECT).find((i) => i.Name === `/${lbl[1]}`);
        if (!item) throw new Error('No such object');
        return JSON.stringify(item.Config.Labels);
      }
      const rl = /^readlink -f -- '(.+?)' .* -f '(.+?)' config --format json/.exec(cmd);
      if (rl) return `${READLINK[rl[1]] || rl[1]}\n${JSON.stringify({ name: CONFIG_NAME[rl[2]], services: {} })}`;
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
// a registered stack that is not started yet, a registered override for beta, and a
// registered stack whose containers carry another spelling of its path
db.prepare("INSERT INTO compose_stacks (server_id, name, path, version_info_json) VALUES (?, 'Later', '/srv/later/docker-compose.yml', '{}')").run(sid);
db.prepare("INSERT INTO compose_stacks (server_id, name, path, version_info_json) VALUES (?, 'Beta', ?, ?)")
  .run(sid, BETA, JSON.stringify({ web: { path: '/app/git.properties', format: 'properties' }, api: { path: '/app/git.properties', format: 'properties' } }));
db.prepare("INSERT INTO compose_stacks (server_id, name, path, version_info_json) VALUES (?, 'Sym', ?, '{}')").run(sid, SYM_ROW);

const app = express();
app.use(express.json());
app.use('/api/servers', require('./servers'));
app.use('/api/containers', require('./containers'));
app.use('/api/settings', require('./settings'));
app.use('/api/services', require('./services'));
const server = http.createServer(app);

server.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const json = (url, method = 'GET', body) =>
    fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
  const rows = () => db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(sid);
  const serverBody = (extra) => ({ name: 'stage', host: 'h', ssh_username: 'u', docker_compose_cmd: 'docker compose', ...extra });
  try {
    // ── poll ──
    const r = await json('/servers/stage/containers');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(calls.filter((c) => /^docker inspect '/.test(c)).length, 1, 'one batch inspect');
    assert.ok(!calls.some((c) => c.includes(' ps --all')), 'no per-stack compose ps');
    const byName = Object.fromEntries(r.body.stacks.map((s) => [s.name, s]));
    assert.deepStrictEqual(Object.keys(byName).sort(), ['Beta', 'Later', 'Sym', 'app']);
    assert.deepStrictEqual(byName.Later.containers, [], 'registered stack without containers shows empty');
    assert.deepStrictEqual(byName.Beta.containers.map((c) => [c.name, c.serviceName, c.stackPath]), [
      ['beta-api', 'api', BETA], ['beta-web', 'web', BETA],
    ]);
    assert.deepStrictEqual(byName.Sym.containers.map((c) => [c.name, c.stackPath]), [['symweb', SYM_ROW]], 'manual row claims its project through the symlink');
    assert.ok(!rows().some((x) => x.path === SYM_REAL), 'no auto row for a claimed container');
    assert.ok(byName.Beta.containers.every((c) => c.hasVersionInfo));
    assert.strictEqual(byName.app.containers[0].stackPath, MULTI);
    assert.strictEqual(byName.app.containers[0].hasVersionInfo, false);
    assert.deepStrictEqual(r.body.standalone.map((c) => c.name), ['portainer']);
    const autoRow = rows().find((x) => x.path === MULTI);
    assert.strictEqual(autoRow.auto, 1, 'detected stack is stored as an auto row');
    assert.strictEqual(autoRow.project, 'app', 'with its project');
    assert.strictEqual(rows().find((x) => x.path === SYM_ROW).project, 'symproj');
    assert.strictEqual(byName.app.id, autoRow.id);

    // a container that vanished between ps and inspect: the rest is shown, no retry
    mode.vanished = true;
    calls.length = 0;
    const partial = await json('/servers/stage/containers');
    mode.vanished = false;
    assert.strictEqual(partial.status, 200, JSON.stringify(partial.body));
    assert.strictEqual(calls.filter((c) => c.startsWith('docker ps -a')).length, 1);
    assert.strictEqual(partial.body.stacks.find((s) => s.name === 'Beta').containers.length, 2);
    // output that does not parse: listed again once
    mode.garbageOnce = true;
    calls.length = 0;
    const retried = await json('/servers/stage/containers');
    assert.strictEqual(retried.status, 200, JSON.stringify(retried.body));
    assert.strictEqual(calls.filter((c) => c.startsWith('docker ps -a')).length, 2);

    // ── actions pass the project and every file ──
    calls.length = 0;
    const restart = await json('/containers/stage/app/restart', 'POST', { stackPath: MULTI, serviceName: 'app', stackName: 'app' });
    assert.strictEqual(restart.status, 200, JSON.stringify(restart.body));
    assert.ok(calls.includes("docker compose -p 'app' -f '/srv/app/docker-compose.yml' -f '/srv/app/docker-compose.prod.yml' restart 'app'"), calls.join('\n'));
    calls.length = 0;
    await json('/containers/stage/symweb/stop', 'POST', { stackPath: SYM_ROW, serviceName: 'web' });
    assert.ok(calls.includes(`docker compose -p 'symproj' -f '${SYM_ROW}' stop 'web'`), calls.join('\n'));
    for (const action of ['update-tag', 'update-env', 'toggle-managed']) {
      const e = await json(`/containers/stage/app/${action}`, 'POST', { stackPath: MULTI, serviceName: 'app', newTag: '2', key: 'A', value: 'b' });
      assert.strictEqual(e.status, 400, action);
      assert.match(e.body.error, /several compose files/);
    }
    const unknown = await json('/containers/stage/app/restart', 'POST', { stackPath: '/etc/evil.yml', serviceName: 'app' });
    assert.strictEqual(unknown.status, 400, 'paths that are neither registered nor detected are still refused');

    // ── add-service addresses a stack by id ──
    const addMulti = await json(`/services/stage/id:${autoRow.id}`, 'POST', { name: 'cache', image: 'redis:7' });
    assert.strictEqual(addMulti.status, 400);
    assert.match(addMulti.body.error, /several compose files/);
    assert.strictEqual((await json('/services/stage/id:99999', 'POST', { name: 'cache', image: 'redis:7' })).status, 404);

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
    // nor a label of a container from another stack
    const vOther = await json('/containers/stage/beta-api/version-info', 'POST', { stackPath: SYM_ROW, serviceName: 'api' });
    assert.strictEqual(vOther.status, 404);
    const vNone = await json('/containers/stage/app/version-info', 'POST', { stackPath: MULTI, serviceName: 'app' });
    assert.strictEqual(vNone.status, 404);

    // ── Settings PUT ──
    const before = rows();
    const later = before.find((s) => s.name === 'Later');
    const beta = before.find((s) => s.path === BETA);
    const sym = before.find((s) => s.name === 'Sym');
    // detected after the form was opened: unknown to the client
    const fresh = Number(db.prepare("INSERT INTO compose_stacks (server_id, name, path, auto) VALUES (?, 'fresh', '/srv/fresh/docker-compose.yml', 1)").run(sid).lastInsertRowid);
    const put = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: before.map((s) => s.id),
      stacks: [
        { id: autoRow.id, name: 'App (prod)', path: '/changed/should/be/ignored.yml', hidden: true, versionInfo: {} },
        { id: beta.id, name: 'Beta renamed', path: BETA, versionInfo: {} },
        { name: 'New', path: '/srv/new/docker-compose.yml', versionInfo: {} },
        // no id but an existing path (normalised): the row is kept
        { name: 'Later 2', path: '/srv/later/./docker-compose.yml', versionInfo: {} },
      ],
    }));
    assert.strictEqual(put.status, 200, JSON.stringify(put.body));
    let after = rows();
    const get = (id) => after.find((s) => s.id === id);
    assert.strictEqual(get(autoRow.id).name, 'App (prod)');
    assert.strictEqual(get(autoRow.id).path, MULTI, 'a detected row keeps its path');
    assert.strictEqual(get(autoRow.id).hidden, 1);
    assert.strictEqual(get(autoRow.id).position, 0);
    assert.strictEqual(get(beta.id).name, 'Beta renamed');
    assert.strictEqual(get(later.id).name, 'Later 2');
    assert.ok(after.some((s) => s.name === 'New' && s.auto === 0));
    assert.strictEqual(get(sym.id), undefined, 'a known manual row left out is deleted');
    assert.ok(get(fresh), 'a row the client did not know about is kept');

    // an auto row is deleted only when listed in deletedIds
    const listed = after.map((s) => ({ id: s.id, name: s.name, path: s.path, hidden: !!s.hidden, versionInfo: {} }));
    const put2 = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: after.map((s) => s.id),
      stacks: listed.filter((s) => s.id !== fresh && s.id !== autoRow.id),
      deletedIds: [fresh],
    }));
    assert.strictEqual(put2.status, 200, JSON.stringify(put2.body));
    after = rows();
    assert.strictEqual(get(fresh), undefined, 'deletedIds removes an auto row');
    assert.ok(get(autoRow.id), 'an auto row left out (not in deletedIds) is kept');

    // two entries for one compose file are refused, and nothing is saved
    const dup = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      name: 'renamed?',
      knownIds: after.map((s) => s.id),
      stacks: [
        { name: 'A', path: '/srv/dup/docker-compose.yml', versionInfo: {} },
        { name: 'B', path: '/srv/dup//docker-compose.yml', versionInfo: {} },
      ],
    }));
    assert.strictEqual(dup.status, 400);
    assert.match(dup.body.error, /same compose file/);
    assert.deepStrictEqual(rows(), after);
    assert.strictEqual(db.prepare('SELECT name FROM servers WHERE id = ?').get(sid).name, 'stage');

    // ids match first: an entry without id does not take a row another entry names by id
    const newRow = after.find((s) => s.name === 'New');
    const put3 = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: after.map((s) => s.id),
      stacks: [
        { name: 'Takes the old path', path: '/srv/new/docker-compose.yml', versionInfo: {} },
        { id: newRow.id, name: 'New moved', path: '/srv/moved/docker-compose.yml', versionInfo: {} },
        ...after.filter((s) => s.id !== newRow.id).map((s) => ({ id: s.id, name: s.name, path: s.path, hidden: !!s.hidden, versionInfo: {} })),
      ],
    }));
    assert.strictEqual(put3.status, 200, JSON.stringify(put3.body));
    after = rows();
    assert.strictEqual(get(newRow.id).path, '/srv/moved/docker-compose.yml');
    assert.ok(after.some((s) => s.name === 'Takes the old path' && s.id !== newRow.id));

    const settings = await json('/settings/servers');
    const st = settings.body.find((s) => s.id === Number(sid)).stacks;
    assert.strictEqual(st[0].name, 'Takes the old path', 'GET returns stacks in saved order');
    assert.ok(st.some((s) => s.auto === 1 && s.hidden === 1));

    // hidden stack disappears from the poll together with its containers
    const r2 = await json('/servers/stage/containers');
    assert.ok(!r2.body.stacks.some((s) => s.path === MULTI));
    assert.ok(!r2.body.standalone.some((c) => c.name === 'app'));

    console.log('stack autodetect route tests passed');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
