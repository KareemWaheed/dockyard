const router = require('express').Router();
const db = require('../db');
const { connect, exec, readFile, writeFile } = require('../services/ssh');
const { appendService } = require('../services/compose');
const { decryptField } = require('../encryption');
const { shellQuote, isValidName } = require('../services/shell');
const { composeCmd, INVALID_COMPOSE_CMD } = require('../services/validate');
const { applyComposeChange } = require('../services/compose-apply');
const { rejectDisabledEnv } = require('../services/server-enabled');
const { withStackLock, stackLockKey } = require('../services/stack-lock');
const { resolveStackRef, isMultiFile, rowFiles, composeProject } = require('../services/stacks');

router.param('env', rejectDisabledEnv);

// POST /api/services/:env/:stackRef — `id:<n>`, an absolute path, or an index (rows in id order)
// body: { name, image, ports, environment, restart }
router.post('/:env/:stackIdx', async (req, res) => {
  const { env, stackIdx } = req.params;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown env: ${env}` });

  const stack = resolveStackRef(db, server.id, stackIdx);
  if (!stack) return res.status(404).json({ error: 'Stack not found' });
  if (isMultiFile(stack)) return res.status(400).json({ error: `This stack uses several compose files (${rowFiles(stack).join(', ')}); Dockyard only edits single-file stacks. Edit it by hand.` });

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

  const { name, image, ports, environment, restart } = req.body;
  if (!name || !image) return res.status(400).json({ error: 'name and image required' });
  if (!isValidName(name)) return res.status(400).json({ error: 'Invalid service name' });

  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  try {
    const conn = await connect(env, serverCfg);
    await withStackLock(stackLockKey(env, stack.path), async () => {
      const composeContent = await readFile(conn, stack.path);
      const updated = appendService(composeContent, { name, image, ports, environment, restart });
      await applyComposeChange({ conn, exec, readFile, writeFile }, {
        dc, stackPath: stack.path, project: composeProject(stack),
        files: [{ path: stack.path, previous: composeContent, next: updated }],
        upArgs: shellQuote(name),
      });
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
