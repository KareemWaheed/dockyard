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
const calls = { exec: [], failOn: null };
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
      labels: { 'com.dockyard.managed': 'true' }, ports: ['8080:80'], environment: ['TZ=UTC'],
    });
    assert.ok(files[STACK].startsWith('# app stack\n'), 'comment kept');
    assert.ok(files[STACK].includes('app:1 # pinned'), 'inline comment kept');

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
