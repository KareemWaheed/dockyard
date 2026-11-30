const { shellQuote } = require('./shell');

// Reads a file that may not exist yet (e.g. a stack's .env): null when missing.
// Any other read failure is thrown, so a flaky connection never passes for an
// empty file that would then be overwritten.
async function readOptionalFile(readFile, conn, remotePath) {
  try {
    return await readFile(conn, remotePath);
  } catch (err) {
    if (/No such file or directory/.test(err.message)) return null;
    throw err;
  }
}

// Writes `files`, checks the stack with `<dc> config -q`, then runs `<dc> up -d <upArgs>`.
// If a write, the check or `up` fails, every written file gets its previous
// content back (or is removed when it did not exist) and the error is thrown.
// files: [{ path, previous, next }], previous === null means "did not exist".
async function applyComposeChange({ conn, exec, writeFile }, { dc, stackPath, files, upArgs }) {
  const compose = `${dc} -f ${shellQuote(stackPath)}`;
  const written = [];

  const restore = async () => {
    const failures = [];
    for (const f of [...written].reverse()) {
      try {
        if (f.previous === null) await exec(conn, `rm -f ${shellQuote(f.path)}`);
        else await writeFile(conn, f.path, f.previous);
      } catch (err) {
        failures.push(`${f.path}: ${err.message}`);
      }
    }
    return failures.length
      ? `Restoring the previous files also failed: ${failures.join('; ')}`
      : 'The previous files were restored.';
  };

  try {
    for (const f of files) {
      written.push(f); // before the write: a failed write may already have truncated the file
      await writeFile(conn, f.path, f.next);
    }
  } catch (err) {
    throw new Error(`Writing ${written[written.length - 1].path} failed: ${err.message} ${await restore()}`);
  }

  try {
    await exec(conn, `${compose} config -q`);
  } catch (err) {
    throw new Error(`Compose file check failed, nothing was deployed: ${err.message} ${await restore()}`);
  }

  try {
    await exec(conn, `${compose} up -d ${upArgs}`);
  } catch (err) {
    throw new Error(`Deploy failed: ${err.message} ${await restore()}`);
  }
}

module.exports = { readOptionalFile, applyComposeChange };
