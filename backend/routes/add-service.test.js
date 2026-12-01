const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const yaml = require('js-yaml');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-addsvc-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');
process.env.NOTES_PATH = path.join(tmp, 'notes.json');

// Stub SSH before the route module loads it.
const STACK = '/srv/app/docker-compose.yml';
const calls = { exec: [], ops: [], failOn: null, modes: {}, reads: [], dangling: [], workdirs: {} };
const ENV = '/srv/app/.env';
const original = '# app stack\nservices:\n  web:\n    image: app:1 # pinned\n';
const files = { [STACK]: original };
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    exec: async (_c, cmd, opts) => {
      calls.exec.push(cmd);
      calls.ops.push(`exec ${cmd}`);
      if (calls.onExecOpts) calls.onExecOpts(cmd, opts);
      if (calls.onExec) await calls.onExec(cmd);
      // working_dir of a detected project's containers
      const wd = /^docker ps -a --filter 'label=com\.docker\.compose\.project=(.+?)' --format /.exec(cmd);
      if (wd) return (calls.workdirs[wd[1]] || []).join('\n');
      // every container's labels on the host (Traefik router names are global)
      if (cmd.startsWith("docker ps -a --format '{{.Names}}")) return calls.hostLabels || '';
      const probe = /^if \[ -e '(.+?)' \]; then cat /.exec(cmd); // readOptionalFile: exit 3 when missing
      if (probe) {
        if (calls.onProbeOpts) calls.onProbeOpts(probe[1], opts);
        if (calls.beforeProbe) calls.beforeProbe(probe[1]);
        if ((calls.unreadable || []).includes(probe[1])) throw Object.assign(new Error('Command failed (exit 1): cat: Permission denied'), { exitCode: 1, stderr: 'cat: Permission denied', stdout: 'SECRET=leak' });
        // a symlink to a missing file: readOptionalFile's exit 5
        if (calls.dangling.includes(probe[1])) throw Object.assign(new Error('Command failed (exit 5): '), { exitCode: 5 });
        if (probe[1] in files) return files[probe[1]];
        throw Object.assign(new Error('Command failed (exit 3): '), { exitCode: 3 });
      }
      if (calls.failOn && cmd.includes(calls.failOn)) throw new Error(`Command failed (exit 1): ${calls.failOn.trim()} broke`);
      const rm = /^rm -f '(.+)'$/.exec(cmd);
      if (rm) delete files[rm[1]];
      const touch = /^touch '(.+?)' && chmod '600' /.exec(cmd);
      if (touch) { if (!(touch[1] in files)) files[touch[1]] = ''; calls.modes[touch[1]] = '600'; }
      // A symlinked .env: plain stat reports the link (777); -L reports the target, which chmod changes.
      const stat = /^stat (-L )?-c %a '(.+)'$/.exec(cmd);
      if (stat) return `${!stat[1] && calls.symlinks?.includes(stat[2]) ? '777' : calls.modes[stat[2]] || '600'}\n`;
      const chmod = /^chmod 600 '(.+)'$/.exec(cmd);
      if (chmod) { if (calls.chmodFails) throw new Error('Command failed (exit 1): chmod: Operation not permitted'); calls.modes[chmod[1]] = '600'; }
      return '';
    },
    readFile: async (_c, p) => { calls.reads.push(p); calls.ops.push(`read ${p}`); if (calls.onRead) calls.onRead(p); if (p in files) return files[p]; throw new Error(`Command failed (exit 1): cat: ${p}: No such file or directory`); },
    writeFile: async (_c, p, content) => { calls.ops.push(`write ${p}`); files[p] = content; },
  },
};

const express = require('express');
const db = require('../db');
const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('dev','dev','h','u')").run().lastInsertRowid;
db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'App', ?)").run(sid, STACK);

const app = express();
app.use(express.json());
app.use('/api/services', require('./services'));
const server = http.createServer(app);

