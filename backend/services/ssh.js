const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');
const { shellQuote } = require('./shell');

const REPO_ROOT = path.join(__dirname, '..', '..');

// One connection per environment, reused across requests
const connections = {};

function buildConnectConfig(sshCfg) {
  const cfg = {
    host: sshCfg.host,
    port: 22,
    username: sshCfg.username,
    readyTimeout: 10000,
    // Notice a dead connection (about a minute) instead of waiting on it forever.
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
  };
  if (sshCfg.privateKeyPath) {
    const keyPath = path.isAbsolute(sshCfg.privateKeyPath)
      ? sshCfg.privateKeyPath
      : path.join(REPO_ROOT, sshCfg.privateKeyPath);
    cfg.privateKey = fs.readFileSync(keyPath);
    const passphrase = sshCfg.passphrase;
    if (passphrase) cfg.passphrase = passphrase;
    // if empty string or absent, do NOT set passphrase (ssh2 needs undefined for unencrypted keys)
  } else {
    cfg.password = sshCfg.password;
  }
  return cfg;
}

function connect(env, serverCfg) {
  return new Promise((resolve, reject) => {
    if (connections[env]?.connected) {
      return resolve(connections[env]);
    }
    const conn = new Client();
    conn.on('ready', () => {
      conn.connected = true;
      connections[env] = conn;
      resolve(conn);
    });
    conn.on('error', (err) => reject(err));
    conn.on('close', () => {
      conn.connected = false;
      delete connections[env];
    });
    conn.connect(buildConnectConfig({
      host: serverCfg.host,
      ...serverCfg.ssh,
    }));
  });
}

// A command that has not finished after this long is abandoned, so a hung
// `up --pull` cannot hold the stack lock forever. Override per call with { timeoutMs }.
const DEFAULT_EXEC_TIMEOUT_MS = 15 * 60 * 1000;

function exec(conn, command, { timeoutMs = DEFAULT_EXEC_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, stream) => {
      if (err) return reject(err);
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        try { stream.close(); } catch { /* already gone */ }
        reject(new Error(`Command timed out after ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`} and was abandoned; check the server`));
      }, timeoutMs);
      // Keep the raw bytes and decode once: a multibyte UTF-8 character split across
      // two chunks would be corrupted if each chunk were decoded on its own.
      const out = [];
      const errOut = [];
      stream.on('data', (d) => out.push(Buffer.from(d)));
      stream.stderr.on('data', (d) => errOut.push(Buffer.from(d)));
      stream.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(errOut).toString('utf8');
        if (code !== 0) {
          const failure = new Error(`Command failed (exit ${code}): ${stderr || stdout}`);
          failure.exitCode = code; // callers can tell a failed `test -e` from a broken connection
          return reject(failure);
        }
        resolve(stdout);
      });
    });
  });
}

async function readFile(conn, remotePath) {
  return exec(conn, `cat ${shellQuote(remotePath)}`);
}

async function writeFile(conn, remotePath, content) {
  // Write via base64 to avoid any shell quoting issues with special characters
  const b64 = Buffer.from(content).toString('base64');
  await exec(conn, `echo '${b64}' | base64 -d > ${shellQuote(remotePath)}`);
}

function disconnect(env) {
  if (connections[env]) {
    connections[env].end();
    delete connections[env];
  }
}

module.exports = { DEFAULT_EXEC_TIMEOUT_MS, connect, exec, readFile, writeFile, disconnect };
