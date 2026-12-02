// backend/db.js
const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");
const { encrypt } = require("./encryption");

const DB_PATH =
  process.env.DB_PATH || path.join(__dirname, "..", "data", "dashboard.db");
const DATA_DIR = path.dirname(DB_PATH);
const CONFIG_PATH =
  process.env.CONFIG_PATH || path.join(__dirname, "..", "config.json");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS servers (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    env_key            TEXT NOT NULL UNIQUE,
    name               TEXT NOT NULL,
    host               TEXT NOT NULL,
    ssh_username       TEXT NOT NULL,
    ssh_password       TEXT,
    ssh_key_path       TEXT,
    ssh_key_content    TEXT,
    ssh_passphrase     TEXT,
    docker_compose_cmd TEXT DEFAULT 'docker compose'
  );

  CREATE TABLE IF NOT EXISTS compose_stacks (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    name      TEXT NOT NULL,
    path      TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deploy_history (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp      TEXT NOT NULL,
    env            TEXT NOT NULL,
    container_name TEXT NOT NULL,
    service_name   TEXT NOT NULL,
    stack_path     TEXT NOT NULL,
    stack_name     TEXT NOT NULL,
    action         TEXT NOT NULL,
    old_tag        TEXT,
    new_tag        TEXT,
    triggered_by   TEXT DEFAULT 'manual',
    success        INTEGER NOT NULL,
    error_message  TEXT,
    duration_ms    INTEGER,
    note_snapshot  TEXT
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    type        TEXT NOT NULL,
    label       TEXT NOT NULL,
    config_json TEXT NOT NULL,
    enabled     INTEGER DEFAULT 1,
    envs_json   TEXT
  );

  CREATE TABLE IF NOT EXISTS app_config (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS build_runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    project      TEXT NOT NULL,
    build_number INTEGER NOT NULL,
    type         TEXT NOT NULL DEFAULT 'build',
    status       TEXT NOT NULL DEFAULT 'running',
    exit_code    INTEGER,
    log          TEXT NOT NULL DEFAULT '',
    branch       TEXT,
    args_json    TEXT,
    started_at   TEXT NOT NULL,
    finished_at  TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_build_runs_project_num ON build_runs(project, build_number);
  CREATE INDEX IF NOT EXISTS idx_build_runs_project ON build_runs(project, id DESC);

  CREATE INDEX IF NOT EXISTS idx_deploy_history_env ON deploy_history(env);
  CREATE INDEX IF NOT EXISTS idx_deploy_history_timestamp ON deploy_history(timestamp);
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS flyway_envs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT
  );

  CREATE TABLE IF NOT EXISTS flyway_databases (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    env_id              INTEGER NOT NULL REFERENCES flyway_envs(id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    url                 TEXT NOT NULL,
    db_user             TEXT NOT NULL,
    db_password         TEXT NOT NULL,
    schemas             TEXT NOT NULL,
    locations           TEXT NOT NULL DEFAULT 'filesystem:src/main/resources/db/migration/',
    baseline_on_migrate INTEGER NOT NULL DEFAULT 1,
    baseline_version    TEXT NOT NULL DEFAULT '2'
  );

  CREATE TABLE IF NOT EXISTS flyway_runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    run_number   INTEGER NOT NULL,
    env_id       INTEGER NOT NULL,
    db_id        INTEGER NOT NULL,
    project      TEXT NOT NULL,
    branch       TEXT NOT NULL,
    command      TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'running',
    exit_code    INTEGER,
    log          TEXT NOT NULL DEFAULT '',
    started_at   TEXT NOT NULL,
    finished_at  TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_flyway_runs_recent ON flyway_runs(id DESC);
`);

// Column migrations — tolerate "duplicate column" errors for idempotency
try {
  db.exec("ALTER TABLE build_runs ADD COLUMN commits_json TEXT");
} catch {}
// JSON array of image refs the run pushed (BE builds push several per run)
try {
  db.exec("ALTER TABLE build_runs ADD COLUMN pushed_images_json TEXT");
} catch {}
// JSON array of Jira issue keys the run covers (branch + commits since the last built ancestor)
try {
  db.exec("ALTER TABLE build_runs ADD COLUMN issue_keys_json TEXT");
} catch {}
// Last commit successfully deployed per env/container, so a Jira deployment can
// cover every commit since the previous deploy (not just the deployed build's).
db.exec(`
  CREATE TABLE IF NOT EXISTS jira_deploy_state (
    env         TEXT NOT NULL,
    container   TEXT NOT NULL,
    project     TEXT NOT NULL,
    commit_hash TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (env, container)
  );
`);

// CapRover deploy targets — one row per (project, env). app_token is encrypted.
db.exec(`
  CREATE TABLE IF NOT EXISTS caprover_targets (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    project      TEXT NOT NULL,
    env_key      TEXT NOT NULL,
    name         TEXT NOT NULL,
    caprover_url TEXT NOT NULL,
    app_name     TEXT NOT NULL,
    app_token    TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(project, env_key)
  );
`);

// Migrate config.json on first run if servers table is empty
const serverCount = db.prepare("SELECT COUNT(*) as n FROM servers").get().n;
if (serverCount === 0 && fs.existsSync(CONFIG_PATH)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    migrateConfig(cfg);
    try {
      fs.renameSync(CONFIG_PATH, CONFIG_PATH + ".bak");
    } catch (renameErr) {
      console.error(
        "Migration succeeded but could not rename config.json:",
        renameErr.message
      );
    }
    console.log("Migrated config.json to SQLite. Renamed to config.json.bak");
  } catch (err) {
    console.error("Failed to migrate config.json:", err.message);
    console.error(
      "Fix config.json and restart, or add servers via the Settings UI."
    );
  }
} else {
  console.log(`DB ready. Servers: ${serverCount}, migration skipped.`);
}

function migrateConfig(cfg) {
  // ssh_key_content is intentionally omitted — it's populated later via the Settings UI,
  // not sourced from config.json (which only stores key file paths, not inline key content).
  const insertServer = db.prepare(`
    INSERT INTO servers (env_key, name, host, ssh_username, ssh_password, ssh_key_path, ssh_passphrase, docker_compose_cmd)
    VALUES (@env_key, @name, @host, @ssh_username, @ssh_password, @ssh_key_path, @ssh_passphrase, @docker_compose_cmd)
  `);
  const insertStack = db.prepare(`
    INSERT INTO compose_stacks (server_id, name, path) VALUES (@server_id, @name, @path)
  `);

  const migrate = db.transaction(() => {
    for (const [envKey, server] of Object.entries(cfg.servers || {})) {
      const info = insertServer.run({
        env_key: envKey,
        name: server.name || envKey,
        host: server.host || "",
        ssh_username: server.ssh?.username || "",
        ssh_password: encrypt(server.ssh?.password || null),
        ssh_key_path: server.ssh?.privateKeyPath || null,
        ssh_passphrase: encrypt(server.ssh?.passphrase || null),
        docker_compose_cmd: server.dockerCompose || "docker compose",
      });
      for (const stack of server.composeStacks || []) {
        insertStack.run({
          server_id: info.lastInsertRowid,
          name: stack.name,
          path: stack.path,
        });
      }
    }

    if (cfg.awsSg) {
      db.prepare(
        "INSERT OR REPLACE INTO app_config (key, value_json) VALUES ('awsSg', ?)"
      ).run(JSON.stringify(cfg.awsSg));
    }
    if (cfg.gitlab) {
      db.prepare(
        "INSERT OR REPLACE INTO app_config (key, value_json) VALUES ('gitlab', ?)"
      ).run(JSON.stringify(cfg.gitlab));
    }
    if (cfg.projects) {
      db.prepare(
        "INSERT OR REPLACE INTO app_config (key, value_json) VALUES ('projects', ?)"
      ).run(JSON.stringify(cfg.projects));
    }
  });

  migrate();
}

// Add aws_sg_id column if not present (migration)
try {
  db.exec("ALTER TABLE servers ADD COLUMN aws_sg_id TEXT");
} catch {}
try {
  db.exec("ALTER TABLE servers ADD COLUMN maintenance_flag_path TEXT");
} catch {}
// Disabled servers stay configured but are hidden from the UI and never contacted.
try {
  db.exec("ALTER TABLE servers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1");
} catch {}

// Per-stack build/version metadata sources — JSON map of
// { [serviceName]: { path, format: 'properties'|'json' } }
try {
  db.exec("ALTER TABLE compose_stacks ADD COLUMN version_info_json TEXT DEFAULT '{}'");
} catch {}
// Stacks are detected from container labels (services/stacks.js). `auto` marks a row the
// containers poll inserted for a detected compose file; `hidden` keeps a stack (and its
// containers) off the dashboard; `position` is the display order saved from Settings.
try {
  db.exec("ALTER TABLE compose_stacks ADD COLUMN auto INTEGER NOT NULL DEFAULT 0");
} catch {}
try {
  db.exec("ALTER TABLE compose_stacks ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0");
} catch {}
try {
  db.exec("ALTER TABLE compose_stacks ADD COLUMN position INTEGER");
} catch {}
// Compose project of a detected (auto) stack, from its containers' label; its compose commands
// pass it as `-p` so a stack started with `-p` is addressed correctly. Unused for manual rows.
try {
  db.exec("ALTER TABLE compose_stacks ADD COLUMN project TEXT");
} catch {}
// First line of the last poll's `compose ps` error for a manual stack (null when it worked),
// so Settings can show it even for a hidden stack.
try {
  db.exec("ALTER TABLE compose_stacks ADD COLUMN last_error TEXT");
} catch {}
// Public address of what the stack serves (e.g. the beta web app), linked from Jira deployments.
try {
  db.exec("ALTER TABLE compose_stacks ADD COLUMN public_url TEXT");
} catch {}

// Ensure projects have params arrays (migration for pre-params configs)
try {
  const row = db
    .prepare("SELECT value_json FROM app_config WHERE key = 'projects'")
    .get();
  if (row) {
    const projects = JSON.parse(row.value_json);
    let changed = false;
    for (const [key, proj] of Object.entries(projects)) {
      if (!proj.params) {
        proj.params = [
          {
            name: "env",
            label: "Environment",
            type: "select",
            options: ["dev", "staging", "prod"],
            default: "dev",
            flag: "-e",
            required: true,
          },
          {
            name: "tag",
            label: "Tag",
            type: "string",
            flag: "-t",
            required: true,
            placeholder: "e.g. 1.4.2",
          },
        ];
        changed = true;
      }
    }
    if (changed) {
      db.prepare(
        "UPDATE app_config SET value_json = ? WHERE key = 'projects'"
      ).run(JSON.stringify(projects));
      console.log("Migrated projects config: added default params.");
    }
  }
} catch (err) {
  console.error("Projects params migration failed:", err.message);
}

module.exports = db;
