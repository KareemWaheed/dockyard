const router = require("express").Router();
const db = require("../db");
const { disconnect } = require("../services/ssh");
const { exportConfig, importConfig } = require("../services/backup");
const { encrypt, decryptField } = require("../encryption");
const { isValidComposeCmd, isValidProjectKey, isValidEnvKey, INVALID_COMPOSE_CMD } = require('../services/validate');

const SENSITIVE_FIELDS = ["ssh_password", "ssh_key_content", "ssh_passphrase"];

// ─── Servers ────────────────────────────────────────────────────────────────

router.get("/servers", (req, res) => {
  const servers = db.prepare("SELECT * FROM servers").all();
  const stacks = db
    .prepare("SELECT * FROM compose_stacks ORDER BY position IS NULL, position, id")
    .all();
  const result = servers.map((s) => ({
    ...s,
    ssh_password: decryptField(s.ssh_password),
    ssh_key_content: decryptField(s.ssh_key_content),
    ssh_passphrase: decryptField(s.ssh_passphrase),
    stacks: stacks
      .filter((st) => st.server_id === s.id)
      .map((st) => {
        let versionInfo = {};
        try { versionInfo = JSON.parse(st.version_info_json || "{}"); } catch {}
        return { ...st, versionInfo };
      }),
  }));
  res.json(result);
});

