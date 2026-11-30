const router = require('express').Router();
const { spawn } = require('child_process');
const { composeCmd, INVALID_COMPOSE_CMD } = require('../services/validate');
const db = require('../db');
const { connect, exec } = require('../services/ssh');
const { parseBatchInspect } = require('../services/docker');
const { groupContainers, syncDetectedStacks } = require('../services/stacks');
const { getNote } = require('../notes');
const { decryptField } = require('../encryption');
const { shellQuote } = require('../services/shell');
const { rejectDisabledEnv } = require('../services/server-enabled');

router.param('env', rejectDisabledEnv);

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
    // One `docker ps -a` + one batch inspect for the whole host; containers are grouped into
    // stacks by their compose labels (services/stacks.js), so stacks need not be registered.
    const listContainers = async () => {
      const ids = (await exec(conn, 'docker ps -a --no-trunc --format "{{.ID}}"')).split('\n').map((s) => s.trim()).filter(Boolean);
      if (!ids.length) return [];
      const inspectMap = parseBatchInspect(await exec(conn, `docker inspect ${ids.map(shellQuote).join(' ')}`));
      return Object.entries(inspectMap).map(([name, info]) => ({ name, ...info }));
    };
    // `docker inspect` fails when a container went away after `ps` (e.g. during a recreate):
    // list again once. No fallback after that: without labels every container would look standalone.
    let containers;
    try {
      containers = await listContainers();
    } catch {
      containers = await listContainers();
    }

    syncDetectedStacks(db, server.id, containers);
    const rows = db.prepare('SELECT * FROM compose_stacks WHERE server_id = ?').all(server.id);
    const { stacks, standalone } = groupContainers(containers, rows, { note: (name) => getNote(env, name) });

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
