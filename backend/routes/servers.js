const router = require('express').Router();
const { spawn } = require('child_process');
const { composeCmd, INVALID_COMPOSE_CMD } = require('../services/validate');
const db = require('../db');
const { connect, exec } = require('../services/ssh');
const { parseComposePs, parseBatchInspect } = require('../services/docker');
const { groupContainers, syncDetectedStacks } = require('../services/stacks');
const { recordOccupied } = require('../services/stack-presence');
const { getNote } = require('../notes');
const { decryptField } = require('../encryption');
const { shellQuote } = require('../services/shell');
const { rejectDisabledEnv } = require('../services/server-enabled');

router.param('env', rejectDisabledEnv);

// Runs fn over items, at most `limit` at a time (one SSH connection, a few channels).
async function eachLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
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
    } catch {
      throw new Error(`docker inspect output could not be read${stderr ? `: ${stderr}` : ` (${out.trim().slice(0, 200) || 'empty'})`}`);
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
    // A failed ps is shown on that stack (and keeps its containers from being detected).
    const manualRows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ? AND auto = 0').all(server.id);
    const manual = new Map();
    await eachLimited(manualRows, 4, async (row) => {
      try {
        manual.set(row.id, { list: parseComposePs(await exec(conn, `${dc} -f ${shellQuote(row.path)} ps --all --format json`)) });
      } catch (err) {
        manual.set(row.id, { error: err.message });
      }
    });

    // Every other container: one `docker ps -a` + one batch inspect for the whole host, grouped
    // into detected stacks by their compose labels (services/stacks.js).
    const containers = await listContainers(conn);

    syncDetectedStacks(db, server.id, containers, manual);
    const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(server.id);
    const { stacks, standalone, occupied } = groupContainers(containers, rows, { note: (name) => getNote(env, name), manual });
    recordOccupied(server.id, occupied);

    res.json({ env, stacks, standalone });
  } catch (err) {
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