router.post("/servers", (req, res) => {
  const {
    env_key,
    name,
    host,
    ssh_username,
    ssh_password,
    ssh_key_path,
    ssh_key_content,
    ssh_passphrase,
    docker_compose_cmd,
    aws_sg_id,
    maintenance_flag_path,
    stacks,
  } = req.body;
  if (!isValidEnvKey(env_key)) {
    return res.status(400).json({ error: 'Environment key must use letters, digits, dash or underscore (e.g. stage, prod-eu).' });
  }
  if (docker_compose_cmd != null && docker_compose_cmd !== '' && !isValidComposeCmd(docker_compose_cmd)) {
    return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  }
  const info = db
    .prepare(
      `
    INSERT INTO servers (env_key, name, host, ssh_username, ssh_password, ssh_key_path,
                         ssh_key_content, ssh_passphrase, docker_compose_cmd, aws_sg_id,
                         maintenance_flag_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    )
    .run(
      env_key,
      name,
      host,
      ssh_username,
      encrypt(ssh_password ?? null),
      ssh_key_path ?? null,
      encrypt(ssh_key_content ?? null),
      encrypt(ssh_passphrase ?? null),
      docker_compose_cmd ?? "docker compose",
      aws_sg_id ?? null,
      maintenance_flag_path ?? null,
    );
  const serverId = info.lastInsertRowid;
  upsertStacks(Number(serverId), stacks || []);
  res.json({ id: serverId });
});

// Saves a server's stack rows from Settings. Rows are updated in place (matched by id, or by
// path when the payload has no id) so their ids stay stable; rows missing from the payload are
// deleted; the payload order becomes `position`. A detected (auto) row keeps its path: it is
// the compose file its containers carry.
function upsertStacks(serverId, stacks) {
  const existing = db.prepare("SELECT * FROM compose_stacks WHERE server_id = ?").all(serverId);
  const byId = new Map(existing.map((r) => [r.id, r]));
  const update = db.prepare(
    "UPDATE compose_stacks SET name = ?, path = ?, version_info_json = ?, hidden = ?, position = ? WHERE id = ?",
  );
  const insert = db.prepare(
    "INSERT INTO compose_stacks (server_id, name, path, version_info_json, hidden, position, auto) VALUES (?, ?, ?, ?, ?, ?, 0)",
  );
  const remove = db.prepare("DELETE FROM compose_stacks WHERE id = ?");
  db.transaction(() => {
    const kept = new Set();
    stacks.forEach((stack, position) => {
      const viJson = JSON.stringify(stack.versionInfo || {});
      const hidden = stack.hidden ? 1 : 0;
      let row = stack.id != null ? byId.get(Number(stack.id)) : undefined;
      if (!row && stack.path) row = existing.find((r) => !kept.has(r.id) && r.path === stack.path);
      if (row && !kept.has(row.id)) {
        update.run(stack.name || row.name, row.auto ? row.path : stack.path, viJson, hidden, position, row.id);
        kept.add(row.id);
      } else {
        const info = insert.run(serverId, stack.name, stack.path, viJson, hidden, position);
        kept.add(Number(info.lastInsertRowid));
      }
    });
    for (const r of existing) if (!kept.has(r.id)) remove.run(r.id);
  })();
}

router.put("/servers/:id", (req, res) => {
  const { id } = req.params;
  const {
    name,
    host,
    ssh_username,
    ssh_password,
    ssh_key_path,
    ssh_key_content,
    ssh_passphrase,
    docker_compose_cmd,
    aws_sg_id,
    maintenance_flag_path,
    stacks,
  } = req.body;
  if (docker_compose_cmd != null && docker_compose_cmd !== '' && !isValidComposeCmd(docker_compose_cmd)) {
    return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  }
  db.prepare(
    `
    UPDATE servers SET name=?, host=?, ssh_username=?, ssh_password=?, ssh_key_path=?,
      ssh_key_content=?, ssh_passphrase=?, docker_compose_cmd=?, aws_sg_id=?,
      maintenance_flag_path=? WHERE id=?
  `,
  ).run(
    name,
    host,
    ssh_username,
    encrypt(ssh_password ?? null),
    ssh_key_path ?? null,
    encrypt(ssh_key_content ?? null),
    encrypt(ssh_passphrase ?? null),
    docker_compose_cmd ?? "docker compose",
    aws_sg_id ?? null,
    maintenance_flag_path ?? null,
    id,
  );
  if (stacks !== undefined) upsertStacks(Number(id), stacks);
  // Drop cached SSH connection so next request reconnects
  const server = db.prepare("SELECT env_key FROM servers WHERE id = ?").get(id);
  if (server) disconnect(server.env_key);
  res.json({ ok: true });
});

// Separate from PUT, which rewrites every field: body { enabled: boolean }.
router.patch("/servers/:id/enabled", (req, res) => {
  const { enabled } = req.body || {};
  if (typeof enabled !== "boolean") {
    return res.status(400).json({ error: "enabled must be true or false" });
  }
  const server = db.prepare("SELECT env_key FROM servers WHERE id = ?").get(req.params.id);
  if (!server) return res.status(404).json({ error: "Server not found" });
  db.prepare("UPDATE servers SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, req.params.id);
  if (!enabled) disconnect(server.env_key);
  res.json({ ok: true });
});

router.delete("/servers/:id", (req, res) => {
  const { id } = req.params;
  const server = db.prepare("SELECT env_key FROM servers WHERE id = ?").get(id);
  db.prepare("DELETE FROM servers WHERE id = ?").run(id);
  if (server) disconnect(server.env_key);
  res.json({ ok: true });
});

// ─── Notifications ───────────────────────────────────────────────────────────

router.get("/notifications", (req, res) => {
  res.json(db.prepare("SELECT * FROM notifications").all());
});

router.post("/notifications", (req, res) => {
  const { type, label, config_json, enabled = 1, envs_json } = req.body;
  const info = db
    .prepare(
      `
    INSERT INTO notifications (type, label, config_json, enabled, envs_json)
    VALUES (?, ?, ?, ?, ?)
  `,
    )
    .run(
      type,
      label,
      JSON.stringify(config_json),
      enabled ? 1 : 0,
      envs_json ? JSON.stringify(envs_json) : null,
    );
  res.json({ id: info.lastInsertRowid });
});

router.put("/notifications/:id", (req, res) => {
  const { id } = req.params;
  const { type, label, config_json, enabled, envs_json } = req.body;
  db.prepare(
    `
    UPDATE notifications SET type=?, label=?, config_json=?, enabled=?, envs_json=? WHERE id=?
  `,
  ).run(
    type,
    label,
    JSON.stringify(config_json),
    enabled ? 1 : 0,
    envs_json ? JSON.stringify(envs_json) : null,
    id,
  );
  res.json({ ok: true });
});

router.delete("/notifications/:id", (req, res) => {
  db.prepare("DELETE FROM notifications WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

router.post("/notifications/:id/test", async (req, res) => {
  const { sendTestNotification } = require("../services/notify");
  const row = db.prepare("SELECT * FROM notifications WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Notifier not found" });
  try {
    await sendTestNotification(row);
    res.json({ ok: true });
  } catch (err) {
    // 422, not 5xx: proxies like Cloudflare replace 5xx bodies with their own page.
    res.status(422).json({ error: err.message });
  }
});

// ─── CapRover Targets ────────────────────────────────────────────────────────
// One row per (project, env). app_token is stored encrypted and returned
// masked — the UI never needs to read it back, only overwrite it.

router.get("/caprover-targets", (req, res) => {
  const rows = db
    .prepare(
      "SELECT id, project, env_key, name, caprover_url, app_name, created_at FROM caprover_targets ORDER BY project, env_key",
    )
    .all();
  res.json(rows);
});

// POST /caprover-targets/test — body: { caprover_url, app_name, app_token, id? }
// Validates the CapRover connection without saving. A blank app_token with an
// id falls back to the stored token (testing an existing target from the edit
// form, where the token field is write-only).
router.post("/caprover-targets/test", async (req, res) => {
  const { caprover_url, app_name, app_token, id } = req.body;
  if (!caprover_url || !app_name) {
    return res
      .status(400)
      .json({ error: "caprover_url and app_name are required" });
  }
  let token = app_token;
  if (!token && id) {
    const existing = db
      .prepare("SELECT app_token FROM caprover_targets WHERE id = ?")
      .get(id);
    if (existing) token = decryptField(existing.app_token);
  }
  if (!token) return res.status(400).json({ error: "app_token is required" });

  const { testConnection } = require("../services/caprover");
  try {
    const result = await testConnection({
      caproverUrl: caprover_url,
      appName: app_name,
      appToken: token,
    });
    res.json(result);
  } catch (err) {
    // Deliberately 200: proxies like Cloudflare replace origin 5xx bodies with
    // their own error page, which would swallow the real failure reason.
    res.json({ ok: false, error: err.message });
  }
});

router.post("/caprover-targets", (req, res) => {
  const { project, env_key, name, caprover_url, app_name, app_token } =
    req.body;
  if (!project || !env_key || !caprover_url || !app_name || !app_token) {
    return res.status(400).json({
      error:
        "project, env_key, caprover_url, app_name and app_token are required",
    });
  }
  try {
    const info = db
      .prepare(
        `
      INSERT INTO caprover_targets (project, env_key, name, caprover_url, app_name, app_token)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
      )
      .run(
        project,
        env_key,
        name || env_key,
        caprover_url,
        app_name,
        encrypt(app_token),
      );
    res.json({ id: info.lastInsertRowid });
  } catch (err) {
    if (/UNIQUE/.test(err.message))
      return res.status(409).json({
        error: "A target for this project + environment already exists",
      });
    throw err;
  }
});

