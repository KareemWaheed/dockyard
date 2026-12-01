const assert = require('assert');
const { readOptionalFile, applyComposeChange } = require('./compose-apply');

// In-memory stand-in for the SSH layer: `files` is the remote disk.
// failWrite: the first write to that path fails (after truncating it).
// onCheck(files): runs when `config -q` is executed, before any failOn check.
function fakeRemote(initial, { failOn = [], failWrite = null, failRestore = false, onCheck = null } = {}) {
  const files = { ...initial };
  const log = [];
  let writes = 0;
  let writeFailed = false;
  const waits = []; // the local wait (timeoutMs) each command was given
  const exec = async (_conn, cmd, opts) => {
    log.push(cmd);
    waits.push(opts?.timeoutMs);
    const custom = failOn.find((f) => typeof f === 'object' && cmd.includes(f.match));
    if (custom) throw Object.assign(new Error(custom.message), custom.props);
    const probe = /^if \[ -e '(.+?)' \]; then cat /.exec(cmd); // readOptionalFile: exit 3 when missing
    if (probe) { if (probe[1] in files) return files[probe[1]]; throw Object.assign(new Error('Command failed (exit 3): '), { exitCode: 3 }); }
    const rm = /^rm -f '(.+)'$/.exec(cmd);
    if (rm) { delete files[rm[1]]; return ''; }
    if (onCheck && cmd.includes('config -q')) onCheck(files);
    const hit = failOn.find((s) => typeof s === 'string' && cmd.includes(s));
    if (hit) throw new Error(`Command failed (exit 1): ${hit} error`);
    return '';
  };
  const readFile = async (_conn, p) => {
    if (p in files) return files[p];
    throw new Error(`Command failed (exit 1): cat: ${p}: No such file or directory`);
  };
  const writeFile = async (_conn, p, content) => {
    writes += 1;
    log.push(`write ${p}`);
    if (failWrite === p && !writeFailed) { writeFailed = true; files[p] = ''; throw new Error('disk full'); }
    if (failRestore && writes > 1) throw new Error('connection lost');
    files[p] = content;
  };
  return { files, log, waits, ssh: { conn: {}, exec, readFile, writeFile } };
}

const DC = 'docker compose';
const STACK = '/srv/sso/docker-compose.yml';
const ENV = '/srv/sso/.env';
const base = { dc: DC, stackPath: STACK, upArgs: "'web'" };

