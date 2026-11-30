const { shellQuote } = require('./shell');

// Reads a file that may not exist yet (e.g. a stack's .env): null when missing.
// Any other read failure is thrown, so a flaky connection never passes for an
// empty file that would then be overwritten. Missing is decided by the exit code of
// `test -e` (1), never by the text of an error message, which depends on the locale.
async function readOptionalFile({ exec, readFile }, conn, remotePath) {
  try {
    await exec(conn, `test -e ${shellQuote(remotePath)}`);
  } catch (err) {
    if (err.exitCode === 1) return null;
    throw err;
  }
  return readFile(conn, remotePath);
}

// Writes `files`, checks the stack with `<dc> config -q`, then runs `<dc> up -d <upArgs>`.
// If a write, the check or `up` fails, every written file gets its previous
// content back (or is removed when it did not exist) and the error is thrown.
// A file whose content is no longer what this call wrote (another action changed it
// meanwhile) is left as is, so a stale snapshot never erases a later edit.
// files: [{ path, previous, next }], previous === null means "did not exist".
//
// Time limits: `config -q` and `up` run under the server's own `timeout` (coreutils), so the
// server kills them after checkSeconds / upSeconds; exit 124 or 137 means that happened and
// the files are restored as for any failed step. The local SSH wait is 60s longer. If even
// that expires during `up`, nobody knows whether `up` finished, so the files are left as
// written (not restored) and the error says to check the stack; the caller still releases
// the stack lock, since holding it forever would be worse.
const TIMEOUT_EXIT_CODES = [124, 137];

async function applyComposeChange({ conn, exec, readFile, writeFile }, { dc, stackPath, files, upArgs, checkSeconds = 60, upSeconds = 900 }) {
  const compose = `${dc} -f ${shellQuote(stackPath)}`;
  const limited = (seconds, cmd) => `timeout --kill-after=30s ${seconds}s ${cmd}`;
  const localWait = (seconds) => ({ timeoutMs: (seconds + 60) * 1000 });
  const killedNote = (err, seconds) => (TIMEOUT_EXIT_CODES.includes(err.exitCode) ? `It was stopped on the server after ${seconds}s (timeout). ` : '');
  const written = []; // { file, done }: done is false while (or if) the write itself fails

  const restore = async () => {
    const failures = [];
    const skipped = [];
    for (const { file: f, done } of [...written].reverse()) {
      try {
        // A failed write leaves unknown content (maybe truncated): always undo it.
        if (done && (await readOptionalFile({ exec, readFile }, conn, f.path)) !== f.next) {
          skipped.push(`${f.path} changed since this action wrote it; left as is`);
          continue;
        }
        if (f.previous === null) await exec(conn, `rm -f ${shellQuote(f.path)}`);
        else await writeFile(conn, f.path, f.previous);
      } catch (err) {
        failures.push(`${f.path}: ${err.message}`);
      }
    }
    const notes = [];
    if (failures.length) notes.push(`Restoring the previous files also failed: ${failures.join('; ')}.`);
    if (skipped.length) notes.push(`${skipped.join('. ')}.`);
    if (!notes.length) notes.push('The previous files were restored.');
    else if (failures.length + skipped.length < written.length) notes.push('The other files were restored.');
    return notes.join(' ');
  };

  try {
    for (const f of files) {
      const entry = { file: f, done: false };
      written.push(entry); // before the write: a failed write may already have truncated the file
      await writeFile(conn, f.path, f.next);
      entry.done = true;
    }
  } catch (err) {
    throw new Error(`Writing ${written[written.length - 1].file.path} failed: ${err.message} ${await restore()}`);
  }

  try {
    await exec(conn, limited(checkSeconds, `${compose} config -q`), localWait(checkSeconds));
  } catch (err) {
    // `config -q` changes nothing, so even an unanswered check is safe to roll back.
    throw new Error(`Compose file check failed, nothing was deployed: ${killedNote(err, checkSeconds)}${err.message} ${await restore()}`);
  }

  try {
    await exec(conn, limited(upSeconds, `${compose} up -d ${upArgs}`), localWait(upSeconds));
  } catch (err) {
    if (err.timedOut) {
      throw new Error(`Deploy outcome unknown: the server did not answer within ${upSeconds + 60}s, so up may still be running or may have finished. The files were left as written (not rolled back); check the stack and its files.`);
    }
    throw new Error(`Deploy failed: ${killedNote(err, upSeconds)}${err.message} ${await restore()} Only files are rolled back: containers already recreated by up keep the new settings; check the running stack.`);
  }
}

module.exports = { readOptionalFile, applyComposeChange };
