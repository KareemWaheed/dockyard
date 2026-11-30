const { WebSocketServer } = require("ws");
const db = require("../db");
const { connect, acquireChannel, releaseChannel } = require("../services/ssh");
const { subscribeRun } = require("../services/build-manager");
const {
  subscribeRun: subscribeFlywayRun,
} = require("../services/flyway-manager");
const { decryptField } = require("../encryption");
const { shellQuote, isValidName } = require("../services/shell");
const { isAllowedOrigin } = require("../services/origin");

module.exports = function attachLogs(httpServer) {
  // Single WSS instance — ws@8.x aborts the socket if a path-filtered WSS
  // doesn't match, preventing a second WSS from ever receiving the upgrade.
  // Route manually instead.
  const wss = new WebSocketServer({
    server: httpServer,
    verifyClient: ({ req }) => isAllowedOrigin(req),
  });

  wss.on("connection", async (ws, req) => {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;

    if (pathname === "/ws/builds") {
      handleBuildWs(ws, url);
      return;
    }

    if (pathname === "/ws/flyway") {
      handleFlywayWs(ws, url);
      return;
    }

    if (pathname !== "/ws/logs") {
      ws.close();
      return;
    }

    // ── Container log streaming (/ws/logs) ──────────────────────────────
    // Parse query params: ?env=prod&container=frontend
    const env = url.searchParams.get("env");
    const container = url.searchParams.get("container");

    if (!env || !container) {
      ws.send(
        JSON.stringify({ type: "error", message: "env and container required" })
      );
      return ws.close();
    }
    if (!isValidName(container)) {
      ws.send(JSON.stringify({ type: "error", message: "Invalid container name" }));
      return ws.close();
    }

    const server = db
      .prepare("SELECT * FROM servers WHERE env_key = ?")
      .get(env);
    if (!server) {
      ws.send(
        JSON.stringify({ type: "error", message: `Unknown env: ${env}` })
      );
      return ws.close();
    }
    if (!server.enabled) {
      ws.send(JSON.stringify({ type: "error", message: "Server is disabled" }));
      return ws.close();
    }
    const serverCfg = {
      host: server.host,
      ssh: {
        username: server.ssh_username,
        password: decryptField(server.ssh_password) || undefined,
        privateKeyPath: server.ssh_key_path || undefined,
        privateKey: server.ssh_key_content
          ? Buffer.from(decryptField(server.ssh_key_content), "base64")
          : undefined,
        passphrase: decryptField(server.ssh_passphrase) || undefined,
      },
    };

    let stream;
    let wsClosed = false;
    // The stream holds one of the connection's channel slots (see ssh.js) until it ends, fails or
    // the socket closes, whichever comes first.
    let release = () => {};
    ws.on("close", () => {
      wsClosed = true;
      try {
        stream?.destroy?.();
      } catch {}
      release();
    });
    try {
      const conn = await connect(env, serverCfg);
      await acquireChannel(conn);
      let released = false;
      release = () => {
        if (released) return;
        released = true;
        releaseChannel(conn);
      };
      if (wsClosed) return release();
      conn.exec(`docker logs --tail=200 -f ${shellQuote(container)}`, (err, s) => {
        if (err) {
          release();
          ws.send(JSON.stringify({ type: "error", message: err.message }));
          return ws.close();
        }
        stream = s;
        if (wsClosed) {
          try { s.destroy?.(); } catch {}
          return release();
        }
        s.on("error", release);
        s.on("data", (d) => {
          if (ws.readyState === 1)
            ws.send(JSON.stringify({ type: "line", text: d.toString() }));
        });
        s.stderr.on("data", (d) => {
          if (ws.readyState === 1)
            ws.send(JSON.stringify({ type: "line", text: d.toString() }));
        });
        s.on("close", () => {
          release();
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: "closed" }));
        });
      });
    } catch (err) {
      release();
      ws.send(JSON.stringify({ type: "error", message: err.message }));
      return ws.close();
    }
  });

  // ── Build run log streaming (/ws/builds) ────────────────────────────────
  function handleBuildWs(ws, url) {
    const runId = parseInt(url.searchParams.get("runId"), 10);

    if (!runId) {
      ws.send(JSON.stringify({ type: "error", message: "runId required" }));
      return ws.close();
    }

    const run = db.prepare("SELECT * FROM build_runs WHERE id = ?").get(runId);
    if (!run) {
      ws.send(JSON.stringify({ type: "error", message: "Run not found" }));
      return ws.close();
    }

    const send = (msg) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(msg));
    };

    // Replay existing log
    if (run.log) send({ type: "chunk", text: run.log });

    // Send existing metadata if available
    if (run.commits_json) {
      send({
        type: "meta",
        commits_json: run.commits_json,
        branch: run.branch,
      });
    }

    // If already finished (not running and not queued), send done immediately.
    if (run.status !== "running" && run.status !== "queued") {
      send({
        type: "done",
        status: run.status,
        exitCode: run.exit_code,
        commits_json: run.commits_json || null,
        pushed_images_json: run.pushed_images_json || null,
      });
      return ws.close();
    }

    // Subscribe to live stream
    const unsub = subscribeRun(
      runId,
      (chunk) => send({ type: "chunk", text: chunk }),
      ({ status, exitCode }) => {
        const freshRun = db
          .prepare(
            "SELECT commits_json, pushed_images_json FROM build_runs WHERE id = ?"
          )
          .get(runId);
        send({
          type: "done",
          status,
          exitCode,
          commits_json: freshRun?.commits_json || null,
          pushed_images_json: freshRun?.pushed_images_json || null,
        });
        ws.close();
      },
      () => send({ type: "stuck_alert" }),
      (meta) => send({ type: "meta", ...meta })
    );

    ws.on("close", unsub);
  }

  function handleFlywayWs(ws, url) {
    const runId = parseInt(url.searchParams.get("runId"), 10);
    if (!runId) {
      ws.send(JSON.stringify({ type: "error", message: "runId required" }));
      return ws.close();
    }

    const run = db.prepare("SELECT * FROM flyway_runs WHERE id = ?").get(runId);
    if (!run) {
      ws.send(JSON.stringify({ type: "error", message: "Run not found" }));
      return ws.close();
    }

    const send = (msg) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(msg));
    };

    if (run.log) send({ type: "chunk", text: run.log });

    if (run.status !== "running") {
      send({ type: "done", status: run.status, exitCode: run.exit_code });
      return ws.close();
    }

    const unsub = subscribeFlywayRun(
      runId,
      (chunk) => send({ type: "chunk", text: chunk }),
      ({ status, exitCode }) => {
        send({ type: "done", status, exitCode });
        ws.close();
      }
    );

    ws.on("close", unsub);
  }
};
