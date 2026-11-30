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
const calls = { exec: [], failOn: null, modes: {} };
const ENV = '/srv/app/.env';
const original = '# app stack\nservices:\n  web:\n    image: app:1 # pinned\n';
const files = { [STACK]: original };
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    exec: async (_c, cmd) => {
      calls.exec.push(cmd);
      const probe = /^if \[ -e '(.+?)' \]; then cat /.exec(cmd); // readOptionalFile: exit 3 when missing
      if (probe) { if (probe[1] in files) return files[probe[1]]; throw Object.assign(new Error('Command failed (exit 3): '), { exitCode: 3 }); }
      if (calls.failOn && cmd.includes(calls.failOn)) throw new Error(`Command failed (exit 1): ${calls.failOn.trim()} broke`);
      const rm = /^rm -f '(.+)'$/.exec(cmd);
      if (rm) delete files[rm[1]];
      const touch = /^touch '(.+?)' && chmod '600' /.exec(cmd);
      if (touch) { files[touch[1]] = ''; calls.modes[touch[1]] = '600'; }
      return '';
    },
    readFile: async (_c, p) => { if (p in files) return files[p]; throw new Error(`Command failed (exit 1): cat: ${p}: No such file or directory`); },
    writeFile: async (_c, p, content) => { files[p] = content; },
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

    // invalid Traefik input is refused before anything is read
    calls.exec.length = 0;
    res = await post(port, { ...routed, name: 'other', traefik: { ...routed.traefik, port: 70000 } });
    assert.strictEqual(res.status, 400);
    assert.match((await res.json()).error, /1 to 65535/);
    assert.strictEqual(calls.exec.length, 0);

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
