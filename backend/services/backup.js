// backend/services/backup.js
const { encrypt, decryptField } = require("../encryption");

function exportConfig(db) {
  const servers = db.prepare("SELECT * FROM servers").all();
  const stacks = db.prepare("SELECT * FROM compose_stacks").all();
  const notifications = db.prepare("SELECT * FROM notifications").all();
  const appConfigRows = db
    .prepare("SELECT key, value_json FROM app_config")
    .all();
  const flywayEnvs = db.prepare("SELECT * FROM flyway_envs").all();
  const flywayDbs = db.prepare("SELECT * FROM flyway_databases").all();
  const caproverTargets = db.prepare("SELECT * FROM caprover_targets").all();

  const app_config = {};
  for (const row of appConfigRows) {
    app_config[row.key] = JSON.parse(row.value_json);
  }
  // Like every other secret, the Jira client secret leaves decrypted so the
  // backup restores on an instance with a different ENCRYPTION_KEY.
  if (app_config.jira?.clientSecret) {
    app_config.jira = {
      ...app_config.jira,
      clientSecret: decryptField(app_config.jira.clientSecret),
    };
  }

  return {
    version: 1,
    exported_at: new Date().toISOString(),
    servers: servers.map(({ id, ...s }) => ({
      ...s,
      ssh_password: decryptField(s.ssh_password),
      ssh_key_content: decryptField(s.ssh_key_content),
      ssh_passphrase: decryptField(s.ssh_passphrase),
      stacks: stacks
        .filter((st) => st.server_id === id)
        .map(({ id: _id, server_id: _sid, ...st }) => st),
    })),
    notifications: notifications.map(({ id, ...n }) => n),
    app_config,
    flyway_envs: flywayEnvs.map(({ id, ...e }) => ({
      ...e,
      databases: flywayDbs
        .filter((d) => d.env_id === id)
        .map(({ id: _id, env_id: _eid, ...d }) => ({
          ...d,
          db_password: decryptField(d.db_password),
        })),
    })),
    caprover_targets: caproverTargets.map(({ id, ...t }) => ({
      ...t,
      app_token: decryptField(t.app_token),
    })),
  };
}

function importConfig(db, payload) {
  if (!payload || !payload.version)
    throw new Error("Invalid payload: missing version");
  const { servers, notifications, app_config, flyway_envs, caprover_targets } =
    payload;
  if (!servers && !notifications && !app_config && !flyway_envs) {
    throw new Error("Invalid payload: no data");
  }

  db.transaction(() => {
    db.prepare("DELETE FROM compose_stacks").run();
    db.prepare("DELETE FROM servers").run();
    db.prepare("DELETE FROM notifications").run();
    db.prepare("DELETE FROM app_config").run();
    db.prepare("DELETE FROM flyway_databases").run();
    db.prepare("DELETE FROM flyway_envs").run();
    db.prepare("DELETE FROM caprover_targets").run();

    for (const s of servers || []) {
      const { stacks, ...row } = s;
      const { lastInsertRowid: sid } = db
        .prepare(
          `
        INSERT INTO servers (env_key, name, host, ssh_username, ssh_password, ssh_key_path,
                             ssh_key_content, ssh_passphrase, docker_compose_cmd, aws_sg_id,
                             maintenance_flag_path, enabled)
        VALUES (@env_key, @name, @host, @ssh_username, @ssh_password, @ssh_key_path,
                @ssh_key_content, @ssh_passphrase, @docker_compose_cmd, @aws_sg_id,
                @maintenance_flag_path, @enabled)
      `
        )
        .run({
          ssh_password: null,
          ssh_key_path: null,
          ssh_key_content: null,
          ssh_passphrase: null,
          docker_compose_cmd: "docker compose",
          aws_sg_id: null,
          maintenance_flag_path: null,
          enabled: 1,
          ...row,
          ssh_password: encrypt(row.ssh_password || null),
          ssh_key_content: encrypt(row.ssh_key_content || null),
          ssh_passphrase: encrypt(row.ssh_passphrase || null),
        });
      for (const st of stacks || []) {
        // Older backups have only name and path.
        db.prepare(
          "INSERT INTO compose_stacks (server_id, name, path, version_info_json, auto, hidden, position, project, last_error, public_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(sid, st.name, st.path, st.version_info_json || "{}", st.auto ? 1 : 0, st.hidden ? 1 : 0, st.position ?? null, st.project ?? null, st.last_error ?? null, require("./jira").cleanPublicUrl(st.public_url));
      }
    }

    for (const n of notifications || []) {
      db.prepare(
        "INSERT INTO notifications (type, label, config_json, enabled, envs_json) VALUES (?, ?, ?, ?, ?)"
      ).run(
        n.type,
        n.label,
        n.config_json,
        n.enabled ?? 1,
        n.envs_json ?? null
      );
    }

    for (const [key, value] of Object.entries(app_config || {})) {
      // Export always writes the Jira secret decrypted, so always encrypt it here.
      const stored =
        key === "jira" && value?.clientSecret
          ? { ...value, clientSecret: encrypt(String(value.clientSecret)) }
          : value;
      db.prepare("INSERT INTO app_config (key, value_json) VALUES (?, ?)").run(
        key,
        JSON.stringify(stored)
      );
    }

    for (const env of flyway_envs || []) {
      const { databases, name, description } = env;
      const { lastInsertRowid: eid } = db
        .prepare("INSERT INTO flyway_envs (name, description) VALUES (?, ?)")
        .run(name, description ?? null);
      for (const d of databases || []) {
        db.prepare(
          `
          INSERT INTO flyway_databases
            (env_id, name, url, db_user, db_password, schemas, locations, baseline_on_migrate, baseline_version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        ).run(
          eid,
          d.name,
          d.url,
          d.db_user,
          encrypt(d.db_password),
          d.schemas,
          d.locations,
          d.baseline_on_migrate,
          d.baseline_version
        );
      }
    }

    for (const t of caprover_targets || []) {
      db.prepare(
        `
        INSERT INTO caprover_targets (project, env_key, name, caprover_url, app_name, app_token)
        VALUES (?, ?, ?, ?, ?, ?)
      `
      ).run(
        t.project,
        t.env_key,
        t.name,
        t.caprover_url,
        t.app_name,
        encrypt(t.app_token)
      );
    }
  })();
}

module.exports = { exportConfig, importConfig };
