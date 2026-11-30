const assert = require('assert');
const { EventEmitter } = require('events');
const { exec } = require('./ssh');

// A fake ssh2 connection: exec() hands back a stream that emits the given chunks.
function fakeConn({ stdout = [], stderr = [], code = 0 }) {
  return {
    exec(_command, cb) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      cb(null, stream);
      setImmediate(() => {
        for (const c of stdout) stream.emit('data', c);
        for (const c of stderr) stream.stderr.emit('data', c);
        stream.emit('close', code);
      });
    },
  };
}

(async () => {
  // A multibyte character split across two chunks is decoded intact.
  const text = '# تعليق ✓\nservices: {}\n';
  const bytes = Buffer.from(text, 'utf8');
  const cut = bytes.indexOf(Buffer.from('ع', 'utf8')) + 1; // in the middle of a 2-byte character
  assert.strictEqual(await exec(fakeConn({ stdout: [bytes.subarray(0, cut), bytes.subarray(cut)] }), 'cat x'), text);
  // Every byte in its own chunk, including the 3-byte ✓.
  const oneByOne = [...bytes].map((b) => Buffer.from([b]));
  assert.strictEqual(await exec(fakeConn({ stdout: oneByOne }), 'cat x'), text);

  // stderr is decoded the same way, and the exit code is kept on the error.
  const msg = Buffer.from('cat: ملف: No such file or directory', 'utf8');
  const errCut = msg.indexOf(Buffer.from('ل', 'utf8')) + 1;
  await assert.rejects(
    exec(fakeConn({ stderr: [msg.subarray(0, errCut), msg.subarray(errCut)], code: 1 }), 'cat x'),
    (err) => err.exitCode === 1 && err.message === `Command failed (exit 1): ${msg.toString('utf8')}`,
  );
  await assert.rejects(exec(fakeConn({ code: 2 }), 'x'), (err) => err.exitCode === 2);

  // A command that never finishes is abandoned after the timeout: the stream is closed and
  // the call rejects, so nothing waiting on it (the stack lock) hangs forever.
  let closed = 0;
  const hung = {
    exec(_command, cb) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.close = () => { closed += 1; setImmediate(() => stream.emit('close', null)); };
      cb(null, stream);
    },
  };
  const started = Date.now();
  await assert.rejects(exec(hung, 'docker compose up -d --pull always', { timeoutMs: 50 }), (err) => /timed out after 50ms and was abandoned/.test(err.message) && !err.message.includes('docker'));
  assert.ok(Date.now() - started < 2000, 'rejected promptly');
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(closed, 1, 'stream closed once');
  // A channel that never opens (exec never calls back) times out too, flagged as timedOut.
  await assert.rejects(exec({ exec() {} }, 'x', { timeoutMs: 30 }), (err) => err.timedOut === true && /timed out after 30ms/.test(err.message));
  // A late callback after the timeout closes the channel it was handed and changes nothing.
  let lateCb;
  let lateClosed = 0;
  await assert.rejects(exec({ exec(_c, cb) { lateCb = cb; } }, 'x', { timeoutMs: 30 }), /timed out/);
  const late = new EventEmitter();
  late.stderr = new EventEmitter();
  late.close = () => { lateClosed += 1; };
  lateCb(null, late);
  assert.strictEqual(lateClosed, 1);
  // A channel error before the timeout rejects with that error.
  await assert.rejects(exec({ exec(_c, cb) { cb(new Error('channel open failed')); } }, 'x', { timeoutMs: 1000 }), /channel open failed/);

  // At most MAX_CHANNELS_PER_CONNECTION channels at once per connection; the rest queue.
  {
    const { MAX_CHANNELS_PER_CONNECTION: max } = require('./ssh');
    let open = 0;
    let peak = 0;
    const pending = [];
    const conn = {
      exec(_c, cb) {
        open += 1;
        peak = Math.max(peak, open);
        const ch = new EventEmitter();
        ch.stderr = new EventEmitter();
        ch.close = () => {};
        cb(null, ch);
        pending.push(() => { open -= 1; ch.emit('data', Buffer.from('ok')); ch.emit('close', 0); });
      },
    };
    const runs = Array.from({ length: max + 4 }, (_, i) => exec(conn, `cmd ${i}`));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(open, max, 'only max channels open');
    while (pending.length) { pending.shift()(); await new Promise((r) => setImmediate(r)); }
    assert.deepStrictEqual(await Promise.all(runs), runs.map(() => 'ok'));
    assert.strictEqual(peak, max);
    // a failed command frees its slot too (a leaked slot would hang the loop past max)
    const failing = { exec(_c, cb) { cb(new Error('channel open failed')); } };
    for (let i = 0; i < max + 2; i++) await assert.rejects(exec(failing, 'x'), /channel open failed/);
  }

  // A log stream holding slots (acquireChannel) makes exec wait until it releases one.
  {
    const { MAX_CHANNELS_PER_CONNECTION: max, acquireChannel, releaseChannel } = require('./ssh');
    const conn = {
      exec(_c, cb) {
        const ch = new EventEmitter();
        ch.stderr = new EventEmitter();
        ch.close = () => {};
        cb(null, ch);
        setImmediate(() => { ch.emit('data', Buffer.from('ran')); ch.emit('close', 0); });
      },
    };
    for (let i = 0; i < max; i++) await acquireChannel(conn);
    let done = false;
    const run = exec(conn, 'x').then((v) => { done = true; return v; });
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(done, false, 'waits while every slot is held');
    releaseChannel(conn);
    assert.strictEqual(await run, 'ran');
    for (let i = 1; i < max; i++) releaseChannel(conn);
  }

  // The default is generous (15 minutes).
  assert.strictEqual(require('./ssh').DEFAULT_EXEC_TIMEOUT_MS, 15 * 60 * 1000);

  // writeFile sends the content on stdin; the command line (visible in ps) never carries it.
  {
    const { writeFile, writeFileCommand } = require('./ssh');
    const seen = [];
    const writer = (code = 0) => ({
      exec(command, cb) {
        const stream = new EventEmitter();
        stream.stderr = new EventEmitter();
        stream.end = (input) => {
          seen.push({ command, input: Buffer.from(input).toString('utf8') });
          setImmediate(() => { if (code) stream.stderr.emit('data', Buffer.from('cat: /x: Permission denied')); stream.emit('close', code); });
        };
        cb(null, stream);
      },
    });
    const secret = "DB_PASSWORD='p$ss #1 ✓'\n";
    await writeFile(writer(), "/srv/app/it's/.env", secret);
    assert.deepStrictEqual(seen, [{ command: writeFileCommand("/srv/app/it's/.env", Buffer.byteLength(secret)), input: secret }]);
    assert.ok(seen[0].command.includes("'/srv/app/it'\\''s/.env'"), 'path shell-quoted');
    assert.ok(!seen[0].command.includes('p$ss') && !seen[0].command.includes(Buffer.from(secret).toString('base64')), 'content not in argv');
    await assert.rejects(writeFile(writer(1), '/x', 'y'), (err) => err.exitCode === 1 && /Permission denied/.test(err.message));

    // The real command through a POSIX shell: content replaced via temp file + mv, mode kept,
    // a symlinked target written through (the link survives), no temp file left behind.
    const { spawnSync } = require('child_process');
    if (spawnSync('sh', ['-c', 'exit 0']).status !== 0) {
      console.log('ssh: real-shell writeFile checks SKIPPED (no sh found)');
    } else {
      const fs = require('fs');
      const os = require('os');
      const pathMod = require('path');
      const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'dockyard-write-')).replace(/\\/g, '/');
      const run = (target, input, len = Buffer.byteLength(input)) => spawnSync('sh', ['-c', writeFileCommand(target, len)], { input, encoding: 'utf8' });
      try {
        fs.writeFileSync(`${dir}/.env`, 'OLD=1\n');
        fs.chmodSync(`${dir}/.env`, 0o600);
        let out = run(`${dir}/.env`, "NEW='x y'\n");
        assert.strictEqual(out.status, 0, out.stderr);
        assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n");
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(`${dir}/.env`).mode & 0o777, 0o600, 'mode kept');
        // a short read (connection dropped: fewer bytes than announced) leaves the target untouched
        out = run(`${dir}/.env`, 'PART', 99);
        assert.notStrictEqual(out.status, 0, 'refused when the byte count does not match');
        assert.match(out.stderr, /short write/, 'says why');
        assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n", 'target unchanged');
        let linked = false;
        try { fs.writeFileSync(`${dir}/real.env`, 'A=1\n'); fs.symlinkSync(`${dir}/real.env`, `${dir}/link.env`); linked = fs.lstatSync(`${dir}/link.env`).isSymbolicLink(); } catch { /* no symlinks here */ }
        if (linked) {
          out = run(`${dir}/link.env`, 'A=2\n');
          assert.strictEqual(out.status, 0, out.stderr);
          assert.ok(fs.lstatSync(`${dir}/link.env`).isSymbolicLink(), 'the link is kept');
          assert.strictEqual(fs.readFileSync(`${dir}/real.env`, 'utf8'), 'A=2\n', 'written through to the target');
        } else console.log('ssh: real-shell symlink write check SKIPPED (cannot create symlinks here)');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  console.log('ssh exec tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
