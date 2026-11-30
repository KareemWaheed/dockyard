const router = require('express').Router();
const db = require('../db');
const { connect, exec, readFile, writeFile } = require('../services/ssh');
const { detectMode, extractTagVarName, literalTagColon, updateImageInCompose, updateEnvVar, escapeRegExp, addEnvVarToCompose, setManagedLabelInCompose, validateEnvChanges, applyEnvChanges } = require('../services/compose');
const { parseVersionInfo } = require('../services/docker');
const { setNote } = require('../notes');
const { getNote } = require('../notes');
const { writeHistory } = require('../services/history');
const { notifyDeploy } = require('../services/notify');
const path = require('path').posix;
const { decryptField } = require('../encryption');
const { shellQuote, isValidName } = require('../services/shell');
const { composeCmd, INVALID_COMPOSE_CMD } = require('../services/validate');
const { readOptionalFile, applyComposeChange } = require('../services/compose-apply');
const { rejectDisabledEnv } = require('../services/server-enabled');
const { withStackLock, stackLockKey } = require('../services/stack-lock');

router.param('env', rejectDisabledEnv);

// Docker tag grammar: [A-Za-z0-9_][A-Za-z0-9_.-]{0,127}
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
function isValidTag(tag) {
  return typeof tag === 'string' && TAG_RE.test(tag);
}

const MANAGED_PASSWORD_ENV_KEYS = ['NAMAA_MANAGED_PASSWORD', 'DOCKYARD_MANAGED_PASSWORD'];

function getServerConfig(server) {
  return {
    host: server.host,
    ssh: {
      username: server.ssh_username,
      password: decryptField(server.ssh_password) || undefined,
      privateKeyPath: server.ssh_key_path || undefined,
      privateKey: server.ssh_key_content ? Buffer.from(decryptField(server.ssh_key_content), 'base64') : undefined,
      passphrase: decryptField(server.ssh_passphrase) || undefined,
    },
  };
}

function readManagedPasswordFromAppEnv() {
  for (const key of MANAGED_PASSWORD_ENV_KEYS) {
    if (process.env[key]) return process.env[key];
  }
  return null;
}

