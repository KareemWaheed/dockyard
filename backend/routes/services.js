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
const { withStackLock, stackLockKey, hostKey } = require('../services/stack-lock');
const { resolveStackRef, isMultiFile, rowFiles, composeProject } = require('../services/stacks');

router.param('env', rejectDisabledEnv);

// Reading the files of the directory and of other stacks, and docker ps, while the locks are held:
// short, so a hung mount or dockerd cannot hold the host's router lock for long (the stack's own
// files use the default).
const READ_UNDER_LOCK_MS = 30 * 1000;
// The whole scan of other stacks' files: reads not started by then are skipped (and noted), so
// many slow files cannot hold the router lock for minutes in waves of 30s reads.
const OTHER_STACKS_BUDGET_MS = 60 * 1000;

// Why a remote read failed, for a note or an error: never the command's stdout, which is the
// file's content when stderr is empty. readOptionalFile's own errors (exit 4, 5) carry no output.
function readFailure(err) {
  return err.stdout === undefined ? err.message : `exit ${err.exitCode}${err.stderr ? `: ${err.stderr.trim()}` : ''}`;
}

// The one place a stack is looked up from the URL: `id:<n>`, an absolute path, or an index.
function findStack(server, stackRef) {
  return resolveStackRef(db, server.id, stackRef);
}

// Every stack row on this host: this server's and those of any env row whose host text matches.
function hostRows(server) {
  return db.prepare('SELECT cs.*, s.host AS server_host FROM compose_stacks cs JOIN servers s ON s.id = cs.server_id ORDER BY cs.id').all()
    .filter((row) => row.server_id === server.id || hostKey({ host: row.server_host }) === hostKey(server));
}

// The other compose files that read the same .env: every file of every other stack row on this
// host (manual or detected, under any env row; all files of a detected multi-file row) that has
// a file in this stack's directory. Each file once, never the stack's own.
function sameDirFiles(server, stack) {
  const own = path.normalize(stack.path);
  const dir = path.dirname(own);
  const files = new Set();
  for (const row of hostRows(server)) {
    if (row.id === stack.id) continue;
    const rowPaths = rowFiles(row).map((f) => path.normalize(f));
    if (!rowPaths.some((f) => path.dirname(f) === dir)) continue;
    rowPaths.filter((f) => f !== own).forEach((f) => files.add(f));
  }
  return [...files];
}

