const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');
const { shellQuote } = require('./shell');

const REPO_ROOT = path.join(__dirname, '..', '..');

// One connection per environment, reused across requests
const connections = {};

function buildConnectConfig(sshCfg) {
  const cfg = {
    host: sshCfg.host,
    port: 22,
    username: sshCfg.username,
    readyTimeout: 10000,
    // Notice a dead connection (about a minute) instead of waiting on it forever.
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
  };
  if (sshCfg.privateKeyPath) {
    const keyPath = path.isAbsolute(sshCfg.privateKeyPath)
      ? sshCfg.privateKeyPath
      : path.join(REPO_ROOT, sshCfg.privateKeyPath);
    cfg.privateKey = fs.readFileSync(keyPath);
    const passphrase = sshCfg.passphrase;
    if (passphrase) cfg.passphrase = passphrase;
    // if empty string or absent, do NOT set passphrase (ssh2 needs undefined for unencrypted keys)
  } else {
    cfg.password = sshCfg.password;
  }
  return cfg;
}

function connect(env, serverCfg) {
  return new Promise((resolve, reject) => {
    if (connections[env]?.connected) {
      return resolve(connections[env]);
    }
    const conn = new Client();
    conn.on('ready', () => {
      conn.connected = true;
      connections[env] = conn;
      resolve(conn);
    });
    conn.on('error', (err) => reject(err));
    conn.on('close', () => {
      conn.connected = false;
      delete connections[env];
    });
    conn.connect(buildConnectConfig({
      host: serverCfg.host,
      ...serverCfg.ssh,
    }));
  });
}

// A command that has not finished after this long is abandoned, so a hung
// `up --pull` cannot hold the stack lock forever. Override per call with { timeoutMs }.
const DEFAULT_EXEC_TIMEOUT_MS = 15 * 60 * 1000;

// sshd allows a limited number of sessions per connection (MaxSessions, 10 by default), and a
// channel over the limit fails to open. At most this many exec channels run at once on one
// connection; the rest wait their turn (their time limit starts when they run). Code that opens
// a channel with conn.exec directly (log following) takes a slot with acquireChannel and gives it
// back with releaseChannel when the stream ends.
const MAX_CHANNELS_PER_CONNECTION = 8;
const slots = new WeakMap(); // conn -> { active, queue }

function acquireChannel(conn) {
  let s = slots.get(conn);
  if (!s) { s = { active: 0, queue: [] }; slots.set(conn, s); }
  if (s.active < MAX_CHANNELS_PER_CONNECTION) { s.active++; return Promise.resolve(); }
  return new Promise((resolve) => s.queue.push(resolve));
}

function releaseChannel(conn) {
  const s = slots.get(conn);
  if (!s) return;
  const next = s.queue.shift();
  if (next) next(); // the slot passes straight to the next command
  else s.active--;
}

async function exec(conn, command, options) {
  await acquireChannel(conn);
  try {
    return await runExec(conn, command, options);
  } finally {
    releaseChannel(conn);
  }
}

