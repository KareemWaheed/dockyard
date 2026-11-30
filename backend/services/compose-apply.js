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
async function applyComposeChange({ conn, exec, readFile, writeFile }, { dc, stackPath, files, upArgs }) {
  const compose = `${dc} -f ${shellQuote(stackPath)}`;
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
    await exec(conn, `${compose} config -q`);
  } catch (err) {
    throw new Error(`Compose file check failed, nothing was deployed: ${err.message} ${await restore()}`);
  }

  try {
    await exec(conn, `${compose} up -d ${upArgs}`);
  } catch (err) {
    throw new Error(`Deploy failed: ${err.message} ${await restore()} Only files are rolled back: containers already recreated by up keep the new settings; check the running stack.`);
  }
}

module.exports = { readOptionalFile, applyComposeChange };
