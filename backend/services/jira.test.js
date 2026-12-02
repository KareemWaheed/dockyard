// Run: node backend/services/jira.test.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dockyard-jira-"));
process.env.DB_PATH = path.join(tmp, "test.db");
process.env.CONFIG_PATH = path.join(tmp, "missing.json");
process.env.ENCRYPTION_KEY = "a".repeat(64);

const db = require("../db");
const jira = require("./jira");
const { repoDir } = require("./git");

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}\n       ${err.stack}`);
  }
}

// ─── Real git repo under repos/ (git.js resolves projects there) ────────────
const PROJECT = `__jiratest_${process.pid}`;
const dir = repoDir(PROJECT);
fs.mkdirSync(dir, { recursive: true });
const git = (...args) =>
  execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
git("init", "-q", "-b", "main");
git("config", "user.email", "t@t");
git("config", "user.name", "t");
const commit = (msg) => {
  git("commit", "-q", "--allow-empty", "-m", msg);
  return git("rev-parse", "HEAD");
};
const c1 = commit("init");
const c2 = commit("SI-1 first change");
const c3 = commit("SI-2 second change");
const c4 = commit("Merge branch 'feature/DNWL-5-thing' into 'dev'");

db.prepare("INSERT INTO app_config (key, value_json) VALUES ('projects', ?)").run(
  JSON.stringify({ [PROJECT]: { name: "Backend", repo: "https://oauth2:secret@gitlab.example.com/g/backend.git" } })
);

let buildNo = 0;
function insertRun({ branch, head, status = "running", keys = null, type = "build" }) {
  buildNo++;
  return db
    .prepare(
      "INSERT INTO build_runs (project, build_number, type, status, branch, commits_json, issue_keys_json, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))"
    )
    .run(
      PROJECT,
      buildNo,
      type,
      status,
      branch,
      head ? JSON.stringify([{ hash: head, subject: "x" }]) : null,
      keys ? JSON.stringify(keys) : null
    ).lastInsertRowid;
}

// ─── Fake Atlassian API ──────────────────────────────────────────────────────
let calls = [];
let fetchMode = "ok"; // ok | down | expired-once
function installFetch() {
  global.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (fetchMode === "down") throw new Error("network down");
    const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    if (url === "https://api.atlassian.com/oauth/token") {
      if (fetchMode === "bad-credentials") return reply(401, { error: "access_denied" });
      return reply(200, { access_token: `tok${calls.length}`, expires_in: 900 });
    }
    if (url.endsWith("/_edge/tenant_info")) return reply(200, { cloudId: "cloud-1" });
    if (url.includes("/builds/0.1/cloud/cloud-1/bulk")) {
      if (fetchMode === "expired-once") {
        fetchMode = "ok";
        return reply(401, { message: "expired" });
      }
      return reply(202, { acceptedBuilds: [{}], rejectedBuilds: [], unknownIssueKeys: [] });
    }
    return reply(404, {});
  };
}

(async () => {
  console.log("jira service");

  await test("extractIssueKeys: dedupes, keeps order, honours the allow-list", () => {
    const texts = ["fix/SI-12-labels", "SI-12 fix", "Merge DNWL-3 into dev", "use UTF-8", "si-9 lower"];
    assert.deepStrictEqual(jira.extractIssueKeys(texts), ["SI-12", "DNWL-3", "UTF-8"]);
    assert.deepStrictEqual(jira.extractIssueKeys(texts, ["SI", "DNWL"]), ["SI-12", "DNWL-3"]);
    assert.deepStrictEqual(jira.extractIssueKeys([null, "", "SI-0 not valid"]), []);
  });

  await test("extractIssueKeys: keys next to underscores still match", () => {
    assert.deepStrictEqual(
      jira.extractIssueKeys(["SI-12_fix", "fix_SI-13", "ABC_SI-14", "SI-15a", "SI-123456789012"]),
      ["SI-12", "SI-13", "SI-14", "SI-15"]
    );
    // Underscore project keys are unsupported consistently: the allow-list rejects them too.
    assert.deepStrictEqual(jira.saveConfig({ projectKeys: "MY_PROJ, SI" }).projectKeys, ["SI"]);
    jira.saveConfig({ projectKeys: [] });
  });

  await test("storeBuildIssueKeys: does no git work while Jira is not configured", () => {
    const id = insertRun({ branch: "fix/SI-1", head: c2 });
    assert.strictEqual(jira.storeBuildIssueKeys(id), null);
    assert.strictEqual(db.prepare("SELECT issue_keys_json FROM build_runs WHERE id = ?").get(id).issue_keys_json, null);
    db.prepare("DELETE FROM build_runs WHERE id = ?").run(id);
  });

  await test("saveConfig: validates, encrypts the secret, never exposes it", () => {
    assert.ok(jira.saveConfig({ site: "evil.com" }).error);
    assert.ok(jira.saveConfig({ dockyardUrl: "https://user:pw@dock.example.com" }).error, "no credentials in the URL");
    assert.ok(jira.saveConfig({ enabled: true, site: "x.atlassian.net" }).error);
    const saved = jira.saveConfig({
      enabled: true, site: "Smart.Atlassian.net", clientId: "cid", clientSecret: "s3cret",
      dockyardUrl: "https://dock.example.com/", projectKeys: "si, dnwl bad-key",
    });
    assert.strictEqual(saved.error, undefined);
    assert.deepStrictEqual(saved, {
      enabled: true, site: "smart.atlassian.net", clientId: "cid", hasSecret: true,
      dockyardUrl: "https://dock.example.com", projectKeys: ["SI", "DNWL"], envTypes: {}, envUrls: {},
    });
    const raw = JSON.parse(db.prepare("SELECT value_json FROM app_config WHERE key = 'jira'").get().value_json);
    assert.ok(raw.clientSecret.startsWith("enc:v1:"), "secret stored encrypted");
    // A blank secret on a later save keeps the stored one.
    jira.saveConfig({ clientSecret: "", clientId: "cid2" });
    const raw2 = JSON.parse(db.prepare("SELECT value_json FROM app_config WHERE key = 'jira'").get().value_json);
    assert.strictEqual(raw2.clientSecret, raw.clientSecret);
    assert.strictEqual(jira.getPublicConfig().clientId, "cid2");
    // A whitespace-only secret is "blank" too, and a non-boolean `enabled` is ignored.
    jira.saveConfig({ clientSecret: "   ", enabled: "false" });
    const raw3 = JSON.parse(db.prepare("SELECT value_json FROM app_config WHERE key = 'jira'").get().value_json);
    assert.strictEqual(raw3.clientSecret, raw.clientSecret);
    assert.strictEqual(raw3.enabled, true);
  });

  // Inserts a running build, computes its keys, then sets its final status.
  const build = (branch, head, subjects, status = "success") => {
    const id = insertRun({ branch, head });
    db.prepare("UPDATE build_runs SET commits_json = ? WHERE id = ?").run(
      JSON.stringify(subjects.map((s, i) => ({ hash: i === 0 ? head : "0".repeat(40), subject: s }))), id
    );
    const keys = jira.storeBuildIssueKeys(id);
    db.prepare("UPDATE build_runs SET status = ? WHERE id = ?").run(status, id);
    return keys;
  };

  await test("computeBuildIssueKeys: first build falls back to its recent commits", () => {
    assert.deepStrictEqual(build("dev", c2, ["SI-1 first change", "init"]), ["SI-1"]);
  });

  await test("computeBuildIssueKeys: a failed build is never the baseline", () => {
    // Fails at c3 (covers SI-2), so the next success must still cover SI-2.
    assert.deepStrictEqual(build("dev", c3, ["SI-2 second change"], "failed"), ["SI-2"]);
  });

  await test("computeBuildIssueKeys: covers every commit since the last successfully built ancestor", () => {
    assert.deepStrictEqual(build("rc/SI-77-release", c4, ["x"]), ["SI-77", "DNWL-5", "SI-2"]);
  });

  await test("computeBuildIssueKeys: a rebuild of the same commit keeps that build's keys", () => {
    assert.deepStrictEqual(build("dev", c4, ["x"]), ["SI-77", "DNWL-5", "SI-2"]);
  });

  await test("computeBuildIssueKeys: picks the closest built ancestor, not the newest build", () => {
    build("hotfix", c2, ["x"]); // newest build, but of an older commit
    const c5 = commit("SI-5 next change");
    assert.deepStrictEqual(build("dev", c5, ["x"]), ["SI-5"]);
  });

  await test("computeBuildIssueKeys: same-commit rebuild of a pre-feature build falls back to commits", () => {
    const c6 = commit("SI-6 more");
    const old = insertRun({ branch: "dev", head: c6, status: "success" }); // issue_keys_json NULL
    assert.ok(old);
    assert.deepStrictEqual(build("dev", c6, ["SI-6 more"]), ["SI-6"]);
  });

  await test("computeBuildIssueKeys: a successful build on a diverged commit is not a baseline", () => {
    // `side` forks at c1 (never built); the only built commits are on main.
    git("checkout", "-q", "-b", "side", c1);
    const side1 = commit("DNWL-9 side work");
    assert.deepStrictEqual(build("side", side1, ["DNWL-9 side work"]), ["DNWL-9"]);
    // A newer build on main must not use the side build: main's own builds bound it.
    git("checkout", "-q", "main");
    const c7 = commit("SI-7 main work");
    assert.deepStrictEqual(build("dev", c7, ["x"]), ["SI-7"]);
  });

  await test("computeBuildIssueKeys: a merge build doesn't re-claim commits built on either side", () => {
    // main has been built at c7; build a feature branch, then the merge into main.
    git("checkout", "-q", "-b", "feature"); // from main at c7
    const f1 = commit("DNWL-20 feature work");
    assert.deepStrictEqual(build("feature/DNWL-20", f1, ["x"]), ["DNWL-20"]);
    git("checkout", "-q", "main");
    const d1 = commit("SI-21 main work");
    assert.deepStrictEqual(build("dev", d1, ["x"]), ["SI-21"]);
    // A merge message with no key: if either side's commits were re-claimed,
    // DNWL-20 or SI-21 would show up.
    git("merge", "-q", "--no-ff", "-m", "Merge feature into main", "feature");
    const m = git("rev-parse", "HEAD");
    assert.deepStrictEqual(build("dev", m, ["x"]), []);
  });

  await test("computeBuildIssueKeys: with no successful ancestor, failed ancestors' keys carry over", () => {
    git("checkout", "-q", "--orphan", "fresh");
    const o1 = commit("SI-30 start");
    assert.deepStrictEqual(build("fresh", o1, ["SI-30 start"], "failed"), ["SI-30"]);
    for (let i = 0; i < 4; i++) commit(`chore ${i}`); // pushes SI-30 out of the 3 recent commits
    const o2 = commit("SI-31 more");
    assert.deepStrictEqual(build("fresh", o2, ["SI-31 more", "chore 3", "chore 2"]).sort(), ["SI-30", "SI-31"]);
    git("checkout", "-q", "main");
  });

  await test("computeBuildIssueKeys: a build with no commits (checkout failed) uses the branch name", () => {
    const id = insertRun({ branch: "fix/SI-40_checkout", head: null });
    assert.deepStrictEqual(jira.storeBuildIssueKeys(id), ["SI-40"]);
  });

  installFetch();

  await test("reportBuildRun: sends a well-formed build with no credentials in URLs", async () => {
    calls = [];
    jira.resetCaches();
    const id = insertRun({ branch: "dev", head: c4, status: "success", keys: ["SI-2", "DNWL-5"] });
    const result = await jira.reportBuildRun(id);
    assert.ok(result, "API result returned");
    assert.deepStrictEqual(calls.map((c) => c.url.replace(/cloud-1/, "{cloud}")), [
      "https://smart.atlassian.net/_edge/tenant_info",
      "https://api.atlassian.com/oauth/token",
      "https://api.atlassian.com/jira/builds/0.1/cloud/{cloud}/bulk",
    ]);
    const tokenBody = JSON.parse(calls[1].init.body);
    assert.strictEqual(tokenBody.client_secret, "s3cret");
    assert.strictEqual(tokenBody.grant_type, "client_credentials");
    const sent = calls[2];
    assert.strictEqual(sent.init.headers.Authorization, "Bearer tok2");
    const [b] = JSON.parse(sent.init.body).builds;
    assert.strictEqual(b.pipelineId, `dockyard-${PROJECT}`);
    assert.strictEqual(b.state, "successful");
    assert.deepStrictEqual(b.issueKeys, ["SI-2", "DNWL-5"]);
    assert.strictEqual(b.displayName, `Backend #${buildNo}`);
    assert.strictEqual(b.url, `https://dock.example.com/builds/${PROJECT}/${buildNo}`);
    assert.strictEqual(b.references[0].commit.id, c4);
    assert.strictEqual(b.references[0].commit.repositoryUri, "https://gitlab.example.com/g/backend");
    assert.ok(!JSON.stringify(b).includes("secret"), "repo credentials stripped");
    assert.ok(!Number.isNaN(Date.parse(b.lastUpdated)));
  });

  await test("reportBuildRun: sequence numbers strictly increase; token is reused", async () => {
    calls = [];
    const id = insertRun({ branch: "dev", head: c4, status: "running", keys: ["SI-2"] });
    await Promise.all([jira.reportBuildRun(id), jira.reportBuildRun(id)]);
    const seqs = calls.filter((c) => c.url.includes("/bulk")).map((c) => JSON.parse(c.init.body).builds[0].updateSequenceNumber);
    assert.strictEqual(seqs.length, 2);
    assert.ok(seqs[1] > seqs[0], `expected increasing, got ${seqs}`);
    assert.strictEqual(calls.filter((c) => c.url.includes("oauth/token")).length, 0, "cached token reused");
    assert.strictEqual(JSON.parse(calls[0].init.body).builds[0].state, "in_progress");
  });

  await test("reportBuildRun: refreshes the token once on 401", async () => {
    calls = [];
    fetchMode = "expired-once";
    const id = insertRun({ branch: "dev", head: c4, status: "failed", keys: ["SI-2"] });
    assert.ok(await jira.reportBuildRun(id));
    assert.deepStrictEqual(calls.map((c) => c.url.includes("/bulk") ? "bulk" : "token"), ["bulk", "token", "bulk"]);
  });

  await test("reportBuildRun: bad credentials (401 from the token endpoint) are not retried", async () => {
    calls = [];
    jira.resetCaches();
    fetchMode = "bad-credentials";
    const id = insertRun({ branch: "dev", head: c4, status: "success", keys: ["SI-2"] });
    const origErr = console.error;
    console.error = () => {};
    try {
      assert.strictEqual(await jira.reportBuildRun(id), null);
    } finally {
      console.error = origErr;
      fetchMode = "ok";
    }
    assert.strictEqual(calls.filter((c) => c.url.includes("oauth/token")).length, 1);
  });

  await test("backup: the Jira secret is exported decrypted and re-encrypted on import", () => {
    const { exportConfig, importConfig } = require("./backup");
    const dump = exportConfig(db);
    assert.strictEqual(dump.app_config.jira.clientSecret, "s3cret");
    importConfig(db, dump);
    const raw = JSON.parse(db.prepare("SELECT value_json FROM app_config WHERE key = 'jira'").get().value_json);
    assert.ok(raw.clientSecret.startsWith("enc:v1:"));
    assert.strictEqual(require("../encryption").decryptField(raw.clientSecret), "s3cret");
    // A secret that merely looks like ciphertext is still encrypted on import.
    importConfig(db, { ...dump, app_config: { ...dump.app_config, jira: { ...dump.app_config.jira, clientSecret: "enc:v1:abc" } } });
    const raw2 = JSON.parse(db.prepare("SELECT value_json FROM app_config WHERE key = 'jira'").get().value_json);
    assert.strictEqual(require("../encryption").decryptField(raw2.clientSecret), "enc:v1:abc");
    importConfig(db, dump);
  });

  await test("reportBuildRun: network failure resolves to null, never throws", async () => {
    fetchMode = "down";
    jira.resetCaches();
    const id = insertRun({ branch: "dev", head: c4, status: "success", keys: ["SI-2"] });
    const origErr = console.error;
    console.error = () => {};
    try {
      assert.strictEqual(await jira.reportBuildRun(id), null);
    } finally {
      console.error = origErr;
      fetchMode = "ok";
    }
  });

  await test("reportBuildRun: skips runs without keys, non-build runs and disabled config", async () => {
    calls = [];
    const noKeys = insertRun({ branch: "dev", head: c4, status: "success", keys: [] });
    const deploy = insertRun({ branch: "dev", head: c4, status: "success", keys: ["SI-2"], type: "deploy" });
    assert.strictEqual(await jira.reportBuildRun(noKeys), null);
    assert.strictEqual(await jira.reportBuildRun(deploy), null);
    jira.saveConfig({ enabled: false });
    const keyed = insertRun({ branch: "dev", head: c4, status: "success", keys: ["SI-2"] });
    assert.strictEqual(await jira.reportBuildRun(keyed), null);
    assert.strictEqual(calls.length, 0);
    jira.saveConfig({ enabled: true });
  });

  await test("reportBuildRun: unknown run id resolves to null", async () => {
    assert.strictEqual(await jira.reportBuildRun(999999), null);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  db.close(); // Windows can't delete an open database file
  fs.rmSync(tmp, { recursive: true, force: true });
  if (failed) {
    console.error(`\n${failed} test(s) failed`);
    process.exit(1);
  }
  console.log("\nall jira tests passed");
  process.exit(0);
})();
