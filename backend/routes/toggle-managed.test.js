const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-managed-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');
process.env.NOTES_PATH = path.join(tmp, 'notes.json');
process.env.DOCKYARD_MANAGED_PASSWORD = 'pw';

// Stub SSH before the route module loads it.
const calls = { exec: [], failOn: null };
const original = '# sso stack\nservices:\n  web:\n    image: app:1 # pinned\n';
const files = { '/srv/app/docker-compose.yml': original };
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
db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'App', '/srv/app/docker-compose.yml')").run(sid);

const app = express();
app.use(express.json());
app.use('/api/containers', require('./containers'));
const server = http.createServer(app);

const post = (port, body) =>
  fetch(`http://127.0.0.1:${port}/api/containers/dev/web/toggle-managed`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
const base = { stackPath: '/srv/app/docker-compose.yml', serviceName: 'web', stackName: 'App', password: 'pw' };

server.listen(0, async () => {
  const { port } = server.address();
  try {
    // config -q or up fails: compose file restored, error returned
    for (const failOn of ['config -q', ' up -d ']) {
      calls.exec.length = 0; calls.failOn = failOn;
      const r = await post(port, { ...base, enabled: true });
      calls.failOn = null;
      assert.strictEqual(r.status, 500, `${failOn}: error status`);
      assert.match((await r.json()).error, new RegExp(`${failOn.trim()} broke`));
      assert.strictEqual(files['/srv/app/docker-compose.yml'], original, `${failOn}: compose restored`);
      assert.strictEqual(calls.exec.filter((c) => c.includes(' up -d ')).length, failOn === 'config -q' ? 0 : 1);
    }

    // success keeps the response shape and the comments
    calls.exec.length = 0;
    const r = await post(port, { ...base, enabled: true });
    const body = await r.json();
    assert.strictEqual(r.status, 200, JSON.stringify(body));
    assert.deepStrictEqual(body, { ok: true, managed: true });
    assert.ok(files['/srv/app/docker-compose.yml'].includes('# sso stack'));
    assert.ok(files['/srv/app/docker-compose.yml'].includes('com.dockyard.managed: "true"'));
    assert.ok(calls.exec.some((c) => c.endsWith(' config -q')), 'validated before up');

    console.log('toggle-managed route tests passed');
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