(async () => {
  // readOptionalFile: missing -> null, other failures are thrown
  // One command: cat when it exists, exit 3 only when it does not AND its directory exists
  // and can be entered, exit 4 otherwise. Decided by exit code, whatever the message says.
  const exitWith = (code, text) => async () => { throw Object.assign(new Error(`Command failed (exit ${code}): ${text}`), { exitCode: code }); };
  const probes = [];
  assert.strictEqual(await readOptionalFile({ exec: async (_c, cmd) => { probes.push(cmd); return exitWith(3, '')(); } }, {}, "/x/it's/.env"), null);
  assert.deepStrictEqual(probes, ["if [ -e '/x/it'\\''s/.env' ]; then cat '/x/it'\\''s/.env'; elif [ -L '/x/it'\\''s/.env' ]; then exit 5; elif [ -d '/x/it'\\''s' ] && [ -x '/x/it'\\''s' ]; then exit 3; else exit 4; fi"], 'paths are shell-quoted');
  assert.strictEqual(await readOptionalFile({ exec: exitWith(3, 'Datei oder Verzeichnis nicht gefunden') }, {}, '/x/.env'), null);
  // `test -e` also fails for a file in a directory we cannot enter: not "missing", thrown.
  await assert.rejects(readOptionalFile({ exec: exitWith(4, '') }, {}, '/x/.env'), /Cannot read \/x\/\.env: its directory is missing or not accessible/);
  // A symlink to a missing file is refused: the next write would follow it out of the stack dir.
  await assert.rejects(readOptionalFile({ exec: exitWith(5, '') }, {}, '/x/.env'), /\/x\/\.env is a symlink to a missing file/);
  await assert.rejects(readOptionalFile({ exec: exitWith(1, 'No such file or directory') }, {}, '/x/.env'), /exit 1/, 'cat failing is thrown');
  await assert.rejects(readOptionalFile({ exec: exitWith(255, 'No such file or directory') }, {}, '/x/.env'), /exit 255/);
  await assert.rejects(readOptionalFile({ exec: async () => { throw new Error('Timed out'); } }, {}, '/x/.env'), /Timed out/);
  assert.strictEqual(await readOptionalFile({ exec: async () => 'A=1\n' }, {}, '/x/.env'), 'A=1\n');
  assert.strictEqual(await readOptionalFile({ exec: async () => '' }, {}, '/x/.env'), '', 'an empty file is not a missing file');

  // The same command through a real POSIX shell, when one is available.
  const { spawnSync } = require('child_process');
  if (spawnSync('sh', ['-c', 'exit 0']).status !== 0) {
    console.log('compose-apply: real-shell readOptionalFile checks SKIPPED (no sh found)');
  } else {
    const fs = require('fs');
    const os = require('os');
    const dir = fs.mkdtempSync(require('path').join(os.tmpdir(), 'dockyard-optional-')).replace(/\\/g, '/');
    const shExec = async (_c, cmd) => {
      const out = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
      if (out.status !== 0) throw Object.assign(new Error(`Command failed (exit ${out.status}): ${out.stderr}`), { exitCode: out.status });
      return out.stdout;
    };
    try {
      assert.strictEqual(await readOptionalFile({ exec: shExec }, {}, `${dir}/.env`), null, 'missing file in an existing directory');
      fs.writeFileSync(`${dir}/.env`, 'T=1\n');
      assert.strictEqual(await readOptionalFile({ exec: shExec }, {}, `${dir}/.env`), 'T=1\n');
      await assert.rejects(readOptionalFile({ exec: shExec }, {}, `${dir}/nope/.env`), /directory is missing or not accessible/);
      let linked = false;
      try { fs.symlinkSync(`${dir}/target-missing`, `${dir}/link.env`); linked = true; } catch { console.log('compose-apply: real-shell symlink check SKIPPED (cannot create symlinks here)'); }
      if (linked) await assert.rejects(readOptionalFile({ exec: shExec }, {}, `${dir}/link.env`), /symlink to a missing file/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // success: write, validate, up — in that order
  let r = fakeRemote({ [STACK]: 'old' });
  await applyComposeChange(r.ssh, { ...base, files: [{ path: STACK, previous: 'old', next: 'new' }] });
  // The server's own `timeout` stops them; the local wait is 60s longer than that.
  assert.deepStrictEqual(r.log, [
    `write ${STACK}`,
    `timeout --kill-after=30s 60s ${DC} -f '${STACK}' config -q`,
    `timeout --kill-after=30s 900s ${DC} -f '${STACK}' up -d 'web'`,
  ]);
  assert.deepStrictEqual(r.waits, [120000, 960000]);
  assert.strictEqual(r.files[STACK], 'new');

  // up killed by the server's timeout (exit 124 or 137): files restored, message says so.
  for (const exitCode of [124, 137]) {
    r = fakeRemote({ [STACK]: 'old' }, { failOn: [{ match: ' up -d', message: `Command failed (exit ${exitCode}): `, props: { exitCode } }] });
    await assert.rejects(
      applyComposeChange(r.ssh, { ...base, upSeconds: 300, files: [{ path: STACK, previous: 'old', next: 'new' }] }),
      (err) => /^Deploy failed: Exit (124|137): probably stopped by the server's 300s timeout\./.test(err.message) && /previous files were restored/.test(err.message),
    );
    assert.strictEqual(r.files[STACK], 'old', `exit ${exitCode}: restored`);
    assert.ok(r.log.includes(`timeout --kill-after=30s 300s ${DC} -f '${STACK}' up -d 'web'`));
  }
  // config -q killed by the server's timeout: restored, nothing deployed.
  r = fakeRemote({ [STACK]: 'old' }, { failOn: [{ match: 'config -q', message: 'Command failed (exit 124): ', props: { exitCode: 124 } }] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: STACK, previous: 'old', next: 'new' }] }),
    (err) => /nothing was deployed: Exit 124: probably stopped by the server's 60s timeout/.test(err.message),
  );
  assert.strictEqual(r.files[STACK], 'old');
  // No answer at all within the local wait: the outcome of up is unknown, so the files are
  // left as written and the error says to check the stack.
  r = fakeRemote({ [STACK]: 'old' }, { failOn: [{ match: ' up -d', message: 'Command timed out after 960s and was abandoned; check the server', props: { timedOut: true } }] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: STACK, previous: 'old', next: 'new' }] }),
    (err) => /^Deploy outcome unknown: the server did not answer within 960s/.test(err.message) && /left as written \(not rolled back\); check the stack/.test(err.message),
  );
  assert.strictEqual(r.files[STACK], 'new', 'not restored when the outcome is unknown');

  // config -q fails: both files restored, up never runs, .env that did not exist is removed
  r = fakeRemote({ [STACK]: 'old' }, { failOn: ['config -q'] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [
      { path: ENV, previous: null, next: 'A=1\n' },
      { path: STACK, previous: 'old', next: 'broken' },
    ] }),
    (err) => /check failed/.test(err.message) && /config -q error/.test(err.message) && /restored/.test(err.message) && !/containers already recreated/.test(err.message),
  );
  assert.deepStrictEqual(r.files, { [STACK]: 'old' }, 'compose restored, new .env removed');
  assert.ok(!r.log.some((c) => c.includes(' up -d')), 'up not run after a failed check');

  // up fails: previous content restored, error names the up failure
  r = fakeRemote({ [STACK]: 'old', [ENV]: 'T=1\n' }, { failOn: [' up -d'] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: ENV, previous: 'T=1\n', next: 'T=2\n' }] }),
    (err) => /Deploy failed/.test(err.message) && /up -d error/.test(err.message) && /restored/.test(err.message)
      && /containers already recreated by up keep the new settings; check the running stack/.test(err.message),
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

  // a write that does not answer in time: its outcome is unknown (the remote write may still land
  // after a restore), so nothing is restored and the error says to check the files
  r = fakeRemote({ [STACK]: 'old', [ENV]: 'T=1\n' });
  const realWrite = r.ssh.writeFile;
  r.ssh.writeFile = async (c, p, content) => {
    if (p === STACK) throw Object.assign(new Error('Command timed out after 900s and was abandoned; check the server'), { timedOut: true });
    return realWrite(c, p, content);
  };
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [
      { path: ENV, previous: 'T=1\n', next: 'T=2\n' },
      { path: STACK, previous: 'old', next: 'new' },
    ] }),
    (err) => /^Write outcome unknown: writing \/srv\/sso\/docker-compose\.yml did not answer in time and may still complete, so nothing was restored\. \/srv\/sso\/\.env was fully written\. Check \/srv\/sso\/\.env and \/srv\/sso\/docker-compose\.yml by hand\./.test(err.message),
  );
  assert.strictEqual(r.files[ENV], 'T=2\n', 'nothing restored: a late write could otherwise leave the stack half-changed');
  assert.ok(!r.log.includes(`write ${STACK}`) && r.log.filter((c) => c === `write ${ENV}`).length === 1, 'no restore writes');
  // the permission step (touch/chmod) timing out: it may still complete too, so the same
  r = fakeRemote({ [STACK]: 'old' }, { failOn: [{ match: 'touch ', message: 'Command timed out after 900s and was abandoned; check the server', props: { timedOut: true } }] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: STACK, previous: 'old', next: 'new' }, { path: ENV, previous: null, next: 'A=1\n', createMode: '600' }] }),
    (err) => /^Write outcome unknown: preparing \/srv\/sso\/\.env did not answer in time .*\/srv\/sso\/docker-compose\.yml was fully written/.test(err.message),
  );
  assert.strictEqual(r.files[STACK], 'new', 'left as written');
  assert.ok(!r.log.some((c) => c.includes('config -q')), 'no check or up');
  // readOptionalFile passes exec options through, and keeps the exit code on its own errors
  let seenOpts;
  await readOptionalFile({ exec: async (_c, _cmd, o) => { seenOpts = o; return 'x'; } }, {}, '/x/.env', { timeoutMs: 5 });
  assert.deepStrictEqual(seenOpts, { timeoutMs: 5 });
  await assert.rejects(readOptionalFile({ exec: async () => { throw Object.assign(new Error('Command failed (exit 4): '), { exitCode: 4 }); } }, {}, '/x/.env'), (err) => err.exitCode === 4);

  // a new .env (previous === null) and up fails: the .env is removed
  r = fakeRemote({ [STACK]: 'old' }, { failOn: [' up -d'] });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: ENV, previous: null, next: 'A=1\n' }] }),
    /Deploy failed/,
  );
  assert.deepStrictEqual(r.files, { [STACK]: 'old' }, 'created .env removed');

  // two files, the second write fails: both are restored, nothing is checked or deployed
  r = fakeRemote({ [STACK]: 'old', [ENV]: 'T=1\n' }, { failWrite: STACK });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [
      { path: ENV, previous: 'T=1\n', next: 'T=2\n' },
      { path: STACK, previous: 'old', next: 'new' },
    ] }),
    (err) => err.message.includes(`Writing ${STACK} failed: disk full`) && /restored/.test(err.message),
  );
  assert.deepStrictEqual(r.files, { [STACK]: 'old', [ENV]: 'T=1\n' }, 'first file restored too');
  assert.ok(!r.log.some((c) => c.includes('config -q')), 'no check after a failed write');

  // a file changed by someone else after this call wrote it is left alone; the rest is restored
  r = fakeRemote({ [STACK]: 'old', [ENV]: 'T=1\n' }, { failOn: ['config -q'], onCheck: (files) => { files[ENV] = 'T=9\n'; } });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [
      { path: ENV, previous: 'T=1\n', next: 'T=2\n' },
      { path: STACK, previous: 'old', next: 'new' },
    ] }),
    (err) => err.message.includes(`${ENV} changed since this action wrote it; left as is`)
      && /other files were restored/.test(err.message)
      && !/The previous files were restored/.test(err.message),
  );
  assert.deepStrictEqual(r.files, { [STACK]: 'old', [ENV]: 'T=9\n' }, 'later edit kept, own edit undone');

  // a .env this call created and someone else then rewrote is not removed
  r = fakeRemote({ [STACK]: 'old' }, { failOn: [' up -d'], onCheck: (files) => { files[ENV] = 'B=2\n'; } });
  await assert.rejects(
    applyComposeChange(r.ssh, { ...base, files: [{ path: ENV, previous: null, next: 'A=1\n' }] }),
    /changed since this action wrote it; left as is/,
  );
  assert.strictEqual(r.files[ENV], 'B=2\n');

  console.log('compose-apply tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
