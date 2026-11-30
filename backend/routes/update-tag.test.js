const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-tag-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');
process.env.NOTES_PATH = path.join(tmp, 'notes.json');

// Stub SSH before the route module loads it.
const calls = { exec: [], writes: [] };
const files = {
  '/srv/app/docker-compose.yml': 'services:\n  web:\n    image: app:1\n',
};
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    exec: async (_c, cmd) => { calls.exec.push(cmd); return ''; },
    readFile: async (_c, p) => { if (p in files) return files[p]; throw new Error('ENOENT'); },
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
  fetch(`http://127.0.0.1:${port}/api/containers/dev/web/update-tag`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
const base = { stackPath: '/srv/app/docker-compose.yml', serviceName: 'web', stackName: 'App' };

server.listen(0, async () => {
  const { port } = server.address();
  try {
    // hostile / malformed tags rejected before any SSH work
    for (const newTag of ['1.0\nEVIL=1', 'bad tag', '', '../etc']) {
      calls.exec.length = 0; calls.writes.length = 0;
      const r = await post(port, { ...base, newTag });
      assert.strictEqual(r.status, 400, `should reject ${JSON.stringify(newTag)}, got ${r.status}`);
      assert.strictEqual(calls.writes.length + calls.exec.length, 0, `nothing touched on rejection of ${JSON.stringify(newTag)}`);
    }

    // valid tag still works
    calls.exec.length = 0; calls.writes.length = 0;
    const r = await post(port, { ...base, newTag: '2.0' });
    assert.strictEqual(r.status, 200, await r.text());
    assert.deepStrictEqual(calls.writes, ['/srv/app/docker-compose.yml']);

    // env mode: ${VAR:-default}, ${VAR-default}, ${VAR:?err}, ${VAR?err} write only VAR into .env
    for (const ref of ['${TAG:-latest}', '${TAG-latest}', '${TAG:?missing}', '${TAG?missing}']) {
      const compose = `services:\n  web:\n    image: app:${ref}\n`;
      files['/srv/app/docker-compose.yml'] = compose;
      files['/srv/app/.env'] = 'TAG=1.0\nOTHER=keep\n';
      calls.exec.length = 0; calls.writes.length = 0;
      const re = await post(port, { ...base, newTag: '2.0' });
      assert.strictEqual(re.status, 200, `${ref}: ${await re.text()}`);
      assert.deepStrictEqual(calls.writes, ['/srv/app/.env'], `${ref}: only .env written`);
      assert.strictEqual(files['/srv/app/.env'], 'TAG=2.0\nOTHER=keep\n', `${ref}: TAG updated, nothing else`);
      assert.strictEqual(files['/srv/app/docker-compose.yml'], compose, `${ref}: compose untouched`);
    }
    const hist = db.prepare("SELECT old_tag FROM deploy_history WHERE action = 'update-tag' ORDER BY id DESC LIMIT 1").get();
    assert.strictEqual(hist.old_tag, '1.0', 'old tag read from .env');

    console.log('update-tag route tests passed');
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
