const router = require("express").Router();
const db = require("../db");
const { disconnect } = require("../services/ssh");
const { exportConfig, importConfig } = require("../services/backup");
const { encrypt, decryptField } = require("../encryption");
const { isValidComposeCmd, isValidProjectKey, isValidEnvKey, INVALID_COMPOSE_CMD } = require('../services/validate');

const path = require("path").posix;
const { rowKey, filesKey } = require("../services/stacks");
const { rowHasContainers } = require("../services/stack-presence");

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
  const create = db.transaction(() => db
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
    ));
  let serverId;
  try {
    db.transaction(() => {
      serverId = create().lastInsertRowid;
      upsertStacks(Number(serverId), stacks || []);
    })();
  } catch (err) {
    if (err instanceof StackConflict) return res.status(400).json({ error: err.message });
    if (err instanceof StaleStack) return res.status(409).json({ error: err.message });
    throw err;
  }
  res.json({ id: serverId });
});

// Saves a server's stack rows from Settings.
//   - Entries with an id update that row; then entries without one update the manual row with
//     the same (normalised) path, else insert a manual row. Ids stay stable; the payload order becomes
//     `position`. A detected (auto) row keeps its path: it is the file list its containers carry.
//   - Only rows the client knew about are deleted: a manual row listed in `knownIds` (the ids the
//     form loaded) and missing from the payload, or any row in `deletedIds`. A row the poll
//     detected after the form was opened is never deleted by a stale save. A detected row in
//     `deletedIds` that the latest containers poll (services/stack-presence.js) saw with
//     containers, or with no poll in the last two minutes, is hidden instead, unless a manual
//     entry of this save takes its compose file (detected -> manual in one save): then it is
//     deleted, since the manual stack now owns those containers.
//   - Refused (StackConflict, 400): two manual entries for one file, two detected rows for one
//     (file list, project), and a manual entry (new, or a changed path) for the file of a detected
//     stack, unless that detected stack is removed in the same save (deletedIds) to take it over.
//   - Refused (StaleStack, 409): an entry whose id no longer exists (the form is stale; inserting it
//     as a new manual row could bring back a removed detected stack as a manual one).
class StackConflict extends Error {}
class StaleStack extends Error {}
function upsertStacks(serverId, stacks, { knownIds = [], deletedIds = [] } = {}) {
  const existing = db.prepare("SELECT * FROM compose_stacks WHERE server_id = ? ORDER BY id").all(serverId);
  const byId = new Map(existing.map((r) => [r.id, r]));
  const known = new Set(knownIds.map(Number));
  const deleted = new Set(deletedIds.map(Number));
  const update = db.prepare(
    "UPDATE compose_stacks SET name = ?, path = ?, version_info_json = ?, hidden = ?, position = ?, public_url = ? WHERE id = ?",
  );
  const insert = db.prepare(
    "INSERT INTO compose_stacks (server_id, name, path, version_info_json, hidden, position, public_url, auto) VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
  );
  // Optional public address (linked from Jira deployments): http(s), no credentials.
  const { cleanPublicUrl } = require("../services/jira");
  const publicUrlOf = (stack) => {
    const raw = String(stack.publicUrl ?? "").trim();
    if (!raw) return null;
    const url = cleanPublicUrl(raw);
    if (!url) throw new StackConflict(`Public URL of stack ${stack.name || stack.path} must be an http(s) URL without a username or password`);
    return url;
  };
  const remove = db.prepare("DELETE FROM compose_stacks WHERE id = ?");
  const hide = db.prepare("UPDATE compose_stacks SET hidden = 1 WHERE id = ?");
  const manualKey = (p) => path.normalize(String(p || "").trim());

  db.transaction(() => {
    const target = new Array(stacks.length); // payload index -> existing row
    const kept = new Set();
    stacks.forEach((stack, i) => {
      if (stack.id == null) return;
      const row = byId.get(Number(stack.id));
      if (!row) throw new StaleStack(`Stack ${stack.name || stack.path} no longer exists; reload the settings and try again`);
      if (!kept.has(row.id)) { target[i] = row; kept.add(row.id); }
    });
    stacks.forEach((stack, i) => {
      if (target[i] || stack.id != null || !stack.path) return;
      const key = manualKey(stack.path);
      const row = existing.find((r) => !r.auto && !kept.has(r.id) && !deleted.has(r.id) && rowKey(r) === key);
      if (row) { target[i] = row; kept.add(row.id); }
    });

    const keys = new Map(); // rowKey -> stack name, to refuse duplicates (a manual file, a detected files+project)
    const claim = (key, name) => {
      if (keys.has(key)) throw new StackConflict(`Two stacks use the same compose file: ${key}`);
      keys.set(key, name);
    };
    // A manual entry for a detected stack's file takes that stack over only when the same save
    // removes it; otherwise both would claim the file.
    const takesDetected = (stack, row) => {
      const key = manualKey(stack.path);
      if (row && (row.auto || manualKey(row.path) === key)) return;
      const auto = existing.find((r) => r.auto && !deleted.has(r.id) && filesKey(r) === key);
      if (auto) throw new StackConflict(`${key} is the detected stack "${auto.name}"; remove it in the same save to register its file by hand`);
    };
    stacks.forEach((stack, i) => {
      const row = target[i];
      takesDetected(stack, row);
      const viJson = JSON.stringify(stack.versionInfo || {});
      const hidden = stack.hidden ? 1 : 0;
      if (row) {
        const rowPath = row.auto ? row.path : stack.path;
        claim(row.auto ? rowKey(row) : manualKey(rowPath), stack.name);
        update.run(stack.name || row.name, rowPath, viJson, hidden, i, publicUrlOf(stack), row.id);
      } else {
        claim(manualKey(stack.path), stack.name);
        insert.run(serverId, stack.name, stack.path, viJson, hidden, i, publicUrlOf(stack));
      }
    });
    for (const r of existing) {
      if (kept.has(r.id)) continue;
      if (deleted.has(r.id) && r.auto && !keys.has(filesKey(r)) && rowHasContainers(serverId, r.id) !== false) {
        // Still has containers (or no recent poll says otherwise): it would be detected again.
        hide.run(r.id);
      } else if (deleted.has(r.id) || (known.has(r.id) && !r.auto)) remove.run(r.id);
      else if (keys.has(rowKey(r))) throw new StackConflict(`Two stacks use the same compose file: ${rowKey(r)}`);
    }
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
    knownIds,
    deletedIds,
  } = req.body;
  if (docker_compose_cmd != null && docker_compose_cmd !== '' && !isValidComposeCmd(docker_compose_cmd)) {
    return res.status(400).json({ error: INVALID_COMPOSE_CMD });
  }
  // One transaction: a refused stack list leaves the server unchanged too.
  const save = db.transaction(() => {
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
    if (stacks !== undefined) upsertStacks(Number(id), stacks, { knownIds, deletedIds });
  });
  try {
    save();
  } catch (err) {
    if (err instanceof StackConflict) return res.status(400).json({ error: err.message });
    if (err instanceof StaleStack) return res.status(409).json({ error: err.message });
    throw err;
  }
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

// ─── Jira ────────────────────────────────────────────────────────────────────
// Stored in app_config under 'jira' with the client secret encrypted; these
// routes never return the secret, and the generic /config routes refuse 'jira'.

router.get("/jira", (req, res) => {
  const jira = require("../services/jira");
  res.json({ ...jira.getPublicConfig(), envTypeGuesses: jira.envTypeGuesses() });
});

router.put("/jira", (req, res) => {
  const result = require("../services/jira").saveConfig(req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});

router.post("/jira/test", async (req, res) => {
  try {
    res.json(await require("../services/jira").testConnection(req.body || {}));
  } catch (err) {
    // 422, not 5xx: proxies like Cloudflare replace 5xx bodies with their own page.
    res.status(422).json({ ok: false, error: err.message });
  }
});

// ─── App Config ──────────────────────────────────────────────────────────────

// Keys with secrets have dedicated routes that encrypt and mask them.
router.use("/config/:key", (req, res, next) => {
  if (req.params.key === "jira")
    return res.status(400).json({ error: "Use /api/settings/jira for Jira settings" });
  next();
});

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
    require("../services/jira").resetCaches(); // credentials may have changed
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
