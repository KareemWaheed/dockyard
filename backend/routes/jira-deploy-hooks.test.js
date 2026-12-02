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
const fail = { cmd: null, timedOut: false, writeTimeout: false };
require.cache[require.resolve('../services/ssh')] = {
  exports: {
    connect: async () => ({}),
    exec: async (_c, cmd) => {
      const probe = /^if \[ -e '(.+?)' \]; then cat /.exec(cmd);
      if (probe) {
        if (probe[1] in files) return files[probe[1]];
        throw Object.assign(new Error('Command failed (exit 3): '), { exitCode: 3 });
      }
      if (fail.cmd && cmd.includes(fail.cmd)) throw Object.assign(new Error(`Command failed (exit 1): ${fail.cmd}`), fail.timedOut ? { timedOut: true } : {});
      return '';
    },
    readFile: async (_c, p) => {
      if (p in files) return files[p];
      throw new Error(`Command failed (exit 1): cat: ${p}: No such file or directory`);
    },
    writeFile: async (_c, p, content) => {
      if (fail.writeTimeout) throw Object.assign(new Error('Command timed out'), { timedOut: true });
      files[p] = content;
    },
  },
};

// Spy reporter in place of the real Jira service.
const reports = [];
const jiraStub = { throwOnReport: false, active: true };
require.cache[require.resolve('../services/jira')] = {
  exports: {
    isActive: () => {
      if (jiraStub.active === 'throw') throw new Error('bad config');
      return jiraStub.active;
    },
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
// Pops the latest report; its stack is checked separately (lastStack).
let lastStack;
const popReport = () => {
  const r = reports.pop();
  if (r) {
    // Every report carries the targeted stack.
    assert.deepStrictEqual(r.stack, { id: 1, serverId: 1, name: 'App', publicUrl: null }, 'stack passed along');
    lastStack = r.stack;
    delete r.stack;
  }
  return r;
};
const settle = () => new Promise((r) => setTimeout(r, 50));
const compose = (image) => `services:\n  web:\n    image: "${image}"\n`;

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
    assert.deepStrictEqual(popReport(), { env: 'stage', container: 'web', imageRef: 'reg.example.com/team/api:2.0', oldTag: '1.0', success: true });
    assert.deepStrictEqual(lastStack, { id: 1, serverId: 1, name: 'App', publicUrl: null }, 'the targeted stack is passed along');

    // env mode: tag from .env, registry with a port
    files['/srv/app/docker-compose.yml'] = compose('reg:5000/api:${TAG:-latest}');
    files['/srv/app/.env'] = 'TAG=2.0\n';
    r = await post('update-tag', { ...base, newTag: '3.0' });
    assert.strictEqual(r.status, 200, await r.text());
    await settle();
    assert.deepStrictEqual(popReport(), { env: 'stage', container: 'web', imageRef: 'reg:5000/api:3.0', oldTag: '2.0', success: true });

    // a deploy that fails after the edit is reported as failed, with the same ref
    fail.cmd = 'up -d';
    r = await post('update-tag', { ...base, newTag: '4.0' });
    assert.strictEqual(r.status, 500);
    await settle();
    const failed = popReport();
    assert.strictEqual(failed.success, false);
    assert.strictEqual(failed.imageRef, 'reg:5000/api:4.0');
    fail.cmd = null;

    // update-tag with registry variables in compose mode resolves them from .env
    files['/srv/app/docker-compose.yml'] = 'services:\n  web:\n    image: ${REG}/api:1.0\n';
    files['/srv/app/.env'] = 'REG=reg.example.com\n';
    r = await post('update-tag', { ...base, newTag: '1.1' });
    assert.strictEqual(r.status, 200, await r.text());
    await settle();
    assert.strictEqual(popReport().imageRef, 'reg.example.com/api:1.1');

    // an edit refused before any deploy (no tag to replace) isn't a failed deployment
    files['/srv/app/docker-compose.yml'] = 'services:\n  web:\n    image: reg/api\n';
    r = await post('update-tag', { ...base, newTag: '2.0' });
    assert.strictEqual(r.status, 500);
    await settle();
    assert.strictEqual(reports.length, 0);

    // pull-recreate reads the ref before pulling (env mode)
    files['/srv/app/docker-compose.yml'] = compose('reg:5000/api:${TAG:-latest}');
    files['/srv/app/.env'] = 'TAG=mutable\n';
    r = await post('pull-recreate', base);
    assert.strictEqual(r.status, 200, await r.text());
    await settle();
    assert.deepStrictEqual(popReport(), { env: 'stage', container: 'web', imageRef: 'reg:5000/api:mutable', oldTag: null, success: true });

    // a failed pull is reported as failed, for the ref that was being pulled
    fail.cmd = ' pull ';
    r = await post('pull-recreate', base);
    assert.strictEqual(r.status, 500);
    await settle();
    assert.deepStrictEqual(popReport(), { env: 'stage', container: 'web', imageRef: 'reg:5000/api:mutable', oldTag: null, success: false, unknown: false });
    fail.cmd = null;

    // image refs resolved from .env and compose defaults
    const cases = [
      ['${REG}/team/api:${TAG}', 'REG=reg.example.com\nTAG=7.1\n', 'reg.example.com/team/api:7.1'],
      ['reg/api:${TAG:-1.2}', 'OTHER=x\n', 'reg/api:1.2'],
      ['reg/api:${TAG-1.3}', '', 'reg/api:1.3'],
      ['reg/api:${TAG:-x${SUF}}', 'SUF=9\n', 'reg/api:x9'],
      ['reg:5000/api', '', 'reg:5000/api:latest'],
      ['${REG:-reg:5000}/api:2.0', '', 'reg:5000/api:2.0'],
      ['reg/api:${TAG}', 'VERSION=3.4\nTAG=${VERSION:-1.0}\n', 'reg/api:3.4'],
      ['reg/api:${A}', 'A=${B}\nB=${A}\n', null], // a cycle resolves to nothing
    ];
    for (const [image, env, want] of cases) {
      files['/srv/app/docker-compose.yml'] = compose(image);
      files['/srv/app/.env'] = env;
      r = await post('pull-recreate', base);
      assert.strictEqual(r.status, 200, `${image}: ${await r.text()}`);
      await settle();
      if (want === null) { assert.strictEqual(reports.length, 0, image); continue; }
      assert.strictEqual(popReport()?.imageRef, want, image);
    }

    // unresolvable variables and digest pins: not reported (the deploy still succeeds)
    for (const image of ['${MISSING}/api:1.0', 'reg/api@sha256:abc']) {
      files['/srv/app/docker-compose.yml'] = compose(image);
      files['/srv/app/.env'] = '';
      r = await post('pull-recreate', base);
      assert.strictEqual(r.status, 200, image);
      await settle();
      assert.strictEqual(reports.length, 0, image);
    }

    // a timed-out deploy is reported as unknown, not failed
    files['/srv/app/docker-compose.yml'] = compose('reg:5000/api:${TAG:-latest}');
    files['/srv/app/.env'] = 'TAG=mutable\n';
    fail.cmd = 'up -d'; fail.timedOut = true;
    r = await post('pull-recreate', base);
    assert.strictEqual(r.status, 500);
    await settle();
    assert.deepStrictEqual(popReport(), { env: 'stage', container: 'web', imageRef: 'reg:5000/api:mutable', oldTag: null, success: false, unknown: true });
    r = await post('update-tag', { ...base, newTag: '6.0' });
    assert.strictEqual(r.status, 500);
    await settle();
    const timedOut = popReport();
    assert.strictEqual(timedOut.unknown, true);
    assert.strictEqual(timedOut.success, false);
    fail.cmd = null; fail.timedOut = false;
    // a timed-out file write in update-tag never reached `up`: failed, not unknown
    fail.writeTimeout = true;
    r = await post('update-tag', { ...base, newTag: '7.0' });
    assert.strictEqual(r.status, 500);
    await settle();
    const writeTimeout = popReport();
    assert.strictEqual(writeTimeout.success, false);
    assert.strictEqual(writeTimeout.unknown, false);
    fail.writeTimeout = false;

    // pull-recreate with Jira off: no extra read, nothing reported; a Jira
    // check that throws doesn't fail the deploy either
    for (const active of [false, 'throw']) {
      jiraStub.active = active;
      r = await post('pull-recreate', base);
      assert.strictEqual(r.status, 200, `${active}: ${await r.text()}`);
      await settle();
      assert.strictEqual(reports.length, 0, String(active));
    }
    jiraStub.active = true;

    // a timed-out pull deployed nothing: failed, not unknown
    fail.cmd = ' pull '; fail.timedOut = true;
    r = await post('pull-recreate', base);
    assert.strictEqual(r.status, 500);
    await settle();
    const pullTimeout = popReport();
    assert.strictEqual(pullTimeout.success, false);
    assert.strictEqual(pullTimeout.unknown, false);
    fail.cmd = null; fail.timedOut = false;

    // a reporter that throws never changes the response
    files['/srv/app/docker-compose.yml'] = compose('reg:5000/api:${TAG:-latest}');
    files['/srv/app/.env'] = 'TAG=mutable\n';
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
