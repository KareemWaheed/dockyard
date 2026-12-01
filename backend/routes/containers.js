const router = require('express').Router();
const db = require('../db');
const { connect, exec, readFile, writeFile } = require('../services/ssh');
const { detectMode, getServiceImage, assertImageTagEditable, extractTagVarName, literalTagColon, updateImageInCompose, updateEnvVar, readEnvVar, addEnvVarToCompose, setManagedLabelInCompose, validateEnvChanges, applyEnvChanges } = require('../services/compose');
const { parseVersionInfo, parseComposePs } = require('../services/docker');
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
const { composeArgs, composeProject, isMultiFile, rowFiles, resolveVersionInfo, parseVersionInfoJson, labelsMatchDetectedRow, LABELS } = require('../services/stacks');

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

const FILE_EDIT_ACTIONS = ['update-tag', 'update-env', 'toggle-managed'];

// ─── Jira deployment reporting (best-effort, never affects the response) ────

// The image ref a compose image line runs with `tag` ("repo:tag"); null when
// the repository part can't be read (digest pins, unresolved variables).
function imageRefWithTag(imageLine, tag) {
  if (!imageLine || !tag || imageLine.includes('@')) return null;
  if (detectMode(imageLine) === 'env') {
    const idx = imageLine.lastIndexOf(':${');
    return idx > 0 ? `${imageLine.slice(0, idx)}:${tag}` : null;
  }
  const colon = literalTagColon(imageLine);
  return `${colon === -1 ? imageLine : imageLine.slice(0, colon)}:${tag}`;
}

// The ref the service currently points at, resolving a ${VAR} tag from .env.
async function currentImageRef(conn, stackPath, serviceName) {
  const compose = await readFile(conn, stackPath);
  const imageLine = getServiceImage(compose, serviceName) ?? '';
  if (detectMode(imageLine) !== 'env') {
    return imageRefWithTag(imageLine, literalTagColon(imageLine) === -1 ? 'latest' : imageLine.slice(literalTagColon(imageLine) + 1));
  }
  const envContent = await readOptionalFile({ exec, readFile }, conn, path.join(path.dirname(stackPath), '.env'));
  return imageRefWithTag(imageLine, readEnvVar(envContent, extractTagVarName(imageLine)));
}

function reportDeployToJira(args) {
  try {
    require('../services/jira').reportComposeDeploy(args);
  } catch (err) {
    console.error(`[JIRA] deploy report failed for ${args.env}/${args.container}: ${err.message}`);
  }
}

// pull-recreate doesn't know its image ref, so it's read back from the server —
// only while Jira reporting is on, and after the response is sent.
async function reportPullRecreateToJira(conn, { env, containerName, stackPath, serviceName, success }) {
  try {
    if (!conn || !require('../services/jira').isActive()) return;
    const imageRef = await currentImageRef(conn, stackPath, serviceName);
    if (imageRef) reportDeployToJira({ env, container: containerName, imageRef, oldTag: null, success });
  } catch (err) {
    console.error(`[JIRA] could not read the image of ${env}/${containerName}: ${err.message}`);
  }
}

