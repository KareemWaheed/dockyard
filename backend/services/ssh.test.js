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

    // The real command through a POSIX shell: content copied in place from a size-checked temp
    // file, mode kept, a symlinked target written through (the link survives), and no temp file
    // left behind in $TMPDIR (a dedicated, empty one) on success or on any failure.
    const { spawnSync } = require('child_process');
    if (spawnSync('sh', ['-c', 'exit 0']).status !== 0) {
      console.log('ssh: real-shell writeFile checks SKIPPED (no sh found)');
    } else {
      const fs = require('fs');
      const os = require('os');
      const pathMod = require('path');
      const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'dockyard-write-')).replace(/\\/g, '/');
      const tmpDir = `${dir}/tmp`;
      fs.mkdirSync(tmpDir);
      const env = { ...process.env, TMPDIR: tmpDir };
      // `prefix` runs before the command in the same shell (e.g. a function that replaces a tool).
      const run = (target, input, len = Buffer.byteLength(input), prefix = '') => spawnSync('sh', ['-c', `${prefix}${writeFileCommand(target, len)}`], { input, encoding: 'utf8', env });
      const tmpLeft = () => fs.readdirSync(tmpDir);
      try {
        // Positive control: mktemp in this shell really creates its files in our TMPDIR, so the
        // "nothing left" checks below are not vacuous.
        const probe = spawnSync('sh', ['-c', 'mktemp'], { encoding: 'utf8', env });
        assert.strictEqual(probe.status, 0, probe.stderr);
        assert.strictEqual(tmpLeft().length, 1, 'mktemp uses TMPDIR');
        for (const f of tmpLeft()) fs.rmSync(`${tmpDir}/${f}`);

        fs.writeFileSync(`${dir}/.env`, 'OLD=1\n');
        fs.chmodSync(`${dir}/.env`, 0o600);
        let out = run(`${dir}/.env`, "NEW='x y'\n");
        assert.strictEqual(out.status, 0, out.stderr);
        assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n");
        if (process.platform !== 'win32') assert.strictEqual(fs.statSync(`${dir}/.env`).mode & 0o777, 0o600, 'mode kept');
        assert.deepStrictEqual(tmpLeft(), [], 'no temp file left after success');
        // a short read (connection dropped: fewer bytes than announced) leaves the target untouched
        out = run(`${dir}/.env`, 'PART', 99);
        assert.notStrictEqual(out.status, 0, 'refused when the byte count does not match');
        assert.match(out.stderr, /short write/, 'says why');
        assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n", 'target unchanged');
        assert.deepStrictEqual(tmpLeft(), [], 'no temp file left after a short write');
        // the in-place copy fails part-way (disk full, I/O error): `cat "$tmp"` is replaced by one
        // that writes a few bytes and fails. The target was truncated and half-written by then;
        // the saved copy is put back.
        const failingCopy = 'cat() { if [ "$1" = "$tmp" ]; then printf HALF; return 1; fi; command cat "$@"; }; ';
        out = run(`${dir}/.env`, 'NEWER=1\n', undefined, failingCopy);
        assert.notStrictEqual(out.status, 0, 'a failed copy fails the write');
        assert.match(out.stderr, /writing failed part-way; the previous content was restored/);
        assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n", 'previous content restored');
        assert.deepStrictEqual(tmpLeft(), [], 'no temp file left after a failed copy');
        // the same failure on a file that did not exist: the half-written file is removed
        out = run(`${dir}/new.env`, 'NEWER=1\n', undefined, failingCopy);
        assert.notStrictEqual(out.status, 0);
        assert.ok(!fs.existsSync(`${dir}/new.env`), 'no half-written new file');
        assert.match(out.stderr, /writing failed part-way; the half-written new file was removed/, 'no "previous content" claimed for a new file');
        assert.deepStrictEqual(tmpLeft(), [], 'no temp file left');
        // the shell is killed (dropped connection: SIGHUP/TERM) in the middle of the in-place copy:
        // the trap puts the saved content back before deleting the backup
        const killedCopy = 'cat() { if [ "$1" = "$tmp" ]; then printf HALF; kill -TERM $$; return 0; fi; command cat "$@"; }; ';
        out = run(`${dir}/.env`, 'NEWER=1\n', undefined, killedCopy);
        assert.notStrictEqual(out.status, 0, 'a killed copy fails the write');
        assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n", 'previous content restored by the trap');
        assert.deepStrictEqual(tmpLeft(), [], 'no temp file left after a killed copy');
        // the same on a file that did not exist: the half-written file is removed
        out = run(`${dir}/killed-new.env`, 'NEWER=1\n', undefined, killedCopy);
        assert.notStrictEqual(out.status, 0);
        assert.ok(!fs.existsSync(`${dir}/killed-new.env`), 'no half-written new file');
        assert.deepStrictEqual(tmpLeft(), [], 'no temp file left');
        // the copy fails and the restore fails too: said so, and the backup is kept (not deleted)
        const failingBoth = 'cat() { if [ "$1" = "$tmp" ] || [ "$1" = "$bak" ]; then printf HALF; return 1; fi; command cat "$@"; }; ';
        out = run(`${dir}/.env`, 'NEWER=1\n', undefined, failingBoth);
        assert.notStrictEqual(out.status, 0);
        assert.match(out.stderr, /restoring the previous content failed too; it is kept in /);
        assert.doesNotMatch(out.stderr, /was restored/);
        const kept = tmpLeft();
        assert.strictEqual(kept.length, 1, 'only the backup is left');
        assert.strictEqual(fs.readFileSync(`${tmpDir}/${kept[0]}`, 'utf8'), "NEW='x y'\n", 'it holds the previous content');
        fs.writeFileSync(`${dir}/.env`, "NEW='x y'\n");
        fs.rmSync(`${tmpDir}/${kept[0]}`);
        // a new file whose removal fails: no "previous content" is claimed and no empty backup is kept
        const failingNew = 'cat() { if [ "$1" = "$tmp" ]; then printf HALF; return 1; fi; command cat "$@"; }; rm() { if [ "$3" = "' + `${dir}/new2.env` + '" ]; then return 1; fi; command rm "$@"; }; ';
        out = run(`${dir}/new2.env`, 'NEWER=1\n', undefined, failingNew);
        assert.notStrictEqual(out.status, 0);
        assert.match(out.stderr, /writing failed part-way and the half-written new file .*new2\.env could not be removed/);
        assert.doesNotMatch(out.stderr, /kept in/);
        assert.deepStrictEqual(tmpLeft(), [], 'no empty backup left');
        fs.rmSync(`${dir}/new2.env`, { force: true });
        // killed during the copy and the restore fails: the backup is kept and its path is printed
        const killedBoth = 'cat() { if [ "$1" = "$tmp" ]; then printf HALF; kill -TERM $$; return 0; fi; if [ "$1" = "$bak" ]; then return 1; fi; command cat "$@"; }; ';
        out = run(`${dir}/.env`, 'NEWER=1\n', undefined, killedBoth);
        assert.notStrictEqual(out.status, 0);
        assert.match(out.stderr, /interrupted while writing and restoring the previous content failed too; it is kept in /);
        const keptOnSignal = tmpLeft();
        assert.strictEqual(keptOnSignal.length, 1, 'the backup is kept');
        assert.strictEqual(fs.readFileSync(`${tmpDir}/${keptOnSignal[0]}`, 'utf8'), "NEW='x y'\n");
        fs.writeFileSync(`${dir}/.env`, "NEW='x y'\n");
        fs.rmSync(`${tmpDir}/${keptOnSignal[0]}`);
        // a signal while the failure path restores: the trap restores (copying is still 1), it does not just delete the backup
        const killedInRestore = 'n=0; cat() { if [ "$1" = "$tmp" ]; then printf HALF; return 1; fi; if [ "$1" = "$bak" ] && [ "$n" = 0 ]; then n=1; kill -TERM $$; fi; command cat "$@"; }; ';
        out = run(`${dir}/.env`, 'NEWER=1\n', undefined, killedInRestore);
        assert.notStrictEqual(out.status, 0);
        assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n", 'restored');
        assert.deepStrictEqual(tmpLeft(), []);
        // a closed stderr (the channel is gone): the error message raises SIGPIPE, yet the restore has
        // already run, so the previous content is back and the command fails
        {
          const { spawn } = require('child_process');
          const failingCopyPipe = 'cat() { if [ "$1" = "$tmp" ]; then printf HALF; return 1; fi; command cat "$@"; }; ';
          const child = spawn('sh', ['-c', `${failingCopyPipe}${writeFileCommand(`${dir}/.env`, Buffer.byteLength('PIPE=1\n'))}`], { env, stdio: ['pipe', 'pipe', 'pipe'] });
          child.stderr.destroy(); // nobody reads stderr any more
          child.stdin.end('PIPE=1\n');
          const code = await new Promise((resolve) => child.on('close', (c, sig) => resolve(c ?? sig)));
          assert.notStrictEqual(code, 0, 'fails');
          assert.strictEqual(fs.readFileSync(`${dir}/.env`, 'utf8'), "NEW='x y'\n", 'restored despite the closed stderr');
          assert.deepStrictEqual(tmpLeft(), [], 'no temp file left');
        }
        // a closed stderr (SIGPIPE) cannot stop the restore: it runs before the message, and PIPE is trapped
        // INTERNALS.md shows the command one step per line: it must be exactly what is sent
        const docText = fs.readFileSync(pathMod.join(__dirname, '..', '..', 'INTERNALS.md'), 'utf8').replace(/\r\n/g, '\n');
        const docStart = docText.indexOf('cleanup() { if [ -n');
        const docBlock = docText.slice(docStart, docText.indexOf('cleanup; exit 0', docStart) + 'cleanup; exit 0'.length);
        const generated = writeFileCommand('/path/to/file', 0).replace(/'0'/g, "'N'").replace(/ 0 bytes/g, ' N bytes');
        assert.strictEqual(docBlock.split('\n').join('; '), generated, 'INTERNALS.md "Writing a file" matches writeFileCommand');
        const cmd = writeFileCommand('/t', 1);
        assert.ok(/trap onsignal HUP INT TERM PIPE;/.test(cmd), 'PIPE trapped');
        assert.ok(cmd.indexOf('if restore; then') < cmd.indexOf('writing failed part-way'), 'restore before the message');
        // a target whose directory does not exist: the copy cannot even open it
        out = run(`${dir}/missing-dir/.env`, 'X=1\n');
        assert.notStrictEqual(out.status, 0);
        assert.ok(!fs.existsSync(`${dir}/missing-dir`));
        assert.deepStrictEqual(tmpLeft(), [], 'no temp file left when the target cannot be opened');
        let linked = false;
        try { fs.writeFileSync(`${dir}/real.env`, 'A=1\n'); fs.symlinkSync(`${dir}/real.env`, `${dir}/link.env`); linked = fs.lstatSync(`${dir}/link.env`).isSymbolicLink(); } catch { /* no symlinks here */ }
        if (linked) {
          out = run(`${dir}/link.env`, 'A=2\n');
          assert.strictEqual(out.status, 0, out.stderr);
          assert.ok(fs.lstatSync(`${dir}/link.env`).isSymbolicLink(), 'the link is kept');
          assert.strictEqual(fs.readFileSync(`${dir}/real.env`, 'utf8'), 'A=2\n', 'written through to the target');
          assert.deepStrictEqual(tmpLeft(), [], 'no temp file left');
        } else console.log('ssh: real-shell symlink write check SKIPPED (cannot create symlinks here)');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  console.log('ssh exec tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