router.put("/caprover-targets/:id", (req, res) => {
  const { id } = req.params;
  const existing = db
    .prepare("SELECT * FROM caprover_targets WHERE id = ?")
    .get(id);
  if (!existing) return res.status(404).json({ error: "Not found" });
  const { project, env_key, name, caprover_url, app_name, app_token } =
    req.body;
  // Blank token means "keep the current one" (same convention as Flyway DB passwords)
  const token = app_token ? encrypt(app_token) : existing.app_token;
  db.prepare(
    `
    UPDATE caprover_targets SET project=?, env_key=?, name=?, caprover_url=?, app_name=?, app_token=? WHERE id=?
  `,
  ).run(
    project ?? existing.project,
    env_key ?? existing.env_key,
    name ?? existing.name,
    caprover_url ?? existing.caprover_url,
    app_name ?? existing.app_name,
    token,
    id,
  );
  res.json({ ok: true });
});

router.delete("/caprover-targets/:id", (req, res) => {
  db.prepare("DELETE FROM caprover_targets WHERE id = ?").run(req.params.id);
  res.json({ ok: true });
});

// ─── App Config ──────────────────────────────────────────────────────────────

router.get("/config/:key", (req, res) => {
  const row = db
    .prepare("SELECT value_json FROM app_config WHERE key = ?")
    .get(req.params.key);
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json(JSON.parse(row.value_json));
});

router.put("/config/:key", (req, res) => {
  if (req.params.key === "projects" && req.body && typeof req.body === "object") {
    const bad = Object.keys(req.body).filter((k) => !isValidProjectKey(k));
    if (bad.length) {
      return res.status(400).json({ error: `Invalid project key(s): ${bad.join(", ")}. Use letters, digits, dot, dash or underscore.` });
    }
  }
  db.prepare(
    "INSERT OR REPLACE INTO app_config (key, value_json) VALUES (?, ?)",
  ).run(req.params.key, JSON.stringify(req.body));

  if (req.params.key === "projects" && typeof req.body === "object" && req.body !== null) {
    try {
      const { setRemoteUrl, repoDir } = require("../services/git");
      const fs = require("fs");
      const gitlabRow = db.prepare("SELECT value_json FROM app_config WHERE key = 'gitlab'").get();
      const token = gitlabRow ? JSON.parse(gitlabRow.value_json).token : "";
      for (const [key, proj] of Object.entries(req.body)) {
        if (proj.repo && fs.existsSync(repoDir(key))) {
          try {
            setRemoteUrl(key, proj.repo, token);
          } catch (err) {
            console.error(`Failed to sync git remote for project "${key}":`, err.message);
          }
        }
      }
    } catch (err) {
      console.error("Failed to sync project remotes on config save:", err.message);
    }
  }

  res.json({ ok: true });
});

// ─── Export / Import ─────────────────────────────────────────────────────────

router.get("/export", (req, res) => {
  res.json(exportConfig(db));
});

router.post("/import", (req, res) => {
  try {
    importConfig(db, req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
