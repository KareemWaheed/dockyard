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

// POST /api/services/:env/:stackIdx
// body: { name, image, tag?, ports, restart, environment, traefik?, dryRun? }
//   environment: [{ key, value, secret }] (secret rows go to .env) or the old { KEY: value } form (all inline)
//   traefik: { hosts, pathPrefix?, port, middlewares[] } or absent for an internal service
//   dryRun: plan only and return { preview: { yaml, env } } (secret values masked); nothing is written
router.post('/:env/:stackIdx', async (req, res) => {
  const { env, stackIdx } = req.params;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown env: ${env}` });

  const stacks = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(server.id);
  const stack = stacks[parseInt(stackIdx)];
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
      const envContent = needsEnvFile(def) ? await readOptionalFile({ exec, readFile }, conn, envPath) : null;
      return { composeContent, envContent, ...planAddService(composeContent, envContent, def) };
    };
    if (dryRun) {
      const p = await plan();
      return res.json({ ok: true, preview: { yaml: p.block, env: p.envLines } });
    }
    await withStackLock(stackLockKey(env, stack.path), async () => {
      const p = await plan();
      const files = [{ path: stack.path, previous: p.composeContent, next: p.compose }];
      if (p.env !== null) files.push({ path: envPath, previous: p.envContent, next: p.env, createMode: '600' });
      await applyComposeChange({ conn, exec, readFile, writeFile }, {
        dc, stackPath: stack.path, files, upArgs: shellQuote(name),
      });
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