const post = (port, body) =>
  fetch(`http://127.0.0.1:${port}/api/services/dev/0`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
const postTo = (port, ref, body) =>
  fetch(`http://127.0.0.1:${port}/api/services/dev/${encodeURIComponent(ref)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
const svc = { name: 'api', image: 'api:1', ports: ['8080:80'], environment: { TZ: 'UTC' } };

server.listen(0, async () => {
  const { port } = server.address();
  try {
    // config -q or up fails: compose file restored, error returned
    for (const failOn of ['config -q', ' up -d ']) {
      calls.exec.length = 0; calls.failOn = failOn;
      const r = await post(port, svc);
      calls.failOn = null;
      assert.strictEqual(r.status, 500, `${failOn}: error status`);
      assert.match((await r.json()).error, new RegExp(`${failOn.trim()} broke`), `${failOn}: underlying error reported`);
      assert.strictEqual(files[STACK], original, `${failOn}: compose restored`);
      assert.strictEqual(calls.exec.filter((c) => c.includes(' up -d ')).length, failOn === 'config -q' ? 0 : 1);
    }

    // success: service appended, checked, then started; comments kept
    calls.exec.length = 0;
    const r = await post(port, svc);
    const body = await r.text();
    assert.strictEqual(r.status, 200, body);
    assert.deepStrictEqual(JSON.parse(body), { ok: true });
    assert.deepStrictEqual(calls.exec, [`timeout --kill-after=30s 60s docker compose -f '${STACK}' config -q`, `timeout --kill-after=30s 900s docker compose -f '${STACK}' up -d 'api'`]);
    const out = yaml.load(files[STACK]);
    assert.strictEqual(out.services.web.image, 'app:1', 'existing service kept');
    assert.deepStrictEqual(out.services.api, {
      container_name: 'api', image: 'api:1', restart: 'always',
      labels: ['com.dockyard.managed=true'], ports: ['8080:80'], environment: ['TZ=UTC'],
    });
    assert.ok(files[STACK].startsWith('# app stack\n'), 'comment kept');
    assert.ok(files[STACK].includes('app:1 # pinned'), 'inline comment kept');
    assert.ok(!(ENV in files), 'a request with nothing for .env does not create it');

    // --- Tag and secrets in .env, Traefik labels.
    const SECRET = 's3cr$t pw';
    const routed = {
      name: 'beta-backend', image: '${IMAGE_HOST}/namaa-web-apis', tag: 'stage-12', restart: 'always', ports: [],
      environment: [{ key: 'TZ', value: 'UTC', secret: false }, { key: 'DB_PASSWORD', value: SECRET, secret: true }],
      traefik: { hosts: 'beta.stage.namaa.io, origin.beta.stage.namaa.io', pathPrefix: '/api/', port: 9901, middlewares: ['cors-open@file', 'body-limit@file', 'strip-api@file'] },
    };
    const withApi = files[STACK];

    // dry run: preview only, secret masked, nothing written or run
    calls.exec.length = 0;
    let res = await post(port, { ...routed, dryRun: true });
    let text = await res.text();
    assert.strictEqual(res.status, 200, text);
    assert.ok(!text.includes('s3cr'), 'dry run response never carries the secret');
    const { preview } = JSON.parse(text);
    assert.ok(preview.yaml.includes('image: ${IMAGE_HOST}/namaa-web-apis:${TAG_BETA_BACKEND}'));
    assert.ok(preview.yaml.includes('traefik.http.routers.beta-backend.rule=(Host(`beta.stage.namaa.io`) || Host(`origin.beta.stage.namaa.io`)) && PathPrefix(`/api/`)'));
    assert.deepStrictEqual(preview.env.map((l) => l.line), ['TAG_BETA_BACKEND=stage-12', 'BETA_BACKEND_DB_PASSWORD=********']);
    assert.strictEqual(files[STACK], withApi, 'dry run writes nothing');
    assert.ok(!(ENV in files), 'dry run creates no .env');
    assert.ok(!calls.exec.some((c) => c.includes('config -q') || c.includes(' up -d ')), 'dry run runs no check and no up');

    // config -q fails while .env exists: both files restored
    const envBefore = 'IMAGE_HOST=registry.example:5000\n';
    files[ENV] = envBefore;
    calls.failOn = 'config -q';
    res = await post(port, routed);
    calls.failOn = null;
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /config -q broke.*previous files were restored/);
    assert.strictEqual(files[STACK], withApi, 'compose restored');
    assert.strictEqual(files[ENV], envBefore, '.env restored');

    // config -q fails while .env did not exist: the created .env is removed
    delete files[ENV];
    calls.failOn = 'config -q';
    res = await post(port, routed);
    calls.failOn = null;
    assert.strictEqual(res.status, 500);
    assert.strictEqual(files[STACK], withApi, 'compose restored');
    assert.ok(!(ENV in files), 'created .env removed');

    // .env already sets the tag variable to another value: refused, nothing written
    files[ENV] = 'TAG_BETA_BACKEND=stage-11\n';
    calls.exec.length = 0;
    res = await post(port, routed);
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /TAG_BETA_BACKEND is already set in \.env to a different value/);
    assert.strictEqual(files[STACK], withApi);
    assert.strictEqual(files[ENV], 'TAG_BETA_BACKEND=stage-11\n');
    assert.ok(!calls.exec.some((c) => c.includes(' up -d ')));

    // success with no .env yet: created as 600 before its content is written
    delete files[ENV];
    calls.exec.length = 0;
    res = await post(port, routed);
    text = await res.text();
    assert.strictEqual(res.status, 200, text);
    assert.strictEqual(calls.modes[ENV], '600', 'new .env created with mode 600');
    assert.strictEqual(files[ENV], "TAG_BETA_BACKEND=stage-12\nBETA_BACKEND_DB_PASSWORD='s3cr$t pw'\n");
    assert.ok(!files[STACK].includes('s3cr'), 'secret not in the compose file');
    const added = yaml.load(files[STACK]).services['beta-backend'];
    assert.strictEqual(added.image, '${IMAGE_HOST}/namaa-web-apis:${TAG_BETA_BACKEND}');
    assert.deepStrictEqual(added.environment, ['TZ=UTC', 'DB_PASSWORD=${BETA_BACKEND_DB_PASSWORD}']);
    assert.strictEqual(added.labels[0], 'com.dockyard.managed=true');
    assert.strictEqual(calls.exec[calls.exec.length - 1], `timeout --kill-after=30s 900s docker compose -f '${STACK}' up -d 'beta-backend'`);

    // an existing group/other-readable .env that gets a secret: dry run says so, the real run chmods it to 600 first
    const secretSvc = { name: 'pay', image: 'reg/pay', tag: '1', environment: [{ key: 'API_KEY', value: 'k', secret: true }] };
    files[ENV] = 'IMAGE_HOST=reg\n';
    calls.modes[ENV] = '644';
    res = await post(port, { ...secretSvc, dryRun: true });
    assert.strictEqual((await res.json()).preview.note, '.env was mode 644; it will be set to 600 because it now holds secrets.');
    assert.strictEqual(calls.modes[ENV], '644', 'dry run changes no permissions');
    calls.chmodFails = true;
    const composeBefore = files[STACK];
    res = await post(port, secretSvc);
    calls.chmodFails = false;
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /readable by other users \(mode 644\) and chmod 600 failed, so no secret was written/);
    assert.strictEqual(files[ENV], 'IMAGE_HOST=reg\n', 'nothing written when chmod fails');
    assert.strictEqual(files[STACK], composeBefore);
    calls.exec.length = 0;
    calls.ops.length = 0;
    res = await post(port, secretSvc);
    text = await res.text();
    assert.strictEqual(res.status, 200, text);
    assert.strictEqual(JSON.parse(text).note, '.env was mode 644; it was set to 600 because it now holds secrets.');
    assert.strictEqual(calls.modes[ENV], '600');
    assert.ok(calls.exec.indexOf(`chmod 600 '${ENV}'`) < calls.exec.findIndex((c) => c.includes('config -q')), 'chmod before the check');
    assert.ok(files[ENV].includes('PAY_API_KEY=k'));
    // and again right before the .env write itself (an earlier check could be stale by then)
    const envWrite = calls.ops.indexOf(`write ${ENV}`);
    assert.ok(envWrite > 0, calls.ops.join('\n'));
    assert.strictEqual(calls.ops[envWrite - 1], `exec touch '${ENV}' && chmod '600' '${ENV}'`, 'the 600 step immediately precedes the .env write');
    assert.ok(calls.ops.indexOf(`exec chmod 600 '${ENV}'`) < calls.ops.indexOf(`write ${STACK}`), 'first chmod before anything is written');
    // already private: no chmod, no note
    calls.exec.length = 0;
    res = await post(port, { ...secretSvc, name: 'pay2' });
    assert.deepStrictEqual(await res.json(), { ok: true });
    assert.ok(!calls.exec.some((c) => c.startsWith('chmod')));
    // a symlinked .env whose target is already 600: judged by the target (stat -L), so no chmod
    calls.symlinks = [ENV];
    calls.exec.length = 0;
    res = await post(port, { ...secretSvc, name: 'pay3' });
    assert.deepStrictEqual(await res.json(), { ok: true }, 'the link itself (777) is not what counts');
    assert.ok(calls.exec.includes(`stat -L -c %a '${ENV}'`));
    assert.ok(!calls.exec.some((c) => c.startsWith('chmod')));
    calls.symlinks = [];
    // private but not owner-writable (000: stat prints `0`; 400): set to 600 so the write works, and said so
    for (const [mode, svcName] of [['0', 'pay0'], ['400', 'pay400']]) {
      calls.modes[ENV] = mode;
      calls.exec.length = 0;
      res = await post(port, { ...secretSvc, name: svcName });
      assert.deepStrictEqual(await res.json(), { ok: true, note: `.env was mode ${mode}; it was set to 600 so the secret can be written.` }, `mode ${mode}`);
      assert.ok(calls.exec.includes(`chmod 600 '${ENV}'`), `chmod for mode ${mode}`);
      assert.strictEqual(calls.modes[ENV], '600');
    }
    // a failed chmod of a private-but-read-only .env says what is wrong
    calls.modes[ENV] = '400';
    calls.chmodFails = true;
    res = await post(port, { ...secretSvc, name: 'pay400b' });
    calls.chmodFails = false;
    assert.match((await res.json()).error, /is not writable by its owner \(mode 400\) and chmod 600 failed/);
    // 700: owner can read and write, so neither "readable by others" nor "not writable" is claimed
    calls.modes[ENV] = '700';
    calls.chmodFails = true;
    res = await post(port, { ...secretSvc, name: 'pay700' });
    calls.chmodFails = false;
    assert.match((await res.json()).error, /is not 600 \(mode 700\) and chmod 600 failed/);
    calls.modes[ENV] = '600';
    // already 600: no first chmod, but still set to 600 right before the .env write (step 3 may be stale)
    calls.ops.length = 0;
    res = await post(port, { ...secretSvc, name: 'pay600' });
    assert.deepStrictEqual(await res.json(), { ok: true });
    assert.ok(!calls.ops.includes(`exec chmod 600 '${ENV}'`), 'no first chmod');
    const env600Write = calls.ops.indexOf(`write ${ENV}`);
    assert.strictEqual(calls.ops[env600Write - 1], `exec touch '${ENV}' && chmod '600' '${ENV}'`, 'the 600 step right before the write');
    // the chmod runs only after the last changed-files check; if the write is then rolled back,
    // the content is restored but the 600 stays, and the error says so
    files[ENV] = 'IMAGE_HOST=reg\n';
    calls.modes[ENV] = '644';
    calls.ops.length = 0;
    calls.failOn = 'config -q';
    res = await post(port, { ...secretSvc, name: 'pay4' });
    calls.failOn = null;
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /previous files were restored.*\/srv\/app\/\.env was set from mode 644 to 600 before the write and stays 600\./);
    assert.strictEqual(files[ENV], 'IMAGE_HOST=reg\n', 'content rolled back');
    assert.strictEqual(calls.modes[ENV], '600', 'mode not rolled back');
    const lastComposeRead = calls.ops.lastIndexOf(`read ${STACK}`);
    assert.ok(calls.ops.indexOf(`exec chmod 600 '${ENV}'`) > lastComposeRead && lastComposeRead >= 0, 'chmod after the final re-read');
    files[ENV] = 'IMAGE_HOST=reg\n';
    // with the final check failing, no chmod happens at all
    calls.modes[ENV] = '644';
    calls.ops.length = 0;
    let envReads = 0;
    calls.onRead = () => {};
    const realExecProbe = calls.beforeProbe;
    calls.beforeProbe = (path) => { if (path === ENV && ++envReads === 2) files[ENV] += 'LATE=1\n'; };
    res = await post(port, { ...secretSvc, name: 'pay5' });
    calls.beforeProbe = realExecProbe;
    calls.onRead = undefined;
    assert.strictEqual(res.status, 409);
    assert.match((await res.json()).error, /files changed while Add Service was running/);
    assert.ok(!calls.ops.some((o) => o.startsWith('exec chmod')), 'no chmod when the final check fails');
    assert.strictEqual(calls.modes[ENV], '644');
    files[ENV] = 'IMAGE_HOST=reg\n';
    calls.modes[ENV] = '600';

    // another configured compose file in the same directory shares the .env: it is read and checked too
    const ADMIN = '/srv/app/docker-compose.admin.yml';
    db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Admin', ?)").run(sid, ADMIN);
    db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Elsewhere', '/srv/other/docker-compose.yml')").run(sid);
    const beforeSiblings = files[STACK];
    // a sibling row whose file no longer exists (stale row) reads nothing: skipped, not a blocker
    res = await post(port, { name: 'adm', image: 'reg/adm', tag: '1', dryRun: true });
    assert.strictEqual(res.status, 200, 'a missing sibling file does not block Add Service');
    // a sibling that exists but cannot be read is refused
    files[ADMIN] = 'services: {}\n';
    calls.unreadable = [ADMIN];
    res = await post(port, { name: 'adm', image: 'reg/adm', tag: '1', dryRun: true });
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /Cannot read \/srv\/app\/docker-compose\.admin\.yml, which shares this stack's \.env, so nothing was written/);
    calls.unreadable = [];
    files[ADMIN] = 'services:\n  admin:\n    image: reg/admin:${TAG_ADM}\n';
    res = await post(port, { name: 'adm', image: 'reg/adm', tag: '1' });
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /TAG_ADM is already used by service admin of \/srv\/app\/docker-compose\.admin\.yml/);
    assert.strictEqual(files[STACK], beforeSiblings, 'nothing written');
    res = await post(port, { name: 'adm', image: 'reg/adm:1' });
    assert.strictEqual(res.status, 200, 'nothing for .env: siblings are not read');

    // detected rows count too: every file of a multi-file row with a file in this directory is read,
    // and a detected row for this same file is not read as a sibling
    files[ADMIN] = 'services:\n  admin:\n    image: reg/admin:1\n';
    const EXTRA = '/srv/app/docker-compose.extra.yml';
    const BASE = '/srv/lib/base.yml';
    db.prepare("INSERT INTO compose_stacks (server_id, name, path, auto, project) VALUES (?, 'multi', ?, 1, 'multi')").run(sid, `${EXTRA},${BASE}`);
    db.prepare("INSERT INTO compose_stacks (server_id, name, path, auto, project) VALUES (?, 'app-detected', ?, 1, 'app')").run(sid, STACK);
    files[EXTRA] = 'services:\n  extra:\n    image: r:1\n';
    files[BASE] = 'services:\n  base:\n    image: r:${TAG_LIB}\n';
    calls.reads.length = 0;
    calls.exec.length = 0;
    res = await post(port, { name: 'lib', image: 'reg/lib', tag: '1', dryRun: true });
    // the stack's own file goes through readFile; siblings through readOptionalFile's probe
    const probed = calls.exec.map((c) => (/^if \[ -e '(.+?)' \]; then cat /.exec(c) || [])[1]).filter(Boolean);
    const reads = [...calls.reads, ...probed];
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /TAG_LIB is already used by service base of \/srv\/lib\/base\.yml/, 'the multi-file row is read whole');
    assert.deepStrictEqual(reads.filter((p) => p === STACK).length, 1, 'own file read once, not again as a detected sibling');
    assert.ok(reads.includes(ADMIN) && reads.includes(EXTRA) && reads.includes(BASE));

    // a detected single-file stack, addressed by id: its project goes to the compose commands
    const autoId = db.prepare("SELECT id FROM compose_stacks WHERE name = 'app-detected'").get().id;
    calls.exec.length = 0;
    res = await postTo(port, `id:${autoId}`, { name: 'proj-svc', image: 'reg/x:1' });
    assert.strictEqual(res.status, 200, await res.text());
    assert.ok(calls.exec.some((c) => c.includes(`docker compose -p 'app' -f '${STACK}' config -q`)), calls.exec.join('\n'));

    // a detected stack whose working dir is not confirmed: its .env is not used. The tag goes inline
    // (with a note), secret rows are refused; confirmed (its containers run from the compose dir): .env as usual
    const envBeforeWd = files[ENV];
    for (const [i, [dirs, why]] of [
      [[], /no container of project app reports its working directory, so Dockyard cannot confirm which \.env it reads/],
      [['/srv/app', '/opt/elsewhere'], /project app runs from \/opt\/elsewhere, not from \/srv\/app where its compose file is/],
      // docker printing a template error with exit 0 is not a directory
      [['failed to execute template: cannot index slice/array with type string'], /docker did not report the working directory of project app \(failed to execute template/],
    ].entries()) {
      calls.workdirs.app = dirs;
      const inlineSvc = { name: `wd${i}`, image: 'reg/wd', tag: '1', environment: [{ key: 'TZ', value: 'UTC', secret: false }] };
      res = await postTo(port, `id:${autoId}`, { ...inlineSvc, dryRun: true });
      const pv = (await res.json()).preview;
      assert.match(pv.note, /The tag is written inline \(image: reg\/wd:1\) because /);
      assert.match(pv.note, why);
      assert.deepStrictEqual(pv.env, []);
      res = await postTo(port, `id:${autoId}`, inlineSvc);
      assert.strictEqual(res.status, 200, await res.text());
      assert.strictEqual(yaml.load(files[STACK]).services[`wd${i}`].image, 'reg/wd:1');
      assert.strictEqual(files[ENV], envBeforeWd, '.env untouched');
      const composeBeforeSecret = files[STACK];
      res = await postTo(port, `id:${autoId}`, { name: `wds${i}`, image: 'reg/wd', tag: '1', environment: [{ key: 'API_KEY', value: 'k', secret: true }] });
      assert.strictEqual(res.status, 500);
      const { error } = await res.json();
      assert.match(error, /This stack's \.env cannot hold secrets safely: /);
      assert.match(error, why);
      assert.strictEqual(files[STACK], composeBeforeSecret, 'nothing written');
    }
    calls.workdirs.app = ['/srv/app/', '/srv/app'];
    res = await postTo(port, `id:${autoId}`, { name: 'wdsvc', image: 'reg/wd', tag: '1' });
    assert.strictEqual(res.status, 200, await res.text());
    assert.ok(files[ENV].includes('TAG_WDSVC=1'));

    // a .env that is a symlink to a missing file: refused before anything is written
    calls.dangling = [ENV];
    calls.ops.length = 0;
    const beforeDangling = files[STACK];
    res = await post(port, { name: 'dang', image: 'reg/d', tag: '1' });
    calls.dangling = [];
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /\.env is a symlink to a missing file; fix or remove it by hand/);
    assert.strictEqual(files[STACK], beforeDangling);
    assert.ok(!calls.ops.some((o) => o.startsWith('write ')), 'no write');

    // Create carries the preview's snapshot: refused when the files changed since the preview
    const snapSvc = { name: 'snap', image: 'reg/s', tag: '1' };
    res = await post(port, { ...snapSvc, dryRun: true });
    const { snapshot } = (await res.json()).preview;
    assert.match(snapshot, /^[0-9a-f]{64}\.[0-9a-f]{64}$/, 'files hash . request digest');
    const envBeforeSnap = files[ENV];
    files[ENV] += 'OTHER=1\n'; // edited by hand on the server after the preview
    calls.ops.length = 0;
    res = await post(port, { ...snapSvc, snapshot });
    assert.strictEqual(res.status, 409, 'a stale preview is a conflict the client can recover from');
    assert.match((await res.json()).error, /files changed since the preview; nothing was written\. Preview again/);
    assert.ok(!calls.ops.some((o) => o.startsWith('write ')), 'no write');
    files[ENV] = envBeforeSnap;

    // a change between the plan and the write (outside this process) is caught by the last re-read
    let composeReads = 0;
    const editedMeanwhile = `${files[STACK]}# edited meanwhile\n`;
    const realReadFile = calls.onRead;
    calls.onRead = (p) => { if (p === STACK && ++composeReads === 2) files[STACK] = editedMeanwhile; };
    calls.ops.length = 0;
    res = await post(port, { ...snapSvc, snapshot });
    calls.onRead = realReadFile;
    assert.strictEqual(res.status, 409);
    assert.match((await res.json()).error, /files changed while Add Service was running; nothing was written/);
    assert.strictEqual(files[STACK], editedMeanwhile, 'the outside edit is kept');
    assert.ok(!calls.ops.some((o) => o.startsWith('write ')), 'no write');

    // the same for a compose file sharing the .env: 409 too
    const SIB = '/srv/app/sib.yml';
    const sibRow = db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Sib', ?)").run(sid, SIB).lastInsertRowid;
    files[SIB] = 'services:\n  s:\n    image: s:1\n';
    let sibReads = 0;
    calls.beforeProbe = (p) => { if (p === SIB && ++sibReads === 2) files[SIB] += '# edited meanwhile\n'; };
    calls.ops.length = 0;
    res = await post(port, { ...snapSvc, name: 'snapsib' });
    calls.beforeProbe = undefined;
    assert.strictEqual(res.status, 409);
    assert.match((await res.json()).error, /\/srv\/app\/sib\.yml, which shares this stack's \.env, changed while Add Service was running/);
    assert.ok(!calls.ops.some((o) => o.startsWith('write ')), 'no write');
    db.prepare('DELETE FROM compose_stacks WHERE id = ?').run(sibRow);
    delete files[SIB];

    // unchanged since the preview: created
    res = await post(port, { ...snapSvc, dryRun: true });
    const fresh = (await res.json()).preview.snapshot;
    res = await post(port, { ...snapSvc, snapshot: fresh });
    assert.strictEqual(res.status, 200, await res.text());

    // the snapshot is bound to the previewed body and stack: any difference is refused before
    // anything is read or written; the very same body is created
    const boundSvc = {
      name: 'bound', image: 'reg/b', tag: '1',
      environment: [{ key: 'TZ', value: 'UTC', secret: false }, { key: 'API_KEY', value: 'k1', secret: true }],
      traefik: { hosts: 'b.example.com', port: 8080, middlewares: [] },
    };
    res = await post(port, { ...boundSvc, dryRun: true });
    text = await res.text();
    assert.strictEqual(res.status, 200, text);
    const bound = JSON.parse(text).preview.snapshot;
    assert.ok(!bound.includes('k1'), 'the snapshot never carries a secret value');
    const withRow = (i, change) => boundSvc.environment.map((r, j) => (j === i ? { ...r, ...change } : r));
    for (const [why, ref, body] of [
      ['a changed secret value', '0', { ...boundSvc, environment: withRow(1, { value: 'k2' }) }],
      ['a changed secret flag', '0', { ...boundSvc, environment: withRow(1, { secret: false }) }],
      ['a changed Traefik port', '0', { ...boundSvc, traefik: { ...boundSvc.traefik, port: 8081 } }],
      ['Traefik dropped', '0', { ...boundSvc, traefik: undefined }],
      ['another stack row (same compose file)', `id:${autoId}`, boundSvc],
    ]) {
      calls.exec.length = 0;
      calls.ops.length = 0;
      res = await postTo(port, ref, { ...body, snapshot: bound });
      assert.strictEqual(res.status, 409, why);
      assert.strictEqual((await res.json()).error, 'This request differs from the preview; nothing was written. Preview again', why);
      assert.strictEqual(calls.ops.length, 0, `${why}: nothing read or written`);
    }
    assert.ok(!yaml.load(files[STACK]).services.bound, 'not created by a refused request');
    res = await post(port, { ...boundSvc, snapshot: 42 });
    assert.strictEqual(res.status, 400, 'a non-string snapshot');
    res = await post(port, { ...boundSvc, snapshot: bound });
    assert.strictEqual(res.status, 200, await res.text());
    assert.ok(yaml.load(files[STACK]).services.bound, 'the previewed body is created');

    // dryRun must be a boolean: the string "false" is refused, nothing runs or is written
    calls.exec.length = 0;
    calls.ops.length = 0;
    for (const bad of ['false', 'true', 0, null]) {
      res = await post(port, { ...snapSvc, name: 'dry', dryRun: bad });
      assert.strictEqual(res.status, 400, `dryRun ${JSON.stringify(bad)}`);
      assert.match((await res.json()).error, /dryRun must be true or false/);
    }
    assert.strictEqual(calls.exec.length, 0, 'nothing ran');
    assert.strictEqual(calls.ops.length, 0, 'nothing read or written');
    assert.ok(!yaml.load(files[STACK]).services.dry, 'no service added');

    // invalid Traefik input is refused before anything is read
    calls.exec.length = 0;
    res = await post(port, { ...routed, name: 'other', traefik: { ...routed.traefik, port: 70000 } });
    assert.strictEqual(res.status, 400);
    assert.match((await res.json()).error, /1 to 65535/);
    assert.strictEqual(calls.exec.length, 0);

    // a router name used by any container on the host (another stack, another directory) is refused
    calls.hostLabels = 'other-stack-api\tcom.docker.compose.project=x,traefik.http.routers.hostclash.rule=Host(`a.b`),traefik.enable=true\n';
    res = await post(port, { ...routed, name: 'hostclash', dryRun: true });
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /Traefik router hostclash is already used by container other-stack-api on this server/);
    // the leftover of an earlier failed start (same name as the new service) gets a clear hint
    calls.hostLabels = 'hostclash\ttraefik.http.routers.hostclash.rule=Host(`a.b`)\n';
    res = await post(port, { ...routed, name: 'hostclash', dryRun: true });
    assert.match((await res.json()).error, /probably left by an earlier attempt.*docker rm hostclash/);
    calls.hostLabels = '';

    // a router declared in another stack's compose file is refused even with no container
    // (never started, brought down, or its start timed out)
    const OTHER_PATH = '/srv/other/docker-compose.yml';
    files[OTHER_PATH] = 'services:\n  claimed:\n    image: c:1\n    labels:\n      - traefik.http.routers.claimed.rule=Host(`c.example.com`)\n';
    res = await post(port, { ...routed, name: 'claimed', dryRun: true });
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /Traefik router claimed is already used by service claimed of \/srv\/other\/docker-compose\.yml/);
    // ... also on another env row that points at the same host (router names are per host)
    const sid2 = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('dev2','dev2',' H ','u')").run().lastInsertRowid;
    const THIRD = '/srv/third/docker-compose.yml';
    db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Third', ?)").run(sid2, THIRD);
    files[THIRD] = 'services:\n  t:\n    image: t:1\n    labels:\n      traefik.http.services.thirdrt.loadbalancer.server.port: "80"\n';
    res = await post(port, { ...routed, name: 'thirdrt', dryRun: true });
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /Traefik router thirdrt is already used by service t of \/srv\/third\/docker-compose\.yml/);
    // another stack's file that cannot be parsed, or read (a stale row whose directory was removed,
    // another user's directory), does not block: it is named in the note
    files[THIRD] = 'services: [unclosed\n';
    const GONE = '/srv/gone/docker-compose.yml';
    db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Gone', ?)").run(sid2, GONE);
    calls.unreadable = [GONE];
    res = await post(port, { ...routed, name: 'fresh', dryRun: true });
    assert.strictEqual(res.status, 200);
    let note = (await res.json()).preview.note;
    assert.match(note, /Could not read \/srv\/gone\/docker-compose\.yml \(.*Permission denied\); could not parse \/srv\/third\/docker-compose\.yml \(invalid YAML\), so Traefik router fresh was not checked there; check by hand that no service in them declares it\./);
    assert.ok(!/SECRET=leak/.test(note), "the note never shows command stdout (file content)");
    // ... and the note reaches Create's answer too, not only the preview
    res = await post(port, { ...routed, name: 'fresh' });
    assert.strictEqual(res.status, 200);
    assert.match((await res.json()).note, /could not parse \/srv\/third\/docker-compose\.yml \(invalid YAML\), so Traefik router fresh was not checked there/);
    calls.unreadable = [];
    // a timeout or a broken channel is not "unreadable": the action fails instead of skipping the file
    calls.beforeProbe = (p) => { if (p === THIRD) throw Object.assign(new Error('Command timed out after 30s and was abandoned; check the server'), { timedOut: true }); };
    res = await post(port, { ...routed, name: 'fresh3', dryRun: true });
    assert.strictEqual(res.status, 500);
    assert.match((await res.json()).error, /Cannot read \/srv\/third\/docker-compose\.yml to check Traefik router fresh3, so nothing was written: Command timed out/);
    calls.beforeProbe = (p) => { if (p === THIRD) throw new Error('Channel open failure'); };
    res = await post(port, { ...routed, name: 'fresh3', dryRun: true });
    assert.match((await res.json()).error, /Cannot read \/srv\/third\/docker-compose\.yml.*Channel open failure/);
    calls.beforeProbe = undefined;
    // other stacks' files get a short time limit (the host's router lock is held meanwhile)
    let seenTimeout;
    calls.onProbeOpts = (p, opts) => { if (p === THIRD) seenTimeout = opts && opts.timeoutMs; };
    files[THIRD] = 'services:\n  t:\n    image: t:1\n';
    res = await post(port, { ...routed, name: 'fresh4', dryRun: true });
    calls.onProbeOpts = undefined;
    assert.strictEqual(seenTimeout, 30000);
    // aliases are bounded in other stacks' files: a "billion laughs" file is skipped, not expanded
    const lol = ['a: &a ["x","x","x","x","x","x","x","x","x","x"]'];
    for (let i = 1; i < 9; i++) lol.push(`${String.fromCharCode(97 + i)}: &${String.fromCharCode(97 + i)} [${Array(10).fill(`*${String.fromCharCode(96 + i)}`).join(',')}]`);
    files[THIRD] = `${lol.join('\n')}\nservices:\n  t:\n    image: t:1\n`;
    res = await post(port, { ...routed, name: 'fresh5', dryRun: true });
    assert.strictEqual(res.status, 200);
    assert.match((await res.json()).preview.note, /could not parse \/srv\/third\/docker-compose\.yml \(too many YAML aliases\)/);
    // a large ordinary stack (many services sharing anchors) is still read and checked
    const big = ['x-log: &log {driver: json-file}', 'x-d: &d {restart: always, logging: *log}', 'services:'];
    for (let i = 0; i < 150; i++) big.push(`  s${i}:\n    <<: *d\n    image: s:${i}`);
    big.push('  bigrt:\n    image: b:1\n    labels: ["traefik.http.routers.bigrt.rule=Host(`b.example.com`)"]');
    files[THIRD] = `${big.join('\n')}\n`;
    res = await post(port, { ...routed, name: 'bigrt', dryRun: true });
    assert.match((await res.json()).error, /Traefik router bigrt is already used by service bigrt of \/srv\/third\/docker-compose\.yml/);
    // an alias to an anchor that does not exist is invalid YAML, not "too many aliases"
    files[THIRD] = 'services:\n  t:\n    image: t:1\n    logging: *nolog\n';
    res = await post(port, { ...routed, name: 'fresh6', dryRun: true });
    assert.match((await res.json()).preview.note, /could not parse \/srv\/third\/docker-compose\.yml \(invalid YAML\)/);
    files[THIRD] = 'services:\n  t:\n    image: t:1\n';
    // a file sharing the .env over the alias bound refuses the action and names the file
    const SIBL = '/srv/app/lol.yml';
    const siblRow = db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'Lol', ?)").run(sid, SIBL).lastInsertRowid;
    files[SIBL] = `${lol.join('\n')}\nservices:\n  l:\n    image: l:1\n`;
    res = await post(port, { name: 'lolsib', image: 'reg/l', tag: '1', dryRun: true });
    assert.match((await res.json()).error, /Cannot parse \/srv\/app\/lol\.yml, which shares this stack's \.env, so nothing was written: it has too many YAML aliases/);
    db.prepare('DELETE FROM compose_stacks WHERE id = ?').run(siblRow);
    delete files[SIBL];
    // a same-directory file that cannot be read does not block a routed create that writes nothing
    // to .env (it is only needed for the router check): skipped and noted
    const SIBX = '/srv/app/unreadable.yml';
    const sibxRow = db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'SibX', ?)").run(sid, SIBX).lastInsertRowid;
    calls.unreadable = [SIBX];
    res = await post(port, { name: 'noenv', image: 'n:1', traefik: { hosts: 'n.example.com', port: 80 }, dryRun: true });
    assert.strictEqual(res.status, 200);
    assert.match((await res.json()).preview.note, /Could not read \/srv\/app\/unreadable\.yml \(exit 1: cat: Permission denied\)/);
    // ... but blocks one that writes to .env (its variables matter)
    res = await post(port, { name: 'withenv', image: 'n', tag: '1', traefik: { hosts: 'n.example.com', port: 80 }, dryRun: true });
    const sibErr = (await res.json()).error;
    assert.match(sibErr, /Cannot read \/srv\/app\/unreadable\.yml, which shares this stack's \.env, so nothing was written: exit 1: cat: Permission denied$/);
    assert.ok(!/SECRET=leak/.test(sibErr), 'the error never shows command stdout (file content)');
    // docker ps under the locks gets the short limit too
    let psTimeout;
    calls.onExecOpts = (cmd, o) => { if (cmd.startsWith("docker ps -a --format '{{.Names}}")) psTimeout = o && o.timeoutMs; };
    calls.unreadable = [];
    res = await post(port, { name: 'pst', image: 'n:1', traefik: { hosts: 'n.example.com', port: 80 }, dryRun: true });
    calls.onExecOpts = undefined;
    assert.strictEqual(psTimeout, 30000);
    calls.unreadable = [];
    db.prepare('DELETE FROM compose_stacks WHERE id = ?').run(sibxRow);
    // this stack's own file registered under another env row is not "another stack"
    const ownRow = db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'OwnTwice', ?)").run(sid2, STACK).lastInsertRowid;
    res = await post(port, { ...routed, name: 'web', dryRun: true });
    assert.match((await res.json()).error, /Service web already exists in this stack/, 'refused as its own service, not as another stack\'s router');
    db.prepare('DELETE FROM compose_stacks WHERE id = ?').run(ownRow);
    // a file in this stack's own directory registered under another env row on the same host is checked too
    const SAMEDIR = '/srv/app/other-env.yml';
    db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'SameDir', ?)").run(sid2, SAMEDIR);
    files[SAMEDIR] = 'services:\n  o:\n    image: o:1\n    labels: ["traefik.http.routers.samedir.rule=Host(`s.example.com`)"]\n';
    res = await post(port, { ...routed, name: 'samedir', dryRun: true });
    assert.match((await res.json()).error, /Traefik router samedir is already used by service o of \/srv\/app\/other-env\.yml/);
    // ...and as a file sharing this stack's .env: its variables count too
    files[SAMEDIR] = 'services:\n  o:\n    image: o:${TAG_VARS}\n';
    res = await post(port, { name: 'vars', image: 'reg/vars', tag: '1', dryRun: true });
    assert.match((await res.json()).error, /TAG_VARS is already used by service o of \/srv\/app\/other-env\.yml/);
    delete files[SAMEDIR];
    // a missing file reads as nothing: no note
    res = await post(port, { ...routed, name: 'fresh2', dryRun: true });
    note = (await res.json()).preview.note || '';
    assert.ok(!/other-env/.test(note), note);
    // a non-routed service does not read the other stacks at all
    calls.ops.length = 0;
    res = await post(port, { name: 'plain', image: 'p:1', dryRun: true });
    assert.strictEqual(res.status, 200);
    assert.ok(!calls.ops.some((o) => o.includes(THIRD)), 'other stacks not read');

    // another stack's file edited on the server between the router check and the write: 409, nothing written
    let thirdReads = 0;
    calls.beforeProbe = (p) => { if (p === THIRD && ++thirdReads === 2) files[THIRD] = 'services:\n  late:\n    image: l:1\n    labels: ["traefik.http.routers.lateadd.rule=Host(`l.example.com`)"]\n'; };
    calls.ops.length = 0;
    res = await post(port, { ...routed, name: 'lateadd' });
    calls.beforeProbe = undefined;
    assert.strictEqual(res.status, 409);
    assert.match((await res.json()).error, /\/srv\/third\/docker-compose\.yml changed while Add Service was running, so the Traefik router check may be stale; nothing was written/);
    assert.ok(!calls.ops.some((o) => o.startsWith('write ')), 'no write');
    files[THIRD] = 'services:\n  t:\n    image: t:1\n';

    // the whole scan of other stacks has a time budget: reads not started by then are skipped and noted
    const extra = [];
    for (let i = 0; i < 10; i++) {
      const f = `/srv/many${i}/docker-compose.yml`;
      extra.push(db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, ?, ?)").run(sid, `Many${i}`, f).lastInsertRowid);
      files[f] = 'services:\n  m:\n    image: m:1\n';
    }
    const realNow = Date.now;
    let skew = 0;
    calls.beforeProbe = (p) => { if (p.startsWith('/srv/many')) skew = 61 * 1000; }; // the first reads "take" past the budget
    Date.now = () => realNow() + skew;
    try {
      res = await post(port, { ...routed, name: 'budget', dryRun: true });
    } finally {
      Date.now = realNow;
      calls.beforeProbe = undefined;
    }
    assert.strictEqual(res.status, 200);
    assert.match((await res.json()).preview.note, /\/srv\/many\d\/docker-compose\.yml \(not read: the time for the router check ran out\)/);
    for (const id of extra) db.prepare('DELETE FROM compose_stacks WHERE id = ?').run(id);

    // two stacks in different directories create the same Traefik router at once: the host-wide
    // check and the deploy run under one per-host lock, so the second sees the first's container
    const OTHER = '/srv/other/docker-compose.yml';
    const otherId = db.prepare('SELECT id FROM compose_stacks WHERE path = ?').get(OTHER).id;
    files[OTHER] = 'services:\n  web:\n    image: w:1\n';
    let labelsBefore = calls.hostLabels; // put back after each race
    const raceSvc = { name: 'race', image: 'reg/race:1', traefik: { hosts: 'race.example.com', port: 80 } };
    calls.onExec = async (cmd) => {
      const up = / up -d '(.+)'$/.exec(cmd);
      if (!up) return;
      await new Promise((r) => setTimeout(r, 50)); // a slow `up`: the other request runs meanwhile
      calls.hostLabels += `${up[1]}\ttraefik.http.routers.${up[1]}.rule=Host(\`race.example.com\`)\n`;
    };
    const raced = await Promise.all([post(port, raceSvc), postTo(port, `id:${otherId}`, raceSvc)]);
    calls.onExec = undefined;
    calls.hostLabels = labelsBefore;
    const outcomes = await Promise.all(raced.map(async (r) => ({ status: r.status, body: await r.json() })));
    assert.deepStrictEqual(outcomes.map((o) => o.status).sort(), [200, 500], JSON.stringify(outcomes));
    assert.match(outcomes.find((o) => o.status === 500).body.error, /Traefik router race is already used by container race on this server/);
    const raceIn = [STACK, OTHER].filter((f) => yaml.load(files[f]).services.race);
    assert.strictEqual(raceIn.length, 1, 'the router is added to one stack only');

    // the same race across two env rows that point at one host ('h' and ' H '): one per-host lock
    const thirdId = db.prepare('SELECT id FROM compose_stacks WHERE path = ?').get(THIRD).id;
    labelsBefore = calls.hostLabels;
    const hostSvc = { ...raceSvc, name: 'hrace' };
    calls.onExec = async (cmd) => {
      // a slow host check too: without one shared lock both requests would pass it before either writes
      if (cmd.startsWith("docker ps -a --format '{{.Names}}")) await new Promise((r) => setTimeout(r, 30));
      const up = / up -d '(.+)'$/.exec(cmd);
      if (!up) return;
      await new Promise((r) => setTimeout(r, 50));
      calls.hostLabels += `${up[1]}\ttraefik.http.routers.${up[1]}.rule=Host(\`race.example.com\`)\n`;
    };
    const hostRaced = await Promise.all([
      post(port, hostSvc),
      fetch(`http://127.0.0.1:${port}/api/services/dev2/id:${thirdId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(hostSvc) }),
    ]);
    calls.onExec = undefined;
    calls.hostLabels = labelsBefore;
    const hostOutcomes = await Promise.all(hostRaced.map(async (r) => ({ status: r.status, body: await r.json() })));
    assert.deepStrictEqual(hostOutcomes.map((o) => o.status).sort(), [200, 500], JSON.stringify(hostOutcomes));
    assert.strictEqual([STACK, THIRD].filter((f) => yaml.load(files[f]).services.hrace).length, 1, 'one stack on the host gets the router');
    // the second ran only after the first's up (its container exists), not merely after its file write
    assert.match(hostOutcomes.find((o) => o.status === 500).body.error, /already used by container hrace on this server/);

    // the working-dir lookup reads one label with `.Label` (`index .Labels` fails in docker ps)
    assert.ok(!calls.exec.some((c) => c.includes('index .Labels')), 'no index .Labels template');

    console.log('add-service route tests passed');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit();
  }
});
