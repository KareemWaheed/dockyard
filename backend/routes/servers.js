const router = require('express').Router();
const { spawn } = require('child_process');
const { composeCmd, INVALID_COMPOSE_CMD } = require('../services/validate');
const db = require('../db');
const { connect, exec } = require('../services/ssh');
const { parseComposePs, parseBatchInspect } = require('../services/docker');
const { groupContainers, syncDetectedStacks } = require('../services/stacks');
const { recordOccupied, clearOccupied } = require('../services/stack-presence');
const { getNote } = require('../notes');
const { decryptField } = require('../encryption');
const { shellQuote } = require('../services/shell');
const { rejectDisabledEnv } = require('../services/server-enabled');

router.param('env', rejectDisabledEnv);

const firstLine = (text) => String(text || '').trim().split('\n')[0];

// The line that explains a failed command: the first non-empty line that is not a Compose warning
// (Compose prints warnings such as "`version` is obsolete" before the real error).
const errorLine = (text) => {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => !/level=warn|^WARN\[/i.test(l)) || lines[0] || '';
};

// The dashboard poll must not inherit the 15-minute deploy limit of `exec`.
const POLL_PS_TIMEOUT_MS = 30000;

// One manual stack's `compose ps` (as before stack detection). Any failure without an exit code
// that is not a timeout (a channel that could not open, output that does not parse) is retried
// once; a timeout is not retried. Returns { list } or
// { error, exitCode }: `error` is one line only (the full text goes to the server log).
async function manualPs(conn, dc, row) {
  const cmd = `${dc} -f ${shellQuote(row.path)} ps --all --format json`;
  let err;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return { list: parseComposePs(await exec(conn, cmd, { timeoutMs: POLL_PS_TIMEOUT_MS })) };
    } catch (e) {
      err = e;
      if (e.exitCode != null || e.timedOut) break;
    }
  }
  console.error(`compose ps failed for stack ${row.id} (${row.path}):`, err.message);
  const detail = err.exitCode != null ? errorLine(String(err.message).replace(/^Command failed \(exit \d+\):\s*/, '')) : '';
  return { error: detail ? `Command failed (exit ${err.exitCode}): ${detail}` : firstLine(err.message), exitCode: err.exitCode ?? null };
}

// Every container on the host, inspected in one call. A container that went away after `ps`
// (e.g. during a recreate) makes `docker inspect` exit 1, but it still prints the others: that
// output is used. Output that does not parse lists again once; after that the poll fails with
// inspect's own error (without labels every container would look standalone).
async function listContainers(conn) {
  const once = async () => {
    const ids = (await exec(conn, 'docker ps -a --no-trunc --format "{{.ID}}"')).split('\n').map((s) => s.trim()).filter(Boolean);
    if (!ids.length) return [];
    let out;
    let stderr = '';
    try {
      out = await exec(conn, `docker inspect ${ids.map(shellQuote).join(' ')}`);
    } catch (err) {
      if (err.stdout === undefined) throw err;
      out = err.stdout;
      stderr = (err.stderr || '').trim();
    }
    try {
      return Object.entries(parseBatchInspect(out)).map(([name, info]) => ({ name, ...info }));
    } catch (parseErr) {
      // Never the output itself: inspect data holds env vars and args (credentials).
      throw new Error(`docker inspect output could not be read (${parseErr.message}; ${out.length} bytes)${stderr ? `: ${firstLine(stderr)}` : ''}`);
    }
  };
  try {
    return await once();
  } catch (err) {
    if (!/^docker inspect output could not be read/.test(err.message)) throw err;
    return once();
  }
}

router.get('/:env/containers', async (req, res) => {
  const { env } = req.params;

  const server = db.prepare('SELECT * FROM servers WHERE env_key = ?').get(env);
  if (!server) return res.status(404).json({ error: `Unknown environment: ${env}` });

  // Build serverCfg in the shape ssh.js / connect() expects
  const sshPassword = decryptField(server.ssh_password);
  const sshKeyContent = decryptField(server.ssh_key_content);
  const sshPassphrase = decryptField(server.ssh_passphrase);

  const serverCfg = {
    host: server.host,
    ssh: {
      username: server.ssh_username,
      password: sshPassword || undefined,
      privateKeyPath: server.ssh_key_path || undefined,
      privateKey: sshKeyContent ? Buffer.from(sshKeyContent, 'base64') : undefined,
      passphrase: sshPassphrase || undefined,
    },
  };
  if (!composeCmd(server)) return res.status(400).json({ error: INVALID_COMPOSE_CMD });

  try {
    const conn = await connect(env, serverCfg);
    const dc = composeCmd(server);
    // Manual rows work as they always have: their containers are what `compose ps` lists.
    // A failed ps is shown on that stack and kept as the row's last_error (shown in Settings,
    // also for hidden rows). ssh.exec limits how many run at once on the connection.
    const manualRows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? AND auto = 0').all(server.id);
    const manual = new Map();
    await Promise.all(manualRows.map(async (row) => manual.set(row.id, await manualPs(conn, dc, row))));
    const setError = db.prepare('UPDATE compose_stacks SET last_error = ? WHERE id = ?');
    for (const row of manualRows) {
      const error = manual.get(row.id).error || null;
      if (error !== (row.last_error ?? null)) setError.run(error, row.id);
    }

    // Every other container: one `docker ps -a` + one batch inspect for the whole host, grouped
    // into detected stacks by their compose labels (services/stacks.js).
    const containers = await listContainers(conn);

    syncDetectedStacks(db, server.id, containers, manual);
    const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(server.id);
    const { stacks, standalone, occupied } = groupContainers(containers, rows, { note: (name) => getNote(env, name), manual });
    recordOccupied(server.id, occupied);

    res.json({ env, stacks, standalone });
  } catch (err) {
    // Which stacks have containers is unknown now: Settings Remove hides instead of deleting.
    clearOccupied(server.id);
    res.status(503).json({ error: err.message });
  }
});

// GET /api/servers/vpn-status
// Checks the fortivpn service state on the host machine
router.get('/vpn-status', (req, res) => {
  const proc = spawn('bash', ['-c', 'nsenter -t 1 -m -u -n -i -- systemctl is-active fortivpn']);
  let out = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { out += d; });
  proc.on('close', () => {
    const status = out.trim() || 'unknown';
    res.json({ status, active: status === 'active' });
  });
});

// POST /api/servers/vpn/:action
// Runs start/stop/restart on the fortivpn service locally on the backend machine, streams output
const VPN_COMMANDS = {
  start: 'nsenter -t 1 -m -u -n -i -- systemctl daemon-reload && nsenter -t 1 -m -u -n -i -- systemctl start fortivpn',
  stop: 'nsenter -t 1 -m -u -n -i -- systemctl stop fortivpn',
  restart: 'nsenter -t 1 -m -u -n -i -- systemctl daemon-reload && nsenter -t 1 -m -u -n -i -- systemctl restart fortivpn',
};

router.post('/vpn/:action', (req, res) => {
  const cmd = VPN_COMMANDS[req.params.action];
  if (!cmd) return res.status(400).json({ error: `Unknown VPN action: ${req.params.action}` });

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Transfer-Encoding', 'chunked');

  const proc = spawn('bash', ['-c', cmd]);

  proc.stdout.on('data', (d) => res.write(d));
  proc.stderr.on('data', (d) => res.write(d));
  proc.on('close', (code) => {
    res.write(`\n__EXIT_CODE__${code}`);
    res.end();
  });
});

module.exports = router;