// Every action that runs compose commands or writes files must target a stack
// configured for this server — never an arbitrary path from the request body.
router.post('/:env/:containerName/:action', (req, res, next) => {
  if (req.params.action === 'note') return next();
  const server = db.prepare('SELECT id FROM servers WHERE env_key = ?').get(req.params.env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${req.params.env}` });
  const { stackPath, stackId, serviceName } = req.body || {};
  if (!isValidName(serviceName)) return res.status(400).json({ error: 'Invalid service name' });
  // The row the dashboard sent (stackId) must still exist with that path: a stale id means the
  // stacks changed (another project may now own the file), so refuse instead of guessing.
  // Without a stackId (older clients): the row with that path, a manual one first.
  let stack;
  if (stackId != null) {
    stack = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? AND id = ? AND path = ?').get(server.id, Number(stackId), stackPath);
    if (!stack) return res.status(409).json({ error: 'This stack changed since the page loaded; refresh and try again' });
  } else {
    stack = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? AND path = ? ORDER BY auto, id').get(server.id, stackPath);
  }
  if (!stack) return res.status(400).json({ error: 'Unknown stack path for this environment' });
  // A stack started from several compose files (detected from its labels) only gets the
  // lifecycle actions, which pass every file; an edit would have to pick one file to change.
  if (FILE_EDIT_ACTIONS.includes(req.params.action) && isMultiFile(stack)) {
    return res.status(400).json({ error: `This stack uses several compose files (${rowFiles(stack).join(', ')}); Dockyard only edits single-file stacks. Edit it by hand.` });
  }
  res.locals.stack = stack; // the row: its files and project select the stack in every command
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
    await exec(conn, `${dc} ${composeArgs(res.locals.stack)} restart ${shellQuote(serviceName)}`);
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
    await exec(conn, `${dc} ${composeArgs(res.locals.stack)} stop ${shellQuote(serviceName)}`);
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
    await exec(conn, `${dc} ${composeArgs(res.locals.stack)} up -d ${flag} ${shellQuote(serviceName)}`);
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
  let conn = null;
  try {
    conn = await connect(env, serverCfg);
    await exec(conn, `${dc} ${composeArgs(res.locals.stack)} pull ${shellQuote(serviceName)}`);
    await exec(conn, `${dc} ${composeArgs(res.locals.stack)} up -d --force-recreate ${shellQuote(serviceName)}`);
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'pull-recreate', success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'pull-recreate', durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
    reportPullRecreateToJira(conn, { env, containerName, stackPath, serviceName, success: true });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'pull-recreate', success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'pull-recreate', success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
    reportPullRecreateToJira(conn, { env, containerName, stackPath, serviceName, success: false });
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

    await withStackLock(stackLockKey(server, stackPath), async () => {
      const composeContent = await readFile(conn, stackPath);
      const updatedCompose = setManagedLabelInCompose(composeContent, serviceName, !!enabled);
      await applyComposeChange({ conn, exec, readFile, writeFile }, {
        dc, stackPath, project: composeProject(res.locals.stack),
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
  let oldTag = null;
  let deployedRef = null; // image ref being deployed, for the Jira report
  try {
    const conn = await connect(env, serverCfg);
    await withStackLock(stackLockKey(server, stackPath), async () => {
      const composeContent = await readFile(conn, stackPath);
      const imageLine = getServiceImage(composeContent, serviceName) ?? '';
      const mode = detectMode(imageLine);
      deployedRef = imageRefWithTag(imageLine, newTag);

      let file;
      if (mode === 'env') {
        assertImageTagEditable(composeContent, serviceName);
        const varName = extractTagVarName(imageLine);
        const envPath = path.join(path.dirname(stackPath), '.env');
        const envContent = await readOptionalFile({ exec, readFile }, conn, envPath);
        oldTag = readEnvVar(envContent, varName);
        file = { path: envPath, previous: envContent, next: updateEnvVar(envContent ?? '', varName, newTag) };
      } else {
        const colonIdx = literalTagColon(imageLine);
        oldTag = colonIdx !== -1 ? imageLine.slice(colonIdx + 1) : null;
        file = { path: stackPath, previous: composeContent, next: updateImageInCompose(composeContent, serviceName, newTag) };
      }
      await applyComposeChange({ conn, exec, readFile, writeFile }, {
        dc, stackPath, project: composeProject(res.locals.stack), files: [file],
        upArgs: `--pull always --force-recreate ${shellQuote(serviceName)}`,
      });
    });
    if (note !== undefined) setNote(env, containerName, note);
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'update-tag', oldTag, newTag, success: true, durationMs: Date.now() - startTime, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'update-tag', fromTag: oldTag, toTag: newTag, durationMs: Date.now() - startTime, success: true }).catch(() => {});
    res.json({ ok: true });
    if (deployedRef) reportDeployToJira({ env, container: containerName, imageRef: deployedRef, oldTag, success: true });
  } catch (err) {
    writeHistory({ env, containerName, serviceName, stackPath, stackName, action: 'update-tag', success: false, errorMessage: err.message, noteSnapshot });
    notifyDeploy({ env, container: containerName, action: 'update-tag', success: false, error: err.message }).catch(() => {});
    res.status(500).json({ error: err.message });
    if (deployedRef) reportDeployToJira({ env, container: containerName, imageRef: deployedRef, oldTag, success: false });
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
    await withStackLock(stackLockKey(server, stackPath), async () => {
      const composeContent = await readFile(conn, stackPath);
      const envPath = path.join(path.dirname(stackPath), '.env');
      const envContent = await readOptionalFile({ exec, readFile }, conn, envPath);
      const out = applyEnvChanges(composeContent, envContent ?? '', serviceName, changes);
      const files = [];
      if (out.env !== null) files.push({ path: envPath, previous: envContent, next: out.env });
      if (out.compose !== null) files.push({ path: stackPath, previous: composeContent, next: out.compose });
      await applyComposeChange({ conn, exec, readFile, writeFile }, { dc, stackPath, project: composeProject(res.locals.stack), files, upArgs: shellQuote(serviceName) });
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

async function inStack(conn, dc, stack, containerName, labels) {
  if (stack.auto) return labelsMatchDetectedRow(labels, stack);
  try {
    const listed = parseComposePs(await exec(conn, `${dc} ${composeArgs(stack)} ps --all --format json`));
    return listed.some((c) => c.name === containerName);
  } catch {
    return false;
  }
}

// Fetched on demand (badge click), not on every container-list poll — see
// note in routes/servers.js on why this isn't baked into GET /containers.
router.post('/:env/:containerName/version-info', async (req, res) => {
  const { env, containerName } = req.params;
  const { stackPath, serviceName } = req.body;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });

  const stack = res.locals.stack;
  const serverCfg = getServerConfig(server);
  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  try {
    const conn = await connect(env, serverCfg);
    // The container's own labels (read here, never taken from the request) win over the
    // stack's version_info_json; the same resolver sets hasVersionInfo in the containers poll.
    let labels = {};
    try {
      labels = JSON.parse(await exec(conn, `docker inspect --format '{{json .Config.Labels}}' ${shellQuote(containerName)}`)) || {};
    } catch {}
    // Build info is only read for a container of this stack: for a manual stack one its
    // `compose ps` lists, for a detected stack one carrying its file list and project. Checked
    // before either the label or the stack setting is used.
    if (!(await inStack(conn, dc, stack, containerName, labels))) {
      return res.status(404).json({ error: `${containerName} is not part of this stack` });
    }
    // A label of another service of the stack is not used for this one.
    if (labels[LABELS.service] !== serviceName) labels = {};
    const vi = resolveVersionInfo(labels, serviceName, parseVersionInfoJson(stack));
    if (!vi) return res.status(404).json({ error: 'No version info configured for this service' });
    const raw = await exec(conn, `${dc} ${composeArgs(res.locals.stack)} exec -T ${shellQuote(serviceName)} cat ${shellQuote(vi.path)}`);
    res.json(parseVersionInfo(raw, vi.format));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
