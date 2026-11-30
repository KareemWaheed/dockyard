const router = require('express').Router();
const db = require('../db');
const path = require('path').posix;
const { connect, exec, readFile, writeFile } = require('../services/ssh');
const { validateAddService, planAddService, needsEnvFile } = require('../services/add-service');
const { decryptField } = require('../encryption');
const { shellQuote } = require('../services/shell');
const { composeCmd, INVALID_COMPOSE_CMD } = require('../services/validate');
const { readOptionalFile, applyComposeChange } = require('../services/compose-apply');
const { rejectDisabledEnv } = require('../services/server-enabled');
const { withStackLock, stackLockKey } = require('../services/stack-lock');

router.param('env', rejectDisabledEnv);

// The one place a stack is looked up from the URL (by index, in insertion order).
function findStack(server, stackRef) {
  const stacks = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(server.id);
  return stacks[parseInt(stackRef)];
}

// The other configured compose files in the same directory: they read the same .env.
function sameDirStacks(server, stack) {
  const dir = path.dirname(path.normalize(stack.path));
  return db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(server.id)
    .filter((s) => s.id !== stack.id && path.dirname(path.normalize(s.path)) === dir);
}

// Secrets must not land in a .env other users can read. Returns null when the existing .env
// is already private (no group/other bits), else its current mode (e.g. '644'); with
// `fix`, also runs chmod 600 and throws if that fails (nothing has been written yet).
async function privateEnvMode(conn, envPath, fix) {
  const quoted = shellQuote(envPath);
  let mode;
  try {
    mode = (await exec(conn, `stat -L -c %a ${quoted}`)).trim(); // -L: the file a symlink points at, which chmod changes
  } catch (err) {
    throw new Error(`Cannot check the permissions of ${envPath}, so no secret was written: ${err.message}`);
  }
  if (!/^[0-7]{3,4}$/.test(mode)) throw new Error(`Cannot check the permissions of ${envPath} (stat printed ${JSON.stringify(mode)}), so no secret was written`);
  if ((parseInt(mode, 8) & 0o077) === 0) return null;
  if (fix) {
    try {
      await exec(conn, `chmod 600 ${quoted}`);
    } catch (err) {
      throw new Error(`${envPath} is readable by other users (mode ${mode}) and chmod 600 failed, so no secret was written: ${err.message}`);
    }
  }
  return mode;
}

// POST /api/services/:env/:stackIdx
// body: { name, image, tag?, ports, restart, environment, traefik?, dryRun? }
//   environment: [{ key, value, secret }] (secret rows go to .env) or the old { KEY: value } form (all inline)
//   traefik: { hosts, pathPrefix?, port, middlewares[] } or absent for an internal service
//   dryRun: plan only and return { preview: { yaml, env, note } } (secret values masked); nothing is written
router.post('/:env/:stackIdx', async (req, res) => {
  const { env, stackIdx } = req.params;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown env: ${env}` });

  const stack = findStack(server, stackIdx);
  if (!stack) return res.status(404).json({ error: 'Stack not found' });

  const serverCfg = {
    host: server.host,
    ssh: {
      username: server.ssh_username,
      password: decryptField(server.ssh_password) || undefined,
      privateKeyPath: server.ssh_key_path || undefined,
      privateKey: server.ssh_key_content ? Buffer.from(decryptField(server.ssh_key_content), 'base64') : undefined,
      passphrase: decryptField(server.ssh_passphrase) || undefined,
    },
  };

  const { name, image, tag, ports, environment, restart, traefik, dryRun } = req.body || {};
  const def = { name, image, tag, ports, environment, restart, traefik: traefik || undefined };
  const invalid = validateAddService(def);
  if (invalid) return res.status(400).json({ error: invalid });

  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  try {
    const conn = await connect(env, serverCfg);
    const envPath = path.join(path.dirname(stack.path), '.env');
    // Reads both files and plans the change; the .env is only read when something goes in it.
    const plan = async () => {
      const composeContent = await readFile(conn, stack.path);
      if (!needsEnvFile(def)) return { composeContent, envContent: null, ...planAddService(composeContent, null, def) };
      const envContent = await readOptionalFile({ exec, readFile }, conn, envPath);
      // Every compose file of this directory reads the .env: an unreadable one is not guessed at.
      const siblings = [];
      for (const s of sameDirStacks(server, stack)) {
        try {
          siblings.push({ path: s.path, content: await readFile(conn, s.path) });
        } catch (err) {
          throw new Error(`Cannot read ${s.path}, which shares this stack's .env, so nothing was written: ${err.message}`);
        }
      }
      const composeDir = path.dirname(path.normalize(stack.path));
      return { composeContent, envContent, ...planAddService(composeContent, envContent, def, { composeDir, siblings }) };
    };
    // An existing .env that gets a secret is made private (600) first; a new one is created 600.
    const tightens = (p) => p.env !== null && p.envContent !== null && p.envLines.some((l) => l.secret && !l.reused);
    const modeNote = (mode, done) => (mode ? `.env was mode ${mode}; ${done ? 'it was set' : 'it will be set'} to 600 because it now holds secrets` : null);
    if (dryRun) {
      const p = await plan();
      const mode = tightens(p) ? await privateEnvMode(conn, envPath, false) : null;
      return res.json({ ok: true, preview: { yaml: p.block, env: p.envLines, note: modeNote(mode, false) } });
    }
    let note = null;
    await withStackLock(stackLockKey(env, stack.path), async () => {
      const p = await plan();
      if (tightens(p)) note = modeNote(await privateEnvMode(conn, envPath, true), true);
      const files = [{ path: stack.path, previous: p.composeContent, next: p.compose }];
      if (p.env !== null) files.push({ path: envPath, previous: p.envContent, next: p.env, createMode: '600' });
      await applyComposeChange({ conn, exec, readFile, writeFile }, {
        dc, stackPath: stack.path, files, upArgs: shellQuote(name),
      });
    });
    res.json(note ? { ok: true, note } : { ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
