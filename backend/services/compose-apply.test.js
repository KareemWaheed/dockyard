const assert = require('assert');
const { readOptionalFile, applyComposeChange } = require('./compose-apply');

// In-memory stand-in for the SSH layer: `files` is the remote disk.
function fakeRemote(initial, { failOn = [], failWrite = null, failRestore = false } = {}) {
  const files = { ...initial };
  const log = [];
  let writes = 0;
  const exec = async (_conn, cmd) => {
    log.push(cmd);
    const rm = /^rm -f '(.+)'$/.exec(cmd);
    if (rm) { delete files[rm[1]]; return ''; }
    const hit = failOn.find((s) => cmd.includes(s));
    if (hit) throw new Error(`Command failed (exit 1): ${hit} error`);
    return '';
  };
  const writeFile = async (_conn, p, content) => {
    writes += 1;
    log.push(`write ${p}`);
    if (failWrite === p && writes === 1) { files[p] = ''; throw new Error('disk full'); }
    if (failRestore && writes > 1) throw new Error('connection lost');
    files[p] = content;
  };
  return { files, log, ssh: { conn: {}, exec, writeFile } };
}

const DC = 'docker compose';
const STACK = '/srv/sso/docker-compose.yml';
const ENV = '/srv/sso/.env';
const base = { dc: DC, stackPath: STACK, upArgs: "'web'" };

(async () => {
  // readOptionalFile: missing -> null, other failures are thrown
  assert.strictEqual(await readOptionalFile(async () => { throw new Error('Command failed (exit 1): cat: /x: No such file or directory'); }, {}, '/x'), null);
  await assert.rejects(readOptionalFile(async () => { throw new Error('Timed out'); }, {}, '/x'), /Timed out/);
  assert.strictEqual(await readOptionalFile(async () => 'A=1\n', {}, '/x'), 'A=1\n');

  // success: write, validate, up — in that order
  let r = fakeRemote({ [STACK]: 'old' });
  await applyComposeChange(r.ssh, { ...base, files: [{ path: STACK, previous: 'old', next: 'new' }] });
  assert.deepStrictEqual(r.log, [`write ${STACK}`, `${DC} -f '${STACK}' config -q`, `${DC} -f '${STACK}' up -d 'web'`]);
  assert.strictEqual(r.files[STACK], 'new');

  // config -q fails: both files restored, up never runs, .env that did not exist is removed
  r = fakeRemote({ [STACK]: 'old' }, { failOn: ['config -q'] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [
      { path: ENV, previous: null, next: 'A=1\n' },
      { path: STACK, previous: 'old', next: 'broken' },
    ] }),
    (err) => /check failed/.test(err.message) && /config -q error/.test(err.message) && /restored/.test(err.message),
  );
  assert.deepStrictEqual(r.files, { [STACK]: 'old' }, 'compose restored, new .env removed');
  assert.ok(!r.log.some((c) => c.includes(' up -d')), 'up not run after a failed check');

  // up fails: previous content restored, error names the up failure
  r = fakeRemote({ [STACK]: 'old', [ENV]: 'T=1\n' }, { failOn: [' up -d'] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: ENV, previous: 'T=1\n', next: 'T=2\n' }] }),
    (err) => /Deploy failed/.test(err.message) && /up -d error/.test(err.message) && /restored/.test(err.message),
  );
  assert.strictEqual(r.files[ENV], 'T=1\n');

  // up fails and the restore fails too: both errors reported
  r = fakeRemote({ [STACK]: 'old' }, { failOn: [' up -d'], failRestore: true });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: STACK, previous: 'old', next: 'new' }] }),
    (err) => /up -d error/.test(err.message) && /Restoring the previous files also failed/.test(err.message) && /connection lost/.test(err.message),
  );

  // a failed write is undone too (the redirect may already have truncated the file)
  r = fakeRemote({ [STACK]: 'old' }, { failWrite: STACK });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: STACK, previous: 'old', next: 'new' }] }),
    /Writing .* failed: disk full/,
  );
  assert.strictEqual(r.files[STACK], 'old');
  assert.ok(!r.log.some((c) => c.includes('config -q')), 'no check or up after a failed write');

  console.log('compose-apply tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