// Every action that runs compose commands or writes files must target a stack
// configured for this server — never an arbitrary path from the request body.
router.post('/:env/:containerName/:action', (req, res, next) => {
  if (req.params.action === 'note') return next();
  const server = db.prepare('SELECT id FROM servers WHERE env_key = ?').get(req.params.env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${req.params.env}` });
  const { stackPath, serviceName } = req.body || {};
  if (!isValidName(serviceName)) return res.status(400).json({ error: 'Invalid service name' });
  const stack = db.prepare('SELECT id FROM compose_stacks WHERE server_id = ? AND path = ?').get(server.id, stackPath);
  if (!stack) return res.status(400).json({ error: 'Unknown stack path for this environment' });
  next();
});

router.post('/:env/:containerName/restart', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName, stackName = '' } = req.body;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });
  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  const startTime = Date.now();
  const noteSnapshot = getNote(env, containerName);
  try {
    const conn = await connect(env, serverCfg);
    await exec(conn, `${dc} -f ${shellQuote(stackPath)} restart ${shellQuote(serviceName)}`);
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'restart', success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'restart', durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'restart', success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'restart', success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

router.post('/:env/:containerName/stop', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName, stackName = '' } = req.body;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });
  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  const startTime = Date.now();
  const noteSnapshot = getNote(env, containerName);
  try {
    const conn = await connect(env, serverCfg);
    await exec(conn, `${dc} -f ${shellQuote(stackPath)} stop ${shellQuote(serviceName)}`);
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'stop', success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'stop', durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'stop', success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'stop', success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

router.post('/:env/:containerName/up', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName, forceRecreate, stackName = '' } = req.body;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });
  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  const startTime = Date.now();
  const noteSnapshot = getNote(env, containerName);
  try {
    const conn = await connect(env, serverCfg);
    const flag = forceRecreate ? '--force-recreate' : '';
    await exec(conn, `${dc} -f ${shellQuote(stackPath)} up -d ${flag} ${shellQuote(serviceName)}`);
    const upAction = forceRecreate ? 'force-recreate' : 'up';
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: upAction, success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: upAction, durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    const upActionFail = forceRecreate ? 'force-recreate' : 'up';
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: upActionFail, success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: upActionFail, success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

router.post('/:env/:containerName/pull-recreate', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName, stackName = '' } = req.body;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });
  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  const startTime = Date.now();
  const noteSnapshot = getNote(env, containerName);
  try {
    const conn = await connect(env, serverCfg);
    await exec(conn, `${dc} -f ${shellQuote(stackPath)} pull ${shellQuote(serviceName)}`);
    await exec(conn, `${dc} -f ${shellQuote(stackPath)} up -d --force-recreate ${shellQuote(serviceName)}`);
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'pull-recreate', success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'pull-recreate', durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'pull-recreate', success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'pull-recreate', success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

router.post('/:env/:containerName/toggle-managed', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName, password, enabled, stackName = '' } = req.body;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });
  if (!stackPath || !serviceName) return res.status(400).json({ error: 'stackPath and serviceName are required' });

  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  const startTime = Date.now();
  const noteSnapshot = getNote(env, containerName);
  const action = enabled ? 'set-managed' : 'unset-managed';

  try {
    const conn = await connect(env, serverCfg);
    const expectedPassword = readManagedPasswordFromAppEnv();

    if (!expectedPassword) {
      return res.status(400).json({ error: `Managed password is not configured in Dockyard environment. Expected one of: ${MANAGED_PASSWORD_ENV_KEYS.join(', ')}` });
    }
    if (!password || password !== expectedPassword) {
      return res.status(403).json({ error: 'Invalid managed password' });
    }

    await withStackLock(stackLockKey(env, stackPath), async () => {
      const composeContent = await readFile(conn, stackPath);
      const updatedCompose = setManagedLabelInCompose(composeContent, serviceName, !!enabled);
      await applyComposeChange({ conn, exec, readFile, writeFile }, {
        dc, stackPath,
        files: [{ path: stackPath, previous: composeContent, next: updatedCompose }],
        upArgs: shellQuote(serviceName),
      });
    });

    writeHistory({ env, containerName, serviceName, stackPath, stackName, action, success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action, durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true, managed: !!enabled });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action, success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action, success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

router.post('/:env/:containerName/update-tag', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName, newTag, note, stackName = '' } = req.body;
  if (!isValidTag(newTag)) return res.status(400).json({ error: 'Invalid image tag' });
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });
  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  const startTime = Date.now();
  const noteSnapshot = getNote(env, containerName);
  try {
    const conn = await connect(env, serverCfg);
    let oldTag = null;
    await withStackLock(stackLockKey(env, stackPath), async () => {
      const composeContent = await readFile(conn, stackPath);
      const composeDoc = require('js-yaml').load(composeContent);
      const imageLine = composeDoc.services?.[serviceName]?.image || '';
      const mode = detectMode(imageLine);

      let file;
      if (mode === 'env') {
        const varName = extractTagVarName(imageLine);
        const envPath = path.join(path.dirname(stackPath), '.env');
        const envContent = await readOptionalFile({ exec, readFile }, conn, envPath);
        oldTag = ((envContent ?? '').match(new RegExp(`^${escapeRegExp(varName)}=(.+)$`, 'm')) || [])[1]?.trimEnd() ?? null;
        file = { path: envPath, previous: envContent, next: updateEnvVar(envContent ?? '', varName, newTag) };
      } else {
        const colonIdx = literalTagColon(imageLine);
        oldTag = colonIdx !== -1 ? imageLine.slice(colonIdx + 1) : null;
        file = { path: stackPath, previous: composeContent, next: updateImageInCompose(composeContent, serviceName, newTag) };
      }
      await applyComposeChange({ conn, exec, readFile, writeFile }, {
        dc, stackPath, files: [file],
        upArgs: `--pull always --force-recreate ${shellQuote(serviceName)}`,
      });
    });
    if (note !== undefined) setNote(env, containerName, note);
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'update-tag', oldTag, newTag, success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'update-tag', fromTag: oldTag, toTag: newTag, durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'update-tag', success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'update-tag', success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

router.post('/:env/:containerName/update-env', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName, stackName = '' } = req.body;
  const changes = Array.isArray(req.body.changes)
    ? req.body.changes
    : [{ key: req.body.key, value: req.body.value }];
  const invalid = validateEnvChanges(changes);
  if (invalid) return res.status(400).json({ error: invalid });

  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });
  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  const startTime = Date.now();
  const noteSnapshot = getNote(env, containerName);
  try {
    const conn = await connect(env, serverCfg);
    await withStackLock(stackLockKey(env, stackPath), async () => {
      const composeContent = await readFile(conn, stackPath);
      const envPath = path.join(path.dirname(stackPath), '.env');
      const envContent = await readOptionalFile({ exec, readFile }, conn, envPath);
      const out = applyEnvChanges(composeContent, envContent ?? '', serviceName, changes);
      const files = [];
      if (out.env !== null) files.push({ path: envPath, previous: envContent, next: out.env });
      if (out.compose !== null) files.push({ path: stackPath, previous: composeContent, next: out.compose });
      await applyComposeChange({ conn, exec, readFile, writeFile }, { dc, stackPath, files, upArgs: shellQuote(serviceName) });
    });
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'update-env', success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'update-env', durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'update-env', success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'update-env', success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
  }
});

router.post('/:env/:containerName/note', async (req, res) => {
  const { env, containerName } = req.params;
  const { note } = req.body;
  setNote(env, containerName, note);
  res.json({ ok: true });
});

// Fetched on demand (badge click), not on every container-list poll — see
// note in routes/servers.js on why this isn't baked into GET /containers.
router.post('/:env/:containerName/version-info', async (req, res) => {
  const { env } = req.params;
  const { stackPath, serviceName } = req.body;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });

  const stack = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? AND path = ?').get(server.id, stackPath);
  let versionInfoCfg = {};
  try { versionInfoCfg = JSON.parse(stack?.version_info_json || '{}'); } catch {}
  const vi = versionInfoCfg[serviceName];
  if (!vi?.path) return res.status(404).json({ error: 'No version info configured for this service' });

  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  try {
    const conn = await connect(env, serverCfg);
    const raw = await exec(conn, `${dc} -f ${shellQuote(stackPath)} exec -T ${shellQuote(serviceName)} cat ${shellQuote(vi.path)}`);
    res.json(parseVersionInfo(raw, vi.format));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
