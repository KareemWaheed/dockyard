const router = require('express').Router();
const db = require('../db');
const path = require('path').posix;
const crypto = require('crypto');
const { connect, exec, readFile, writeFile } = require('../services/ssh');
const { validateAddService, planAddService, needsEnvFile, envRows, refuseRouterInOtherStacks } = require('../services/add-service');
const { decryptField } = require('../encryption');
const { shellQuote } = require('../services/shell');
const { composeCmd, INVALID_COMPOSE_CMD } = require('../services/validate');
const { readOptionalFile, applyComposeChange } = require('../services/compose-apply');
const { rejectDisabledEnv } = require('../services/server-enabled');
const { withStackLock, stackLockKey } = require('../services/stack-lock');
const { resolveStackRef, isMultiFile, rowFiles, composeProject } = require('../services/stacks');

router.param('env', rejectDisabledEnv);

// The one place a stack is looked up from the URL: `id:<n>`, an absolute path, or an index.
function findStack(server, stackRef) {
  return resolveStackRef(db, server.id, stackRef);
}

// The other compose files that read the same .env: every file of every other stack row of this
// server (manual or detected; all files of a detected multi-file row) that has a file in this
// stack's directory. Each file once, never the stack's own.
function sameDirFiles(server, stack) {
  const own = path.normalize(stack.path);
  const dir = path.dirname(own);
  const files = new Set();
  for (const row of db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id').all(server.id)) {
    if (row.id === stack.id) continue;
    const rowPaths = rowFiles(row).map((f) => path.normalize(f));
    if (!rowPaths.some((f) => path.dirname(f) === dir)) continue;
    rowPaths.filter((f) => f !== own).forEach((f) => files.add(f));
  }
  return [...files];
}

// Traefik router names are global on a Docker host, and several env rows may point at one host.
const hostKey = (server) => String(server.host || '').trim().toLowerCase();

// Every compose file of every stack row on this host (any env row whose host text matches; an IP
// and a hostname of one machine do not match) except the stack's own file and `checked` (its
// siblings, read and checked already). A file in this directory under another env row is included.
function otherStackFiles(server, stack, checked) {
  const skip = new Set([path.normalize(stack.path), ...checked]);
  const rows = db.prepare('SELECT cs.*, s.host AS server_host FROM compose_stacks cs JOIN servers s ON s.id = cs.server_id ORDER BY cs.id').all()
    .filter((row) => row.server_id === server.id || hostKey({ host: row.server_host }) === hostKey(server));
  const files = new Set();
  for (const row of rows) {
    if (row.id === stack.id) continue;
    rowFiles(row).map((f) => path.normalize(f)).filter((f) => !skip.has(f)).forEach((f) => files.add(f));
  }
  return [...files];
}

// Dockyard writes the .env next to the compose file. A detected stack was started by someone
// else and reads its .env from its project working directory, which can differ (e.g. started
// with --project-directory): then new variables would land in a file it does not read. Its
// containers' working_dir label must equal the compose file's directory. Returns why the .env
// cannot be used (no project, no containers, another directory), or null when it can; the
// planner then writes the tag inline and refuses secret rows.
async function detectedEnvProblem(conn, stack, composeDir) {
  if (!stack.auto) return null;
  const unconfirmed = (why) => `${why}, so Dockyard cannot confirm which .env it reads`;
  if (!stack.project) return unconfirmed('this detected stack has no known compose project');
  const label = 'com.docker.compose.project.working_dir';
  // In `docker ps --format`, .Labels is one comma-joined string: `index .Labels` fails there
  // ("cannot index slice/array with type string"); `.Label "<key>"` reads one label.
  const out = await exec(conn, `docker ps -a --filter ${shellQuote(`label=com.docker.compose.project=${stack.project}`)} --format ${shellQuote(`{{.Label "${label}"}}`)}`);
  const lines = out.split('\n').map((s) => s.trim()).filter(Boolean);
  // Anything that is not an absolute path (e.g. a template error printed with exit 0) is not a directory.
  if (lines.some((l) => !l.startsWith('/'))) return unconfirmed(`docker did not report the working directory of project ${stack.project} (${lines.find((l) => !l.startsWith('/')).slice(0, 120)})`);
  const dirs = [...new Set(lines.map((d) => path.normalize(d).replace(/(.)\/+$/, '$1')))];
  if (!dirs.length) return unconfirmed(`no container of project ${stack.project} reports its working directory`);
  const other = dirs.find((d) => d !== composeDir);
  if (other) return unconfirmed(`project ${stack.project} runs from ${other}, not from ${composeDir} where its compose file is`);
  return null;
}

