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
const calls = { exec: [], writes: [], failOn: null, readFails: null };
const files = {
  '/srv/app/docker-compose.yml': 'services:\n  web:\n    image: app:1\n',
};
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    exec: async (_c, cmd) => {
      calls.exec.push(cmd);
      const probe = /^if \[ -e '(.+?)' \]; then cat /.exec(cmd); // readOptionalFile: exit 3 when missing
      if (probe) { if (calls.readFails === probe[1]) throw new Error('Timed out'); if (probe[1] in files) return files[probe[1]]; throw Object.assign(new Error('Command failed (exit 3): '), { exitCode: 3 }); }
      const rm = /^rm -f '(.+)'$/.exec(cmd);
      if (rm) delete files[rm[1]];
      if (calls.failOn && cmd.includes(calls.failOn)) throw new Error(`Command failed (exit 1): ${calls.failOn.trim()} broke`);
      return '';
    },
    readFile: async (_c, p) => {
      if (p === calls.readFails) throw new Error('Timed out');
      if (p in files) return files[p];
      throw new Error(`Command failed (exit 1): cat: ${p}: No such file or directory`);
    },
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

    // tag variable: only the variable in the tag position is written to .env
    for (const [image, varName] of [['${IMAGE_HOST}/x:${TAG}', 'TAG'], ['repo:${TAG:-latest}', 'TAG'], ['${REG:-host:5000}/app:${TAG}', 'TAG']]) {
      const compose = `services:\n  web:\n    image: "${image}"\n`;
      files['/srv/app/docker-compose.yml'] = compose;
      files['/srv/app/.env'] = 'IMAGE_HOST=h\nREG=r\nTAG=1.0\n';
      calls.writes.length = 0;
      const rv = await post(port, { ...base, newTag: '3.0' });
      assert.strictEqual(rv.status, 200, `${image}: ${await rv.text()}`);
      assert.deepStrictEqual(calls.writes, ['/srv/app/.env'], `${image}: only .env written`);
      assert.strictEqual(files['/srv/app/.env'], `IMAGE_HOST=h\nREG=r\n${varName}=3.0\n`, `${image}: only ${varName} changed`);
      assert.strictEqual(files['/srv/app/docker-compose.yml'], compose, `${image}: compose untouched`);
    }

    // variables only in the registry, literal tag: the compose file's tag changes, REGISTRY stays
    files['/srv/app/docker-compose.yml'] = 'services:\n  web:\n    image: ${REGISTRY}/app:1.2\n';
    files['/srv/app/.env'] = 'REGISTRY=r.example:5000\n';
    calls.writes.length = 0;
    let rl = await post(port, { ...base, newTag: '1.3' });
    assert.strictEqual(rl.status, 200, await rl.text());
    assert.deepStrictEqual(calls.writes, ['/srv/app/docker-compose.yml']);
    assert.strictEqual(files['/srv/app/docker-compose.yml'], 'services:\n  web:\n    image: ${REGISTRY}/app:1.3\n');
    assert.strictEqual(files['/srv/app/.env'], 'REGISTRY=r.example:5000\n', 'REGISTRY untouched');

    // no tag at all: refused, nothing written
    for (const image of ['${REG:-host:5000}/app', 'host:5000/app', 'app']) {
      const compose = `services:\n  web:\n    image: "${image}"\n`;
      files['/srv/app/docker-compose.yml'] = compose;
      calls.writes.length = 0;
      rl = await post(port, { ...base, newTag: '1.3' });
      assert.strictEqual(rl.status, 500, `${image}: refused`);
      assert.match((await rl.json()).error, /Cannot find a tag to replace/, `${image}: error`);
      assert.deepStrictEqual(calls.writes, [], `${image}: nothing written`);
      assert.strictEqual(files['/srv/app/docker-compose.yml'], compose);
    }

    // literal tag: config -q or up fails -> compose file restored, error returned
    const literal = 'services:\n  web:\n    image: app:1 # pinned\n';
    for (const failOn of ['config -q', ' up -d ']) {
      files['/srv/app/docker-compose.yml'] = literal;
      calls.exec.length = 0; calls.writes.length = 0; calls.failOn = failOn;
      const rf = await post(port, { ...base, newTag: '2.0' });
      calls.failOn = null;
      assert.strictEqual(rf.status, 500, `${failOn}: error status`);
      const { error } = await rf.json();
      assert.match(error, new RegExp(`${failOn.trim()} broke`), `${failOn}: underlying error reported`);
      assert.strictEqual(files['/srv/app/docker-compose.yml'], literal, `${failOn}: compose restored`);
      assert.strictEqual(calls.exec.filter((c) => c.includes(' up -d ')).length, failOn === 'config -q' ? 0 : 1);
    }

    // env mode with no .env yet: a failed deploy removes the .env it created
    files['/srv/app/docker-compose.yml'] = 'services:\n  web:\n    image: app:${TAG}\n';
    delete files['/srv/app/.env'];
    calls.failOn = ' up -d ';
    let rn = await post(port, { ...base, newTag: '2.0' });
    calls.failOn = null;
    assert.strictEqual(rn.status, 500);
    assert.ok(!('/srv/app/.env' in files), 'created .env removed on rollback');

    // a .env read that fails for another reason aborts without writing anything
    files['/srv/app/.env'] = 'TAG=1.0\nSECRET=keep\n';
    calls.exec.length = 0; calls.writes.length = 0; calls.readFails = '/srv/app/.env';
    rn = await post(port, { ...base, newTag: '2.0' });
    calls.readFails = null;
    assert.strictEqual(rn.status, 500);
    assert.deepStrictEqual(calls.writes, [], 'nothing written after a failed .env read');
    assert.strictEqual(files['/srv/app/.env'], 'TAG=1.0\nSECRET=keep\n');

    // A .env-backed tag on an aliased image, or on an anchored image another service uses,
    // is refused like an edit of the image line: nothing is written.
    for (const [compose, message] of [
      ['services:\n  other:\n    image: &img app:${TAG}\n  web:\n    image: *img\n', /image of web is a YAML alias/],
      ['services:\n  web:\n    image: &img app:${TAG}\n  other:\n    image: *img\n', /image of web is shared through anchor &img with other services; edit it by hand/],
    ]) {
      files['/srv/app/docker-compose.yml'] = compose;
      calls.exec.length = 0; calls.writes.length = 0;
      rn = await post(port, { ...base, newTag: '3.0' });
      assert.strictEqual(rn.status, 500);
      assert.match((await rn.json()).error, message);
      assert.deepStrictEqual(calls.writes, [], 'nothing written');
    }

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
