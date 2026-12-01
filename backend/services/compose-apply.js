const { shellQuote } = require('./shell');
const path = require('path').posix;

// Reads a file that may not exist yet (e.g. a stack's .env): null when missing.
// Any other read failure is thrown, so a flaky connection never passes for an
// empty file that would then be overwritten. Missing is decided by an exit code, never by
// the text of an error message (which depends on the locale): 3 only when the file does not
// exist AND its directory exists and can be searched. `test -e` alone also fails for a file
// in a directory we cannot enter, which must not pass for "missing". A symlink whose target
// is missing is refused (5): treating it as missing would make the next write follow the link
// and create a file outside the stack directory.
const MISSING_EXIT = 3;
async function readOptionalFile({ exec }, conn, remotePath, execOptions) {
  const file = shellQuote(remotePath);
  const dir = shellQuote(path.dirname(remotePath));
  try {
    return await exec(conn, `if [ -e ${file} ]; then cat ${file}; elif [ -L ${file} ]; then exit 5; elif [ -d ${dir} ] && [ -x ${dir} ]; then exit ${MISSING_EXIT}; else exit 4; fi`, execOptions);
  } catch (err) {
    if (err.exitCode === MISSING_EXIT) return null;
    if (err.exitCode === 4) throw Object.assign(new Error(`Cannot read ${remotePath}: its directory is missing or not accessible`), { exitCode: 4 });
    if (err.exitCode === 5) throw Object.assign(new Error(`${remotePath} is a symlink to a missing file; fix or remove it by hand`), { exitCode: 5 });
    throw err;
  }
}

// Writes `files`, checks the stack with `<dc> config -q`, then runs `<dc> up -d <upArgs>`.
// If a write, the check or `up` fails, every written file gets its previous
// content back (or is removed when it did not exist) and the error is thrown.
// A file whose content is no longer what this call wrote (another action changed it
// meanwhile) is left as is, so a stale snapshot never erases a later edit.
// files: [{ path, previous, next, createMode, ensureMode }], previous === null means "did not exist".
// createMode (e.g. '600'): a file that did not exist is created with these permissions
// before its content is written, so a new .env holding secrets is never world-readable.
// ensureMode: the file, existing or not, is set to these permissions right before its
// content is written (a check made earlier could be stale by then).
//
// Time limits: `config -q` and `up` run under the server's own `timeout` (coreutils), so the
// server kills them after checkSeconds / upSeconds; exit 124 or 137 means that happened and
// the files are restored as for any failed step. The local SSH wait is 60s longer. If even
// that expires during `up`, nobody knows whether `up` finished, so the files are left as
// written (not restored) and the error says to check the stack; the caller still releases
// the stack lock, since holding it forever would be worse.
const TIMEOUT_EXIT_CODES = [124, 137];

async function applyComposeChange({ conn, exec, readFile, writeFile }, { dc, stackPath, project, files, upArgs, checkSeconds = 60, upSeconds = 900 }) {
  // `project` (the stack's compose project, when known) is passed as -p: a stack started with
  // -p resolves to another project without it.
  const compose = `${dc}${project ? ` -p ${shellQuote(project)}` : ''} -f ${shellQuote(stackPath)}`;
  const limited = (seconds, cmd) => `timeout --kill-after=30s ${seconds}s ${cmd}`;
  const localWait = (seconds) => ({ timeoutMs: (seconds + 60) * 1000 });
  // 124/137 is what `timeout` returns after killing the command, but a command killed for another
  // reason (e.g. out of memory) can exit 137 too, so the note says "probably".
  const killedNote = (err, seconds) => (TIMEOUT_EXIT_CODES.includes(err.exitCode) ? `Exit ${err.exitCode}: probably stopped by the server's ${seconds}s timeout. ` : '');
  const written = []; // { file, done }: done is false while (or if) the write itself fails

  const restore = async () => {
    const failures = [];
    const skipped = [];
    for (const { file: f, done, contentAttempted } of [...written].reverse()) {
      try {
        // Only the permission step ran (touch/chmod failed before any content was sent): the
        // content is untouched, so nothing to restore — except a file that step created.
        if (!contentAttempted) {
          if (f.previous === null) await exec(conn, `rm -f ${shellQuote(f.path)}`);
          continue;
        }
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
      const entry = { file: f, done: false, contentAttempted: false };
      written.push(entry); // before the write: a failed write may already have truncated the file
      const mode = f.ensureMode || (f.previous === null && f.createMode);
      if (mode) {
        await exec(conn, `touch ${shellQuote(f.path)} && chmod ${shellQuote(mode)} ${shellQuote(f.path)}`);
      }
      entry.contentAttempted = true;
      await writeFile(conn, f.path, f.next);
      entry.done = true;
    }
  } catch (err) {
    const last = written[written.length - 1];
    // A step that did not answer (the write, or the touch/chmod before it) may still be running on
    // the server (sshd does not stop it when the channel closes) and could land after a restore,
    // leaving the stack half-changed; the connection may be dead too. Nothing is restored: the
    // error says what is known about each file, for a check by hand.
    if (err.timedOut) {
      const before = written.slice(0, -1).map((w) => w.file.path);
      throw Object.assign(new Error(`Write outcome unknown: ${last.contentAttempted ? 'writing' : 'preparing'} ${last.file.path} did not answer in time and may still complete, so nothing was restored.${before.length ? ` ${before.join(' and ')} ${before.length > 1 ? 'were' : 'was'} fully written.` : ''} Check ${written.map((w) => w.file.path).join(' and ')} by hand. ${err.message}`), { outcomeUnknown: true });
    }
    throw new Error(`Writing ${last.file.path} failed: ${err.message} ${await restore()}`);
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
      throw Object.assign(new Error(`Deploy outcome unknown: the server did not answer within ${upSeconds + 60}s, so up may still be running or may have finished. The files were left as written (not rolled back); check the stack and its files.`), { outcomeUnknown: true });
    }
    throw new Error(`Deploy failed: ${killedNote(err, upSeconds)}${err.message} ${await restore()} Only files are rolled back: containers already recreated by up keep the new settings; check the running stack.`);
  }
}

module.exports = { readOptionalFile, applyComposeChange };