// Traefik router and service names are global across every container on the host (any stack,
// Dockyard-managed or not). Refuse a name some container's labels already use.
async function refuseRouterOnHost(conn, router) {
  const out = await exec(conn, `docker ps -a --format ${shellQuote('{{.Names}}\t{{.Labels}}')}`);
  const prefixes = [`traefik.http.routers.${router}.`, `traefik.http.services.${router}.`];
  for (const line of out.split('\n')) {
    const [container, labels = ''] = line.split('\t');
    if (!container) continue;
    if (labels.split(',').some((l) => prefixes.some((p) => l.trim().startsWith(p)))) {
      // A container named like the new service is usually left over from a failed `up` of an
      // earlier attempt (files are rolled back, containers are not).
      const leftover = container === router
        ? ` A container named ${router} already exists, probably left by an earlier attempt whose start failed; remove it (docker rm ${router}) and try again.`
        : ' Choose another service name.';
      throw new Error(`Traefik router ${router} is already used by container ${container} on this server.${leftover}`);
    }
  }
}

// What a plan was computed from: the compose file, the .env and the files sharing it. The
// preview returns it; Create sends it back and is refused when the files changed meanwhile.
// envBlocked (why the .env cannot be used, from docker labels) is part of it too: if it changes,
// the tag would go to a different place than the preview showed.
function snapshotOf(composeContent, envContent, siblings, envBlocked = null) {
  const h = crypto.createHash('sha256');
  // Each part is length-prefixed, so no two different sets of files hash alike.
  for (const part of [composeContent, envContent, ...siblings.flatMap((s) => [s.path, s.content]), envBlocked]) {
    h.update(part === null ? 'missing;' : `${Buffer.byteLength(part)}:`).update(part ?? '');
  }
  return h.digest('hex');
}

// Keyed per process: the request digest covers secret values, and a plain hash of a short secret
// could be guessed offline from the preview response. A restart only means "Preview again".
const REQUEST_KEY = crypto.randomBytes(32);

// What a plan was computed for: the stack (server, row, compose file) and the request's service
// definition, field by field in a fixed order (environment as rows, secret as a boolean). The
// preview's snapshot carries it next to the files' hash, so a Create whose body differs from the
// previewed one (another value, secret flag, Traefik setting or stack) is refused.
function requestDigest(server, stack, def) {
  const t = def.traefik;
  const canonical = JSON.stringify([
    server.id, stack.id, path.normalize(stack.path),
    def.name, def.image, def.tag ?? null, def.ports ?? null, def.restart ?? null,
    envRows(def.environment).map((r) => [r.key, r.value, !!r.secret]),
    t ? [t.hosts ?? null, t.pathPrefix ?? null, t.port ?? null, t.middlewares ?? null] : null,
  ]);
  return crypto.createHmac('sha256', REQUEST_KEY).update(canonical).digest('hex');
}

// Secrets must not land in a .env other users can read, and Dockyard must be able to write it.
// Returns null when the existing .env is already 600, else its current mode (e.g. '644', or
// '400' which the owner cannot write); with `fix`, also runs chmod 600 and throws if that fails
// (nothing has been written yet). The chmod is not undone if the action is rolled back afterwards.
async function privateEnvMode(conn, envPath, fix) {
  const quoted = shellQuote(envPath);
  let mode;
  try {
    mode = (await exec(conn, `stat -L -c %a ${quoted}`)).trim(); // -L: the file a symlink points at, which chmod changes
  } catch (err) {
    throw new Error(`Cannot check the permissions of ${envPath}, so no secret was written: ${err.message}`);
  }
  // stat prints no leading zeros: mode 000 is `0`, 040 is `40`.
  if (!/^[0-7]{1,4}$/.test(mode)) throw new Error(`Cannot check the permissions of ${envPath} (stat printed ${JSON.stringify(mode)}), so no secret was written`);
  if (parseInt(mode, 8) === 0o600) return null;
  if (fix) {
    try {
      await exec(conn, `chmod 600 ${quoted}`);
    } catch (err) {
      const why = parseInt(mode, 8) & 0o077 ? 'is readable by other users' : 'is not owner read-write';
      throw new Error(`${envPath} ${why} (mode ${mode}) and chmod 600 failed, so no secret was written: ${err.message}`);
    }
  }
  return mode;
}

