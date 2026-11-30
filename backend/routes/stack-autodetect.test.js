// Manual stacks work as on master (compose ps, `-f <path>` only); other containers are grouped
// into detected stacks by their compose labels, with every file and `-p`. Version info comes
// from labels first. Settings PUT keeps ids and only deletes rows the client knew about.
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
const LATER = '/srv/later/docker-compose.yml';
const MULTI = '/srv/app/docker-compose.yml,/srv/app/docker-compose.prod.yml';
const INFRA = '/home/ec2-user/stacks/infra/docker-compose.yml';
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
  aaa: inspectItem('aaa', 'beta-api', labels(`${BETA},/home/ec2-user/stacks/beta/docker-compose.override.yml`, 'api', {
    'com.dockyard.version-info.path': '/app/build-info.json', 'com.dockyard.version-info.format': 'json',
  })),
  bbb: inspectItem('bbb', 'beta-web', labels(BETA, 'web')),
  ccc: inspectItem('ccc', 'app', labels(MULTI, 'app')),
  ddd: inspectItem('ddd', 'portainer', {}),
  eee: inspectItem('eee', 'nginx', labels(INFRA, 'nginx', { 'com.docker.compose.project': 'letsencrypt-docker-compose', 'com.dockyard.version-info.path': '/srv/version.json' })),
};
// what `compose ps` returns per manual compose file
const PS = { [BETA]: [['beta-api', 'api'], ['beta-web', 'web']], [LATER]: [] };

