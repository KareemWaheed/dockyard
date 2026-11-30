const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-env-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');
process.env.NOTES_PATH = path.join(tmp, 'notes.json');

// Stub SSH before the route module loads it.
const calls = { exec: [], writes: [], failOn: null, events: [], upDelayMs: 0 };
const files = {
  '/srv/app/docker-compose.yml': 'services:\n  web:\n    image: app:1\n    environment:\n      - A=1\n      - B=${B}\n',
  '/srv/app/.env': 'B=old\n',
};
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    exec: async (_c, cmd) => {
      calls.exec.push(cmd);
      const probe = /^if \[ -e '(.+?)' \]; then cat /.exec(cmd); // readOptionalFile: exit 3 when missing
      if (probe) { if (probe[1] in files) return files[probe[1]]; throw Object.assign(new Error('Command failed (exit 3): '), { exitCode: 3 }); }
      if (calls.failOn && cmd.includes(calls.failOn)) throw new Error(`Command failed (exit 1): ${calls.failOn.trim()} broke`);
      if (cmd.includes(' up -d ')) {
        calls.events.push('up start');
        await new Promise((r) => setTimeout(r, calls.upDelayMs));
        calls.events.push('up end');
      }
      return '';
    },
    readFile: async (_c, p) => { calls.events.push(`read ${p}`); if (p in files) return files[p]; throw new Error(`Command failed (exit 1): cat: ${p}: No such file or directory`); },
    writeFile: async (_c, p, content) => { calls.writes.push(p); files[p] = content; },
  },
};

const express = require('express');
const db = require('../db');
const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('dev','dev','h','u')").run().lastInsertRowid;
db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'App', '/srv/app/docker-compose.yml')").run(sid);

const app = express();
app.use(express.json());
app.use('/api/containers', require('./containers'));
const server = http.createServer(app);

const post = (port, body) =>
  fetch(`http://127.0.0.1:${port}/api/containers/dev/web/update-env`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
const base = { stackPath: '/srv/app/docker-compose.yml', serviceName: 'web', stackName: 'App' };

server.listen(0, async () => {
  const { port } = server.address();
  try {
    // batched: both files written, exactly one `up -d`
    let r = await post(port, { ...base, changes: [{ key: 'A', value: '2' }, { key: 'B', value: 'new' }, { key: 'C', value: '3' }] });
    assert.strictEqual(r.status, 200, await r.text());
    assert.deepStrictEqual(calls.writes.sort(), ['/srv/app/.env', '/srv/app/docker-compose.yml']);
    assert.strictEqual(calls.exec.filter((c) => c.includes(' up -d ')).length, 1, 'one recreate');
    assert.match(files['/srv/app/.env'], /^B=new$/m);
    const hist = db.prepare("SELECT COUNT(*) n FROM deploy_history WHERE action = 'update-env'").get().n;
    assert.strictEqual(hist, 1, 'one history row');

    // legacy single-key form still works
    calls.exec.length = 0; calls.writes.length = 0;
    r = await post(port, { ...base, key: 'A', value: '9' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(calls.writes, ['/srv/app/docker-compose.yml']);

    // hostile input rejected before anything is written
    calls.exec.length = 0; calls.writes.length = 0;
    for (const bad of [{ key: 'A.B', value: '1' }, { key: 'X|Y', value: '1' }, { key: 'OK', value: 'a\nEVIL=1' }]) {
      r = await post(port, { ...base, changes: [bad] });
      assert.strictEqual(r.status, 400, `should reject ${JSON.stringify(bad)}`);
    }
    assert.strictEqual(calls.writes.length + calls.exec.length, 0, 'nothing touched on rejection');

    // config -q or up fails: both files restored, error returned; up never runs after a failed check
    for (const failOn of ['config -q', ' up -d ']) {
      const before = { ...files };
      calls.exec.length = 0; calls.writes.length = 0; calls.failOn = failOn;
      r = await post(port, { ...base, changes: [{ key: 'A', value: 'bad' }, { key: 'B', value: 'bad' }] });
      calls.failOn = null;
      assert.strictEqual(r.status, 500, `${failOn}: error status`);
      const { error } = await r.json();
      assert.match(error, new RegExp(`${failOn.trim()} broke`), `${failOn}: underlying error reported`);
      assert.match(error, /previous files were restored/, `${failOn}: restore reported`);
      assert.strictEqual(files['/srv/app/docker-compose.yml'], before['/srv/app/docker-compose.yml'], `${failOn}: compose restored`);
      assert.strictEqual(files['/srv/app/.env'], before['/srv/app/.env'], `${failOn}: .env restored`);
      assert.strictEqual(calls.exec.filter((c) => c.includes(' up -d ')).length, failOn === 'config -q' ? 0 : 1, `${failOn}: up runs only after a passing check`);
    }
    // Two overlapping requests on one stack run one after the other: the second reads the
    // files only after the first one's up finished, so neither edit is lost.
    calls.events.length = 0; calls.upDelayMs = 50;
    const [r1, r2] = await Promise.all([
      post(port, { ...base, changes: [{ key: 'A', value: 'first' }] }),
      post(port, { ...base, changes: [{ key: 'C', value: 'second' }] }),
    ]);
    calls.upDelayMs = 0;
    assert.strictEqual(r1.status, 200, await r1.text());
    assert.strictEqual(r2.status, 200, await r2.text());
    const firstUpEnd = calls.events.indexOf('up end');
    const reads = calls.events.map((e, i) => [e, i]).filter(([e]) => e === 'read /srv/app/docker-compose.yml').map(([, i]) => i);
    assert.strictEqual(reads.length, 2);
    assert.ok(reads[0] < firstUpEnd && reads[1] > firstUpEnd, `second request read the stack only after the first up: ${calls.events.join(', ')}`);
    assert.match(files['/srv/app/docker-compose.yml'], /- A=first/, 'first edit kept');
    assert.match(files['/srv/app/docker-compose.yml'], /- C=second/, 'second edit applied on top');

    console.log('update-env route tests passed');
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