// Every compose file of every stack row on this host (any env row whose host text matches; an IP
// and a hostname of one machine do not match) except the stack's own file and `checked` (its
// siblings, read and checked already). A file in this directory under another env row is included.
function otherStackFiles(server, stack, checked) {
  const skip = new Set([path.normalize(stack.path), ...checked]);
  const files = new Set();
  for (const row of hostRows(server)) {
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
  const out = await exec(conn, `docker ps -a --filter ${shellQuote(`label=com.docker.compose.project=${stack.project}`)} --format ${shellQuote(`{{.Label "${label}"}}`)}`, { timeoutMs: READ_UNDER_LOCK_MS });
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
  const out = await exec(conn, `docker ps -a --format ${shellQuote('{{.Names}}\t{{.Labels}}')}`, { timeoutMs: READ_UNDER_LOCK_MS });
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

// Why an .env mode is changed to 600: group/other can read it, the owner cannot write it, or other.
function envModeReason(mode, readable, notWritable, other) {
  const m = parseInt(mode, 8);
  if (m & 0o077) return readable;
  if ((m & 0o200) === 0) return notWritable;
  return other;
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
      const why = envModeReason(mode, 'is readable by other users', 'is not writable by its owner', `is not 600`);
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
      // A file the server refused to read (exit code: missing or inaccessible directory, permission
      // denied) is a fact about that file; a timeout or a broken channel is not, and fails the action.
      const refused = (err) => typeof err.exitCode === 'number' && !err.timedOut;
      const unreadable = []; // { path, reason } skipped for the router check only
      const siblings = [];
      for (const file of sameDirFiles(server, stack)) {
        let content;
        try {
          content = await readOptionalFile({ exec, readFile }, conn, file, { timeoutMs: READ_UNDER_LOCK_MS });
        } catch (err) {
          // Only the router check needs it when nothing goes in .env: skipped like other stacks' files.
          if (!usesEnv && refused(err)) { unreadable.push({ path: file, reason: readFailure(err) }); continue; }
          throw new Error(`Cannot read ${file}, which shares this stack's .env, so nothing was written: ${readFailure(err)}`);
        }
        if (content !== null) siblings.push({ path: file, content });
      }
      let routerNote = null;
      let others = []; // other stacks' files read for the router check: { path, content }
      if (def.traefik) {
        await refuseRouterOnHost(conn, def.name);
        // Other stacks' files only add to the container check above: one the server refuses to
        // read (a stale row whose directory was removed, another user's directory) or that cannot
        // be parsed is skipped and named in the note, so it cannot block every routed Add Service
        // on the host. Each read gets 30s (READ_UNDER_LOCK_MS).
        const files = otherStackFiles(server, stack, siblings.map((s) => s.path).concat(unreadable.map((u) => u.path)));
        // At most 8 reads at once (the connection's channel limit); none is started after the budget.
        const deadline = Date.now() + OTHER_STACKS_BUDGET_MS;
        const read = [];
        const queue = [...files];
        const worker = async () => {
          for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
            if (Date.now() > deadline) { unreadable.push({ path: file, reason: 'not read: the time for the router check ran out' }); continue; }
            try {
              read.push({ path: file, content: await readOptionalFile({ exec, readFile }, conn, file, { timeoutMs: READ_UNDER_LOCK_MS }) });
            } catch (err) {
              if (!refused(err)) throw new Error(`Cannot read ${file} to check Traefik router ${def.name}, so nothing was written: ${readFailure(err)}`);
              unreadable.push({ path: file, reason: readFailure(err) });
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(8, files.length) }, worker));
        others = read.filter((f) => f.content !== null);
        const { skipped } = refuseRouterInOtherStacks(others, def.name);
        const notes = [];
        if (unreadable.length) notes.push(`Could not read ${unreadable.map((u) => `${u.path} (${u.reason.replace(/\s+/g, ' ').trim().slice(0, 120)})`).join(', ')}`);
        if (skipped.length) notes.push(`could not parse ${skipped.map((s) => `${s.path} (${s.reason})`).join(', ')}`);
        const count = unreadable.length + skipped.length;
        if (count) routerNote = `${notes.join('; ')}, so Traefik router ${def.name} was not checked there; check by hand that no service in ${count > 1 ? 'them' : 'it'} declares it.`;
      }
      const planned = planAddService(composeContent, envContent, def, { composeDir, siblings, envBlocked });
      return { composeContent, envContent, siblings, others, snapshot: snapshotOf(composeContent, envContent, siblings, envBlocked), ...planned, note: [planned.note, routerNote].filter(Boolean).join(' ') || null };
    };
    // An existing .env that gets a secret is made private (600) first; a new one is created 600.
    const tightens = (p) => p.env !== null && p.envContent !== null && p.envLines.some((l) => l.secret && !l.reused);
    const modeNote = (mode, done) => (mode ? `.env was mode ${mode}; ${done ? 'it was set' : 'it will be set'} to 600 ${envModeReason(mode, 'because it now holds secrets', 'so the secret can be written', 'for the secret')}.` : null);
    const joinNotes = (...notes) => notes.filter(Boolean).join(' ') || null;
    if (dryRun === true) {
      const p = await plan();
      const mode = tightens(p) ? await privateEnvMode(conn, envPath, false) : null;
      return res.json({ ok: true, preview: { yaml: p.block, env: p.envLines, note: joinNotes(p.note, modeNote(mode, false)), snapshot: `${p.snapshot}.${request}` } });
    }
    let note = null;
    const create = () => withStackLock(stackLockKey(server, stack.path), async () => {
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
        const now = await readOptionalFile({ exec, readFile }, conn, s.path, { timeoutMs: READ_UNDER_LOCK_MS });
        if (now !== s.content) {
          throw Object.assign(new Error(`${s.path}, which shares this stack's .env, changed while Add Service was running; nothing was written. Try again`), { status: 409 });
        }
      }
      // Other stacks' files fed the router check: one edited on the server meanwhile could have
      // started declaring this router. Re-read in parallel (8 at a time), each with the short limit.
      const changedOther = (await Promise.all((p.others || []).map(async (o) => {
        const now = await readOptionalFile({ exec, readFile }, conn, o.path, { timeoutMs: READ_UNDER_LOCK_MS }).catch(() => undefined);
        return now === o.content ? null : o.path;
      }))).find(Boolean);
      if (changedOther) {
        throw Object.assign(new Error(`${changedOther} changed while Add Service was running, so the Traefik router check may be stale; nothing was written. Try again`), { status: 409 });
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
    // (`<host>\0<dir>`; a normalized directory never starts with NUL). It is held through `up`, so the container that carries
    // the router exists before the next request checks.
    await (def.traefik ? withStackLock(`${hostKey(server)}\0\0traefik-routers`, create) : create());
    res.json(note ? { ok: true, note } : { ok: true });
  } catch (err) {
    res.status(err.status === 409 ? 409 : 500).json({ error: err.message });
  }
});

module.exports = router;