const calls = [];
const mode = { vanished: false, garbage: 0, failPs: null, flakyPs: 0, extra: null };
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    disconnect: () => {},
    exec: async (_c, cmd) => {
      calls.push(cmd);
      const psCmd = /^docker compose -f '(.+?)' ps --all --format json$/.exec(cmd);
      if (psCmd) {
        if (mode.failPs === psCmd[1]) throw Object.assign(new Error('Command failed (exit 14): open /x/docker-compose.yml: no such file or directory\nsecond line with details'), { exitCode: 14 });
        if (mode.flakyPs > 0 && psCmd[1] === BETA) { mode.flakyPs--; throw new Error('(SSH) Channel open failure: open failed'); }
        return (PS[psCmd[1]] || []).map(([Name, Service]) => JSON.stringify({ Name, Service, State: 'running', Image: 'x' })).join('\n');
      }
      const all = { ...INSPECT, ...(mode.extra || {}) };
      if (cmd.startsWith('docker ps -a')) return [...Object.keys(all), ...(mode.vanished ? ['zzz'] : [])].join('\n') + '\n';
      const ins = /^docker inspect ((?:'\w+' ?)+)$/.exec(cmd);
      if (ins) {
        if (mode.garbage > 0) {
          mode.garbage--;
          throw Object.assign(new Error('Command failed (exit 1): permission denied'), { exitCode: 1, stdout: '', stderr: 'permission denied while trying to connect to the Docker daemon socket' });
        }
        const found = ins[1].split(' ').map((q) => all[q.replace(/'/g, '')]).filter(Boolean);
        if (mode.vanished) throw Object.assign(new Error('Command failed (exit 1): Error: No such object: zzz'), { exitCode: 1, stdout: JSON.stringify(found), stderr: 'Error: No such object: zzz' });
        return JSON.stringify(found);
      }
      const lbl = /^docker inspect --format '\{\{json \.Config\.Labels\}\}' '(.+)'$/.exec(cmd);
      if (lbl) {
        const item = Object.values(all).find((i) => i.Name === `/${lbl[1]}`);
        if (!item) throw new Error('No such object');
        return JSON.stringify(item.Config.Labels);
      }
      if (cmd.includes(' exec -T ')) return /.json'$/.test(cmd) ? '{"version":"9.9.9"}' : 'git.tags=v1.2.3\n';
      return '';
    },
    readFile: async () => { throw new Error('no files in this test'); },
    writeFile: async () => {},
  },
};

const express = require('express');
const db = require('../db');
const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('stage','stage','h','u')").run().lastInsertRowid;
db.prepare("INSERT INTO compose_stacks (server_id, name, path, version_info_json) VALUES (?, 'Later', ?, '{}')").run(sid, LATER);
db.prepare("INSERT INTO compose_stacks (server_id, name, path, version_info_json) VALUES (?, 'Beta', ?, ?)")
  .run(sid, BETA, JSON.stringify({ web: { path: '/app/git.properties', format: 'properties' }, api: { path: '/app/git.properties', format: 'properties' } }));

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
    assert.deepStrictEqual(calls.filter((c) => c.includes(' ps --all')).sort(), [
      `docker compose -f '${BETA}' ps --all --format json`, `docker compose -f '${LATER}' ps --all --format json`,
    ], 'one compose ps per manual row, as on master');
    const byName = Object.fromEntries(r.body.stacks.map((s) => [s.name, s]));
    assert.deepStrictEqual(Object.keys(byName).sort(), ['Beta', 'Later', 'app', 'infra']);
    assert.deepStrictEqual(byName.Later.containers, [], 'registered stack without containers shows empty');
    assert.deepStrictEqual(byName.Beta.containers.map((c) => [c.name, c.serviceName, c.stackPath]), [
      ['beta-api', 'api', BETA], ['beta-web', 'web', BETA],
    ], 'a manual row keeps the containers its ps lists (override file included)');
    assert.strictEqual(byName.Beta.project, null);
    assert.ok(byName.Beta.containers.every((c) => c.hasVersionInfo));
    assert.strictEqual(byName.app.containers[0].stackPath, MULTI);
    assert.strictEqual(byName.app.project, 'app');
    assert.deepStrictEqual(r.body.standalone.map((c) => c.name), ['portainer']);
    const autoRow = rows().find((x) => x.path === MULTI);
    assert.strictEqual(autoRow.auto, 1, 'detected stack is stored as an auto row');
    assert.strictEqual(autoRow.project, 'app');
    assert.strictEqual(byName.app.id, autoRow.id);
    assert.strictEqual(rows().find((x) => x.path === BETA).project, null, 'manual rows store no project');

    // a container that vanished between ps and inspect: the rest is shown, no retry
    mode.vanished = true;
    calls.length = 0;
    const partial = await json('/servers/stage/containers');
    mode.vanished = false;
    assert.strictEqual(partial.status, 200, JSON.stringify(partial.body));
    assert.strictEqual(calls.filter((c) => c.startsWith('docker ps -a')).length, 1);
    assert.strictEqual(partial.body.stacks.find((s) => s.name === 'Beta').containers.length, 2);
    // output that does not parse: listed again once; a second failure reports inspect's stderr
    mode.garbage = 1;
    calls.length = 0;
    assert.strictEqual((await json('/servers/stage/containers')).status, 200);
    assert.strictEqual(calls.filter((c) => c.startsWith('docker ps -a')).length, 2);
    mode.garbage = 2;
    const broken = await json('/servers/stage/containers');
    assert.strictEqual(broken.status, 503);
    assert.match(broken.body.error, /^docker inspect output could not be read \(.+; 0 bytes\): permission denied while trying to connect/);
    assert.strictEqual(require('../services/stack-presence').rowHasContainers(sid, autoRow.id), null, 'a failed poll leaves presence unknown');

    // a manual ps that could not open a channel is retried once
    mode.flakyPs = 1;
    const flaky = await json('/servers/stage/containers');
    assert.strictEqual(flaky.body.stacks.find((s) => s.name === 'Beta').containers.length, 2);
    assert.strictEqual(flaky.body.stacks.find((s) => s.name === 'Beta').error, undefined);

    // a manual row whose ps fails (its file was deleted): error on that stack (first line only),
    // kept for Settings; a new unrelated project still shows and gets its row
    mode.failPs = BETA;
    mode.extra = { fff: inspectItem('fff', 'newbie', labels('/srv/new/docker-compose.yml', 'newbie')) };
    const failed = await json('/servers/stage/containers');
    assert.strictEqual(failed.status, 200, JSON.stringify(failed.body));
    const fb = failed.body.stacks.find((s) => s.name === 'Beta');
    assert.deepStrictEqual(fb.containers, []);
    assert.strictEqual(fb.error, 'Command failed (exit 14): open /x/docker-compose.yml: no such file or directory');
    assert.strictEqual(rows().find((x) => x.path === BETA).last_error, fb.error);
    assert.ok(failed.body.stacks.some((s) => s.containers.some((c) => c.name === 'newbie')), 'unrelated project shows');
    assert.ok(rows().some((x) => x.path === '/srv/new/docker-compose.yml' && x.auto === 1), 'and gets its row');
    assert.ok(!failed.body.standalone.some((c) => c.name.startsWith('beta-')), "the failed stack's containers are not standalone");
    assert.ok(!rows().some((x) => x.path.startsWith(`${BETA},`)), "no row for a group in the failed stack's directory");
    assert.ok(failed.body.stacks.some((s) => s.name === 'app'), 'existing detected stacks still show');
    mode.failPs = null;
    mode.extra = null;
    await json('/servers/stage/containers'); // back to normal (and fresh presence for Settings)
    assert.strictEqual(rows().find((x) => x.path === BETA).last_error, null);

    // ── actions ──
    calls.length = 0;
    const restart = await json('/containers/stage/app/restart', 'POST', { stackPath: MULTI, serviceName: 'app', stackName: 'app' });
    assert.strictEqual(restart.status, 200, JSON.stringify(restart.body));
    assert.ok(calls.includes("docker compose -p 'app' -f '/srv/app/docker-compose.yml' -f '/srv/app/docker-compose.prod.yml' restart 'app'"), calls.join('\n'));
    calls.length = 0;
    await json('/containers/stage/nginx/stop', 'POST', { stackPath: INFRA, serviceName: 'nginx' });
    assert.ok(calls.includes(`docker compose -p 'letsencrypt-docker-compose' -f '${INFRA}' stop 'nginx'`), calls.join('\n'));
    // one file run as a second project: its own row; stackId picks it, the path alone the first
    mode.extra = { ggg: inspectItem('ggg', 'nginx2', labels(INFRA, 'nginx', { 'com.docker.compose.project': 'infra' })) };
    await json('/servers/stage/containers');
    const second = rows().find((x) => x.path === INFRA && x.project === 'infra');
    assert.strictEqual(second.name, 'infra (infra)');
    calls.length = 0;
    await json('/containers/stage/nginx2/stop', 'POST', { stackPath: INFRA, stackId: second.id, serviceName: 'nginx' });
    assert.ok(calls.includes(`docker compose -p 'infra' -f '${INFRA}' stop 'nginx'`), calls.join('\n'));
    // a stale stackId (row gone, or another path) is refused, never resolved to another row's -p
    calls.length = 0;
    const stale = await json('/containers/stage/nginx2/stop', 'POST', { stackPath: INFRA, stackId: 999999, serviceName: 'nginx' });
    assert.strictEqual(stale.status, 409);
    assert.match(stale.body.error, /changed since the page loaded/);
    assert.strictEqual(calls.length, 0, 'nothing runs for a stale stack id');
    mode.extra = null;
    calls.length = 0;
    await json('/containers/stage/beta-web/restart', 'POST', { stackPath: BETA, serviceName: 'web' });
    assert.ok(calls.includes(`docker compose -f '${BETA}' restart 'web'`), `manual row: exactly as on master\n${calls.join('\n')}`);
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
    assert.ok(calls.includes(`docker compose -f '${BETA}' ps --all --format json`), 'manual stack: membership from its ps');
    assert.ok(calls.includes(`docker compose -f '${BETA}' exec -T 'api' cat '/app/build-info.json'`), calls.join('\n'));
    const vWeb = await json('/containers/stage/beta-web/version-info', 'POST', { stackPath: BETA, serviceName: 'web' });
    assert.strictEqual(vWeb.body.version, '1.2.3');
    const vMismatch = await json('/containers/stage/beta-api/version-info', 'POST', { stackPath: BETA, serviceName: 'web' });
    assert.strictEqual(vMismatch.body.version, '1.2.3', 'a label for another service is not used');
    const vOther = await json('/containers/stage/beta-api/version-info', 'POST', { stackPath: LATER, serviceName: 'api' });
    assert.strictEqual(vOther.status, 404, "nor one of a container another stack's ps does not list");
    const vNone = await json('/containers/stage/app/version-info', 'POST', { stackPath: MULTI, serviceName: 'app' });
    assert.strictEqual(vNone.status, 404);
    assert.match(vNone.body.error, /No version info configured/);
    // not in the stack: refused before the stack setting is used either
    const vOut = await json('/containers/stage/app/version-info', 'POST', { stackPath: BETA, serviceName: 'web' });
    assert.strictEqual(vOut.status, 404);
    assert.match(vOut.body.error, /app is not part of this stack/);
    // a detected stack: every file and -p
    calls.length = 0;
    const vInfra = await json('/containers/stage/nginx/version-info', 'POST', { stackPath: INFRA, serviceName: 'nginx' });
    assert.strictEqual(vInfra.status, 200, JSON.stringify(vInfra.body));
    assert.ok(calls.includes(`docker compose -p 'letsencrypt-docker-compose' -f '${INFRA}' exec -T 'nginx' cat '/srv/version.json'`), calls.join('\n'));

    // ── Settings PUT ──
    const before = rows();
    const later = before.find((s) => s.name === 'Later');
    const beta = before.find((s) => s.path === BETA);
    const infra = before.find((s) => s.path === INFRA);
    // detected after the form was opened: unknown to the client
    const fresh = Number(db.prepare("INSERT INTO compose_stacks (server_id, name, path, auto) VALUES (?, 'fresh', '/srv/fresh/docker-compose.yml', 1)").run(sid).lastInsertRowid);
    const put = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: before.map((s) => s.id),
      stacks: [
        { id: autoRow.id, name: 'App (prod)', path: '/changed/should/be/ignored.yml', hidden: true, versionInfo: {} },
        { id: beta.id, name: 'Beta renamed', path: BETA, versionInfo: {} },
        { name: 'New', path: '/srv/manual-new/docker-compose.yml', versionInfo: {} },
        // no id but an existing path (normalised): the row is kept
        { name: 'Later 2', path: '/srv/later/./docker-compose.yml', versionInfo: {} },
        { id: infra.id, name: infra.name, path: infra.path, versionInfo: {} },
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
    assert.ok(get(fresh), 'a row the client did not know about is kept');

    // Remove of detected rows: deleted when the latest poll saw no containers, hidden otherwise
    const listed = after.map((s) => ({ id: s.id, name: s.name, path: s.path, hidden: !!s.hidden, versionInfo: {} }));
    const put2 = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: after.map((s) => s.id),
      stacks: listed.filter((s) => s.id !== fresh && s.id !== infra.id),
      deletedIds: [fresh, infra.id],
    }));
    assert.strictEqual(put2.status, 200, JSON.stringify(put2.body));
    after = rows();
    assert.strictEqual(get(fresh), undefined, 'no containers: deleted');
    assert.strictEqual(get(infra.id).hidden, 1, 'still has containers: hidden instead');

    const asEntries = (list) => list.map((s) => ({ id: s.id, name: s.name, path: s.path, hidden: !!s.hidden, versionInfo: {} }));
    // an id that no longer exists (stale form) is refused, not inserted as a new manual row
    const staleSave = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: after.map((s) => s.id),
      stacks: [...asEntries(after), { id: 999999, name: 'gone', path: MULTI, versionInfo: {} }],
    }));
    assert.strictEqual(staleSave.status, 409);
    assert.deepStrictEqual(rows(), after, 'nothing saved');

    // a manual entry for a detected stack's file without removing that stack: refused
    const secondInfra = after.find((s) => s.path === INFRA && s.auto === 1 && s.id !== infra.id);
    const collide = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: after.map((s) => s.id),
      stacks: [...asEntries(after.filter((s) => s.id !== infra.id)), { name: 'Infra (manual)', path: INFRA, versionInfo: {} }],
      deletedIds: [infra.id], // but not the second project's row for the same file
    }));
    assert.strictEqual(collide.status, 400, JSON.stringify(collide.body));
    assert.match(collide.body.error, /is the detected stack "infra \(infra\)"; remove it in the same save/);
    assert.deepStrictEqual(rows(), after, 'nothing saved');

    // detected -> manual in one save: remove the detected rows and add their file by hand
    const put2c = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: after.map((s) => s.id),
      stacks: [...asEntries(after.filter((s) => s.id !== infra.id && s.id !== secondInfra.id)),
        { name: 'Infra (manual)', path: INFRA, versionInfo: {} }],
      deletedIds: [infra.id, secondInfra.id],
    }));
    assert.strictEqual(put2c.status, 200, JSON.stringify(put2c.body));
    after = rows();
    assert.strictEqual(get(infra.id), undefined, 'the detected row is deleted, not hidden');
    assert.ok(after.some((s) => s.path === INFRA && s.auto === 0 && s.name === 'Infra (manual)'));
    PS[INFRA] = [['nginx', 'nginx']];
    const conv = await json('/servers/stage/containers');
    assert.deepStrictEqual(conv.body.stacks.filter((s) => s.path === INFRA).map((s) => [s.name, s.auto, s.containers.map((c) => c.name)]),
      [['Infra (manual)', false, ['nginx']]], 'the manual stack takes the file');
    calls.length = 0;
    await json('/containers/stage/nginx/restart', 'POST', { stackPath: INFRA, serviceName: 'nginx' });
    assert.ok(calls.includes(`docker compose -f '${INFRA}' restart 'nginx'`), `by path, the manual row wins
${calls.join('\n')}`);

    // a manual row's path can change; it carries nothing stale (no project)
    const put2b = await json(`/settings/servers/${sid}`, 'PUT', serverBody({
      knownIds: after.map((s) => s.id),
      stacks: after.map((s) => ({ id: s.id, name: s.name, path: s.id === later.id ? '/srv/later2/docker-compose.yml' : s.path, hidden: !!s.hidden, versionInfo: {} })),
    }));
    assert.strictEqual(put2b.status, 200);
    after = rows();
    assert.strictEqual(get(later.id).path, '/srv/later2/docker-compose.yml');
    assert.strictEqual(get(later.id).project, null);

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
        { name: 'Takes the old path', path: '/srv/manual-new/docker-compose.yml', versionInfo: {} },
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