// `input` (a Buffer or string) is written to the command's stdin, which is then closed.
function runExec(conn, command, { timeoutMs = DEFAULT_EXEC_TIMEOUT_MS, input } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stream = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    // Armed before the channel is opened, so a stalled channel setup times out too.
    const timer = setTimeout(() => {
      if (stream) { try { stream.close(); } catch { /* already gone */ } }
      const failure = new Error(`Command timed out after ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`} and was abandoned; check the server`);
      failure.timedOut = true; // the remote command may still be running: its outcome is unknown
      finish(reject, failure);
    }, timeoutMs);
    conn.exec(command, (err, channel) => {
      if (err) return finish(reject, err);
      stream = channel;
      if (settled) { try { channel.close(); } catch { /* already gone */ } return undefined; }
      // Keep the raw bytes and decode once: a multibyte UTF-8 character split across
      // two chunks would be corrupted if each chunk were decoded on its own.
      const out = [];
      const errOut = [];
      channel.on('data', (d) => out.push(Buffer.from(d)));
      channel.stderr.on('data', (d) => errOut.push(Buffer.from(d)));
      channel.on('close', (code) => {
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(errOut).toString('utf8');
        if (code !== 0) {
          const failure = new Error(`Command failed (exit ${code}): ${stderr || stdout}`);
          failure.exitCode = code; // callers can tell a failed `test -e` from a broken connection
          failure.stdout = stdout; // e.g. `docker inspect` exits 1 for one missing id but prints the rest
          failure.stderr = stderr;
          return finish(reject, failure);
        }
        return finish(resolve, stdout);
      });
      if (input !== undefined) channel.end(input);
      return undefined;
    });
  });
}

async function readFile(conn, remotePath) {
  return exec(conn, `cat ${shellQuote(remotePath)}`);
}

// The content goes over the channel's stdin, never into the command line: a command line is
// visible to every user of the server (ps, /proc/<pid>/cmdline), and files can hold secrets.
// It first lands in a private temp file (mktemp: mode 600, in $TMPDIR, no write access to the
// target's directory needed); only when its byte count equals what was sent is it copied into the
// target IN PLACE (`cat tmp > target`). So a dropped connection never leaves the target empty or
// cut short, and the target keeps its inode, owner, group, mode, hard links and bind mounts; a
// symlinked target is written through. Before the in-place copy the current target is saved to a
// second private temp file; if the copy itself fails part-way (e.g. disk full), that saved copy is
// put back, so the target is never left half-written. POSIX tools only (mktemp, cat, wc, tr).
function writeFileCommand(remotePath, byteLength) {
  const p = shellQuote(remotePath);
  const n = Number(byteLength);
  if (!Number.isInteger(n) || n < 0) throw new Error('writeFileCommand needs the content byte length');
  return [
    // keep=1: the restore failed, so the backup (the only copy of the previous content) stays.
    'cleanup() { if [ -n "$tmp" ]; then rm -f -- "$tmp"; fi; if [ "$keep" != 1 ] && [ -n "$bak" ]; then rm -f -- "$bak"; fi; }',
    'tmp=; bak=; had=0; copying=0; keep=0',
    // Puts the saved content back (or removes a file that did not exist before).
    `restore() { if [ "$had" = 1 ]; then cat "$bak" > ${p}; else rm -f -- ${p}; fi; }`,
    // After a failed restore: keep the backup when there is previous content, and say where it is.
    `unrestored() { if [ "$had" = 1 ]; then keep=1; printf '%s and restoring the previous content failed too; it is kept in %s\\n' "$1" "$bak" >&2; else printf '%s and the half-written new file %s could not be removed\\n' "$1" ${p} >&2; fi; }`,
    // Run by the trap: further signals are ignored so the restore and cleanup are not cut short.
    "onsignal() { trap '' HUP INT TERM PIPE; if [ \"$copying\" = 1 ]; then restore || unrestored 'interrupted while writing'; fi; cleanup; exit 1; }",
    // A shell killed by a signal (HUP/INT/TERM, or PIPE when writing to a channel that is gone) must
    // not leave copies of the content (maybe secrets) in $TMPDIR, nor a target cut short: killed
    // during the in-place copy, it restores the saved content before removing the backup. sshd does
    // not signal an exec without a pty when the channel closes (e.g. Dockyard's timeout): the shell
    // then just finishes. SIGKILL cannot be trapped.
    // If the restore itself fails, the backup is kept (private, in $TMPDIR) and its path printed.
    // Set before the temp files exist, so a signal between the two mktemp calls leaves none behind.
    "trap onsignal HUP INT TERM PIPE",
    'tmp=$(mktemp) || exit 1',
    'bak=$(mktemp) || { cleanup; exit 1; }',
    `if ! cat > "$tmp"; then cleanup; exit 1; fi`,
    `if [ "$(wc -c < "$tmp" | tr -d ' ')" != '${n}' ]; then echo "short write: received a different size than the ${n} bytes sent; the file was not changed" >&2; cleanup; exit 1; fi`,
    `if [ -e ${p} ]; then cat ${p} > "$bak" || { echo "could not save the current file before writing; it was not changed" >&2; cleanup; exit 1; }; had=1; fi`,
    `copying=1; if ! cat "$tmp" > ${p}; then if restore; then copying=0; if [ "$had" = 1 ]; then echo "writing failed part-way; the previous content was restored" >&2; else echo "writing failed part-way; the half-written new file was removed" >&2; fi; else keep=$had; copying=0; unrestored "writing failed part-way"; fi; cleanup; exit 1; fi; copying=0`,
    'cleanup; exit 0',
  ].join('; ');
}

async function writeFile(conn, remotePath, content) {
  const input = Buffer.from(content);
  await exec(conn, writeFileCommand(remotePath, input.length), { input });
}

function disconnect(env) {
  if (connections[env]) {
    connections[env].end();
    delete connections[env];
  }
}

module.exports = { DEFAULT_EXEC_TIMEOUT_MS, MAX_CHANNELS_PER_CONNECTION, acquireChannel, releaseChannel, connect, exec, readFile, writeFile, writeFileCommand, disconnect };
