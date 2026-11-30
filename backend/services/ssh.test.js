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

  // The default is generous (15 minutes).
  assert.strictEqual(require('./ssh').DEFAULT_EXEC_TIMEOUT_MS, 15 * 60 * 1000);

  console.log('ssh exec tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