// POST /api/services/:env/:stackRef — `id:<n>`, an absolute path, or an index (rows in id order)
// body: { name, image, tag?, ports, restart, environment, traefik?, dryRun? }
//   environment: [{ key, value, secret }] (secret rows go to .env) or the old { KEY: value } form (all inline)
//   traefik: { hosts, pathPrefix?, port, middlewares[] } or absent for an internal service
//   dryRun: true plans only and returns { preview: { yaml, env, note, snapshot } } (secret values masked); nothing is written
//   snapshot: the preview's snapshot (`<files hash>.<request digest>`); when given, Create is refused
//     if its body or stack differs from the previewed one, or if the files changed since
router.post('/:env/:stackIdx', async (req, res) => {
  const { env, stackIdx } = req.params;
  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown env: ${env}` });

  const stack = findStack(server, stackIdx);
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

  const { name, image, tag, ports, environment, restart, traefik, dryRun, snapshot } = req.body || {};
  // Only a real boolean: a string "false" must not run a preview (or, worse, read as true).
  if (dryRun !== undefined && typeof dryRun !== 'boolean') return res.status(400).json({ error: 'dryRun must be true or false' });
  const def = { name, image, tag, ports, environment, restart, traefik: traefik || undefined };
  const invalid = validateAddService(def);
  if (invalid) return res.status(400).json({ error: invalid });

  if (snapshot !== undefined && typeof snapshot !== 'string') return res.status(400).json({ error: 'snapshot must be a string' });
  const request = requestDigest(server, stack, def);
  // The body must be the one that was previewed: checked first, nothing is read for it.
  if (snapshot !== undefined && snapshot.split('.')[1] !== request) {
    return res.status(409).json({ error: 'This request differs from the preview; nothing was written. Preview again' });
  }

  const dc = composeCmd(server);
  if (!dc) return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  try {
    const conn = await connect(env, serverCfg);
    const envPath = path.join(path.dirname(stack.path), '.env');
    const composeDir = path.dirname(path.normalize(stack.path));
    const usesEnv = needsEnvFile(def);
    // Reads the files and plans the change. The .env is only read when something may go in it;
    // the other compose files of the directory when something goes in .env or Traefik router
    // names are checked.
    const plan = async () => {
      const composeContent = await readFile(conn, stack.path);
      if (!usesEnv && !def.traefik) return { composeContent, envContent: null, snapshot: snapshotOf(composeContent, null, []), ...planAddService(composeContent, null, def) };
      const envBlocked = usesEnv ? await detectedEnvProblem(conn, stack, composeDir) : null;
      const envContent = usesEnv ? await readOptionalFile({ exec, readFile }, conn, envPath) : null;
      // Every compose file of this directory reads the .env: an unreadable one is not guessed at.
      // A file that no longer exists (a stale stack row) reads nothing, so it is skipped.
      const siblings = [];
      for (const file of sameDirFiles(server, stack)) {
        let content;
        try {
          content = await readOptionalFile({ exec, readFile }, conn, file);
        } catch (err) {
          throw new Error(`Cannot read ${file}, which shares this stack's .env, so nothing was written: ${err.message}`);
        }
        if (content !== null) siblings.push({ path: file, content });
      }
      let routerNote = null;
      if (def.traefik) {
        await refuseRouterOnHost(conn, def.name);
        // Other stacks' files only add to the container check above: one that cannot be read (a
        // stale row whose directory was removed, another user's directory) or parsed is skipped
        // and named in the note, so it cannot block every routed Add Service on the host.
        const files = otherStackFiles(server, stack, siblings.map((s) => s.path).concat(sameDirFiles(server, stack)));
        const read = await Promise.all(files.map((file) => readOptionalFile({ exec, readFile }, conn, file)
          .then((content) => ({ path: file, content }), () => ({ path: file, unreadable: true }))));
        const { skipped } = refuseRouterInOtherStacks(read.filter((f) => !f.unreadable && f.content !== null), def.name);
        const notChecked = read.filter((f) => f.unreadable).map((f) => f.path).concat(skipped);
        if (notChecked.length) routerNote = `Could not read ${notChecked.join(', ')} to check Traefik router ${def.name} there; check by hand that no service in ${notChecked.length > 1 ? 'them' : 'it'} declares it.`;
      }
      const planned = planAddService(composeContent, envContent, def, { composeDir, siblings, envBlocked });
      return { composeContent, envContent, siblings, snapshot: snapshotOf(composeContent, envContent, siblings, envBlocked), ...planned, note: [planned.note, routerNote].filter(Boolean).join(' ') || null };
    };
    // An existing .env that gets a secret is made private (600) first; a new one is created 600.
    const tightens = (p) => p.env !== null && p.envContent !== null && p.envLines.some((l) => l.secret && !l.reused);
    const modeNote = (mode, done) => (mode ? `.env was mode ${mode}; ${done ? 'it was set' : 'it will be set'} to 600 because it now holds secrets.` : null);
    const joinNotes = (...notes) => notes.filter(Boolean).join(' ') || null;
    if (dryRun === true) {
      const p = await plan();
      const mode = tightens(p) ? await privateEnvMode(conn, envPath, false) : null;
      return res.json({ ok: true, preview: { yaml: p.block, env: p.envLines, note: joinNotes(p.note, modeNote(mode, false)), snapshot: `${p.snapshot}.${request}` } });
    }
    let note = null;
    const create = () => withStackLock(stackLockKey(env, stack.path), async () => {
      const p = await plan();
      if (snapshot !== undefined && snapshot.split('.')[0] !== p.snapshot) {
        throw Object.assign(new Error("The stack's files changed since the preview; nothing was written. Preview again"), { status: 409 });
      }
      // Last look right before writing: the lock only keeps out this process, not edits on the server.
      const composeNow = await readFile(conn, stack.path);
      const envNow = usesEnv ? await readOptionalFile({ exec, readFile }, conn, envPath) : null;
      if (composeNow !== p.composeContent || (usesEnv && envNow !== p.envContent)) {
        throw Object.assign(new Error("The stack's files changed while Add Service was running; nothing was written. Try again"), { status: 409 });
      }
      // The compose files sharing the .env fed the variable and router checks: they must not have
      // changed either (one edited meanwhile could start using a name this request writes).
      for (const s of p.siblings || []) {
        const now = await readOptionalFile({ exec, readFile }, conn, s.path);
        if (now !== s.content) {
          throw Object.assign(new Error(`${s.path}, which shares this stack's .env, changed while Add Service was running; nothing was written. Try again`), { status: 409 });
        }
      }
      // Only now, with the write about to happen, is the .env made 600.
      const changedMode = tightens(p) ? await privateEnvMode(conn, envPath, true) : null;
      note = joinNotes(p.note, modeNote(changedMode, true));
      const files = [{ path: stack.path, previous: p.composeContent, next: p.compose }];
      // ...and set to 600 again right before the .env write (the check above may be stale by then).
      if (p.env !== null) files.push({ path: envPath, previous: p.envContent, next: p.env, createMode: '600', ensureMode: tightens(p) ? '600' : undefined });
      try {
        await applyComposeChange({ conn, exec, readFile, writeFile }, {
          dc, stackPath: stack.path, project: composeProject(stack), files, upArgs: shellQuote(name),
        });
      } catch (err) {
        // The file contents are rolled back, its permissions are not.
        if (changedMode) err.message += ` ${envPath} was set from mode ${changedMode} to 600 before the write and stays 600.`;
        throw err;
      }
    });
    // Traefik router names are global on the host, so the router check and the deploy that adds
    // the router must not overlap with another stack's: a per-host lock (env rows sharing a host
    // share it), always taken outside the stack lock (one fixed order, so two requests never wait
    // on each other's lock). Its key has two NUL separators, so it can never equal a stack key
    // (`<env>\0<dir>`; a path has no NUL). It is held through `up`, so the container that carries
    // the router exists before the next request checks.
    await (def.traefik ? withStackLock(`${hostKey(server)}\0\0traefik-routers`, create) : create());
    res.json(note ? { ok: true, note } : { ok: true });
  } catch (err) {
    res.status(err.status === 409 ? 409 : 500).json({ error: err.message });
  }
});

module.exports = router;
