// Run: node backend/routes/jira-deploy-hooks.test.js
// update-tag / pull-recreate hand the right image ref to the Jira reporter,
// and a reporter failure never changes the response.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-jira-hooks-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.CONFIG_PATH = path.join(tmp, 'missing.json');
process.env.NOTES_PATH = path.join(tmp, 'notes.json');

const files = {};
const fail = { cmd: null };
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    exec: async (_c, cmd) => {
      const probe = /^if \[ -e '(.+?)' \]; then cat /.exec(cmd);
      if (probe) {
        if (probe[1] in files) return files[probe[1]];
        throw Object.assign(new Error('Command failed (exit 3): '), { exitCode: 3 });
      }
      if (fail.cmd && cmd.includes(fail.cmd)) throw new Error(`Command failed (exit 1): ${fail.cmd}`);
      return '';
    },
    readFile: async (_c, p) => {
      if (p in files) return files[p];
      throw new Error(`Command failed (exit 1): cat: ${p}: No such file or directory`);
    },
    writeFile: async (_c, p, content) => { files[p] = content; },
  },
};

// Spy reporter in place of the real Jira service.
const reports = [];
const jiraStub = { active: true, throwOnReport: false };
require.cache[require.resolve('../services/jira')] = {
  exports: {
    isActive: () => jiraStub.active,
    reportComposeDeploy: (args) => {
      if (jiraStub.throwOnReport) throw new Error('boom');
      reports.push(args);
      return Promise.resolve(null);
    },
  },
};

const express = require('express');
const db = require('../db');
const sid = db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('stage','stage','h','u')").run().lastInsertRowid;
db.prepare("INSERT INTO compose_stacks (server_id, name, path) VALUES (?, 'App', '/srv/app/docker-compose.yml')").run(sid);

const app = express();
app.use(express.json());
app.use('/api/containers', require('./containers'));
const server = http.createServer(app);
const base = { stackPath: '/srv/app/docker-compose.yml', serviceName: 'web', stackName: 'App' };
const settle = () => new Promise((r) => setTimeout(r, 50));

server.listen(0, async () => {
  const { port } = server.address();
  const post = (action, body) =>
    fetch(`http://127.0.0.1:${port}/api/containers/stage/web/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  try {
    // compose mode: literal tag in the image line
    files['/srv/app/docker-compose.yml'] = 'services:\n  web:\n    image: reg.example.com/team/api:1.0\n';
    let r = await post('update-tag', { ...base, newTag: '2.0' });
    assert.strictEqual(r.status, 200, await r.text());
    await settle();
    assert.deepStrictEqual(reports.pop(), { env: 'stage', container: 'web', imageRef: 'reg.example.com/team/api:2.0', oldTag: '1.0', success: true });

    // env mode: tag from .env, registry with a port
    files['/srv/app/docker-compose.yml'] = 'services:\n  web:\n    image: "reg:5000/api:${TAG:-latest}"\n';
    files['/srv/app/.env'] = 'TAG=2.0\n';
    r = await post('update-tag', { ...base, newTag: '3.0' });
    assert.strictEqual(r.status, 200, await r.text());
    await settle();
    assert.deepStrictEqual(reports.pop(), { env: 'stage', container: 'web', imageRef: 'reg:5000/api:3.0', oldTag: '2.0', success: true });

    // a failing deploy is reported as failed, with the same ref
    fail.cmd = 'up -d';
    r = await post('update-tag', { ...base, newTag: '4.0' });
    assert.strictEqual(r.status, 500);
    await settle();
    const failed = reports.pop();
    assert.strictEqual(failed.success, false);
    assert.strictEqual(failed.imageRef, 'reg:5000/api:4.0');
    fail.cmd = null;

    // pull-recreate reads the current ref back (env mode)
    files['/srv/app/.env'] = 'TAG=mutable\n';
    r = await post('pull-recreate', base);
    assert.strictEqual(r.status, 200, await r.text());
    await settle();
    assert.deepStrictEqual(reports.pop(), { env: 'stage', container: 'web', imageRef: 'reg:5000/api:mutable', oldTag: null, success: true });

    // pull-recreate with Jira off: nothing read or reported
    jiraStub.active = false;
    r = await post('pull-recreate', base);
    assert.strictEqual(r.status, 200);
    await settle();
    assert.strictEqual(reports.length, 0);
    jiraStub.active = true;

    // a reporter that throws never changes the response
    jiraStub.throwOnReport = true;
    const origErr = console.error;
    console.error = () => {};
    try {
      r = await post('update-tag', { ...base, newTag: '5.0' });
      assert.strictEqual(r.status, 200, await r.text());
      r = await post('pull-recreate', base);
      assert.strictEqual(r.status, 200);
      await settle();
    } finally {
      console.error = origErr;
      jiraStub.throwOnReport = false;
    }

    // digest-pinned images can't be mapped to a build: not reported
    files['/srv/app/docker-compose.yml'] = 'services:\n  web:\n    image: reg/api@sha256:abc\n';
    r = await post('pull-recreate', base);
    assert.strictEqual(r.status, 200);
    await settle();
    assert.strictEqual(reports.length, 0);

    console.log('jira deploy hook tests passed');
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
