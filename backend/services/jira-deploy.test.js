// Run: node backend/services/jira-deploy.test.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dockyard-jira-deploy-"));
process.env.DB_PATH = path.join(tmp, "test.db");
process.env.CONFIG_PATH = path.join(tmp, "missing.json");
process.env.ENCRYPTION_KEY = "c".repeat(64);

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

const PROJECT = `__jiradeploy_${process.pid}`;
const dir = repoDir(PROJECT);
fs.mkdirSync(dir, { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
git("init", "-q", "-b", "main");
git("config", "user.email", "t@t");
git("config", "user.name", "t");
const commit = (msg) => {
  git("commit", "-q", "--allow-empty", "-m", msg);
  return git("rev-parse", "HEAD");
};

db.prepare("INSERT INTO app_config (key, value_json) VALUES ('projects', ?)").run(
  JSON.stringify({ [PROJECT]: { name: "Backend", repo: "https://gitlab.example.com/g/backend.git" } })
);

let buildNo = 0;
function insertBuild({ head, keys, images, status = "success", branch = "dev" }) {
  buildNo++;
  db.prepare(
    "INSERT INTO build_runs (project, build_number, type, status, branch, commits_json, issue_keys_json, pushed_images_json, started_at) VALUES (?, ?, 'build', ?, ?, ?, ?, ?, datetime('now'))"
  ).run(PROJECT, buildNo, status, branch, JSON.stringify([{ hash: head, subject: "x" }]), JSON.stringify(keys), JSON.stringify(images));
  return buildNo;
}
const REG = "123.dkr.ecr.eu-west-1.amazonaws.com/namaa-backend";
const lastState = (env, container) =>
  db.prepare("SELECT commit_hash FROM jira_deploy_state WHERE env = ? AND container = ?").get(env, container)?.commit_hash;

let calls = [];
let jiraDown = false;
let jiraRejects = false;
let tokenStatus = 0; // non-zero: the token endpoint answers with this status
const delays = []; // per bulk call, ms to wait before answering (consumed in order)
global.fetch = async (url, init = {}) => {
  calls.push({ url, init });
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  if (url.endsWith("/oauth/token")) return tokenStatus ? reply(tokenStatus, { error: "invalid_grant" }) : reply(200, { access_token: "tok", expires_in: 900 });
  if (url.endsWith("/_edge/tenant_info")) return reply(200, { cloudId: "cloud-1" });
  if (url.includes("/deployments/0.1/cloud/cloud-1/bulk")) {
    if (jiraDown) return reply(jiraDown === true ? 503 : jiraDown, { message: "maintenance" });
    const wait = delays.shift();
    if (wait) await new Promise((r) => setTimeout(r, wait));
    if (jiraRejects) return reply(202, { acceptedDeployments: [], rejectedDeployments: [{ key: {}, errors: [{ message: "bad env" }] }], unknownIssueKeys: [] });
    return reply(202, { acceptedDeployments: [{}], rejectedDeployments: [], unknownIssueKeys: [] });
  }
  return reply(404, {});
};
const sent = () =>
  calls.filter((c) => c.url.includes("/deployments/")).map((c) => JSON.parse(c.init.body).deployments[0]);

(async () => {
  console.log("jira deployments");

  await test("environmentType: guesses from the env key, overrides win", () => {
    const t = (k, o) => jira.environmentType(k, o);
    assert.strictEqual(t("prod"), "production");
    assert.strictEqual(t("dal-prod"), "production");
    assert.strictEqual(t("stage"), "staging");
    assert.strictEqual(t("dal-stg"), "staging");
    assert.strictEqual(t("preprod"), "staging");
    assert.strictEqual(t("test"), "testing");
    assert.strictEqual(t("qa"), "testing");
    assert.strictEqual(t("dev"), "development");
    assert.strictEqual(t("sso"), "unmapped");
    assert.strictEqual(t("productivity"), "unmapped");
    assert.strictEqual(t("non-prod"), "staging");
    assert.strictEqual(t("nonprod"), "staging");
    assert.strictEqual(t("pre-production"), "staging");
    assert.strictEqual(t("stage", { stage: "production" }), "production");
    assert.strictEqual(t("constructor"), "unmapped");
    assert.strictEqual(t("toString", {}), "unmapped");
  });

  await test("envTypeGuesses: one guess per server and CapRover env", () => {
    db.prepare("INSERT INTO servers (env_key, name, host, ssh_username) VALUES ('prod','p','h','u'), ('non-prod','n','h','u')").run();
    db.prepare("INSERT INTO caprover_targets (project, env_key, name, caprover_url, app_name, app_token) VALUES ('x','dal-stg','n','u','a','t')").run();
    assert.deepStrictEqual(jira.envTypeGuesses(), { "dal-stg": "staging", "non-prod": "staging", prod: "production" });
  });

  await test("saveConfig: keeps valid env-type overrides only", () => {
    const r = jira.saveConfig({ envTypes: { stage: "staging", prod: "bogus", "dal stage": "testing", ["bad" + String.fromCharCode(1) + "key"]: "testing" } });
    assert.deepStrictEqual(r.envTypes, { "dal stage": "testing", stage: "staging" });
    jira.saveConfig({ envTypes: {} });
  });

  const c1 = commit("SI-1 first");
  const c2 = commit("SI-2 second");
  const c3 = commit("SI-3 third");
  const b1 = insertBuild({ head: c1, keys: ["SI-1"], images: [`${REG}:1.0`] });
  insertBuild({ head: c2, keys: ["SI-2"], images: [`${REG}:1.1`] });
  insertBuild({ head: c3, keys: ["SI-3"], images: [`${REG}:1.2`, `${REG}:latest`] });
  insertBuild({ head: c3, keys: ["SI-3"], images: [`${REG}:1.3`], status: "failed" });

  await test("findBuildForImage: exact ref, Docker Hub prefixes, latest wins, failures ignored", () => {
    assert.strictEqual(jira.findBuildForImage(`${REG}:1.0`).build_number, b1);
    assert.strictEqual(jira.findBuildForImage(`${REG}:1.3`), null, "failed build ignored");
    assert.strictEqual(jira.findBuildForImage(`${REG}:9.9`), null);
    assert.strictEqual(jira.findBuildForImage(""), null);
    insertBuild({ head: c2, keys: ["SI-2"], images: ["docker.io/library/nginx:mutable"] });
    const newer = insertBuild({ head: c3, keys: ["SI-3"], images: ["nginx:mutable"] });
    assert.strictEqual(jira.findBuildForImage("nginx:mutable").build_number, newer);
    assert.strictEqual(jira.findBuildForImage("index.docker.io/library/nginx:mutable").build_number, newer);
    // Tags with LIKE wildcards match only themselves.
    const odd = insertBuild({ head: c1, keys: ["SI-1"], images: ["reg/odd:1_0%rc"] });
    assert.strictEqual(jira.findBuildForImage("reg/odd:1_0%rc").build_number, odd);
    assert.strictEqual(jira.findBuildForImage("reg/odd:1x0yrc"), null);
  });

  await test("findBuildForImage: no recency window (an old build is still found)", () => {
    for (let i = 0; i < 320; i++) insertBuild({ head: c2, keys: [], images: [`other/x:${i}`] });
    assert.strictEqual(jira.findBuildForImage(`${REG}:1.0`).build_number, b1);
  });

  await test("disabled: no API call, but the deployed commit is still recorded", async () => {
    calls = [];
    assert.strictEqual(await jira.reportComposeDeploy({ env: "prod", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true }), null);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(lastState("prod", "api"), c1);
  });

  jira.saveConfig({ enabled: true, site: "smart.atlassian.net", clientId: "cid", clientSecret: "sec", dockyardUrl: "https://dock.example.com" });

  await test("first deploy to an env covers the build's own keys", async () => {
    calls = [];
    await jira.reportComposeDeploy({ env: "stage", container: "api", imageRef: `${REG}:1.1`, oldTag: "1.0", success: true });
    const [d] = sent();
    assert.deepStrictEqual(d.issueKeys, ["SI-2"]);
    assert.strictEqual(d.state, "successful");
    assert.strictEqual(d.environment.id, "stage");
    assert.strictEqual(d.environment.type, "staging");
    assert.strictEqual(d.pipeline.id, `dockyard-${PROJECT}`);
    assert.strictEqual(d.pipeline.displayName, "Backend");
    assert.strictEqual(d.url, "https://dock.example.com/env/stage/api");
    assert.strictEqual(d.description, "api: 1.0 → 1.1");
    assert.strictEqual(d.label, "1.1");
    assert.strictEqual(d.deploymentSequenceNumber, d.updateSequenceNumber);
    assert.strictEqual(lastState("stage", "api"), c2);
  });

  await test("a later deploy covers every commit since the last deployed one", async () => {
    calls = [];
    // prod last got c1; deploying c3 must also cover SI-2 (built, never deployed there).
    await jira.reportComposeDeploy({ env: "prod", container: "api", imageRef: `${REG}:1.2`, oldTag: "1.0", success: true });
    const [d] = sent();
    assert.deepStrictEqual(d.issueKeys.slice().sort(), ["SI-2", "SI-3"]);
    assert.strictEqual(d.environment.type, "production");
    assert.strictEqual(lastState("prod", "api"), c3);
  });

  await test("a failed deploy is reported as failed and doesn't move the recorded commit", async () => {
    calls = [];
    await jira.reportComposeDeploy({ env: "stage", container: "api", imageRef: `${REG}:1.2`, oldTag: "1.1", success: false });
    const [d] = sent();
    assert.strictEqual(d.state, "failed");
    assert.strictEqual(lastState("stage", "api"), c2);
  });

  await test("an unknown outcome (timeout) is reported as unknown and doesn't move the recorded commit", async () => {
    calls = [];
    await jira.reportComposeDeploy({ env: "stage", container: "api", imageRef: `${REG}:1.2`, oldTag: "1.1", success: false, unknown: true });
    assert.strictEqual(sent()[0].state, "unknown");
    assert.strictEqual(lastState("stage", "api"), c2);
  });

  await test("commitExistsAsync: present, gone, malformed, and can't-tell", async () => {
    const { commitExistsAsync } = require("./git");
    assert.strictEqual(await commitExistsAsync(PROJECT, c1), true);
    assert.strictEqual(await commitExistsAsync(PROJECT, "f".repeat(40)), false);
    assert.strictEqual(await commitExistsAsync(PROJECT, "not-a-hash"), false);
    assert.strictEqual(await commitExistsAsync(`${PROJECT}_noclone`, c1), null);
  });

  await test("a recorded commit that no longer exists (force-push) doesn't block recording", async () => {
    db.prepare("INSERT INTO jira_deploy_state (env, container, project, commit_hash, updated_at) VALUES ('gone', 'api', ?, ?, datetime('now'))").run(PROJECT, "f".repeat(40));
    calls = [];
    await jira.reportComposeDeploy({ env: "gone", container: "api", imageRef: `${REG}:1.2`, oldTag: null, success: true });
    assert.deepStrictEqual(sent()[0].issueKeys, ["SI-3"]);
    assert.strictEqual(lastState("gone", "api"), c3, "the lost range can't be recovered, so recording moves on");
  });

  await test("a temporarily unreadable range (no clone) reports the build's keys but keeps the range", async () => {
    db.prepare("INSERT INTO jira_deploy_state (env, container, project, commit_hash, updated_at) VALUES ('noclone', 'api', ?, ?, datetime('now'))").run(PROJECT, c1);
    const moved = `${dir}.away`;
    fs.renameSync(dir, moved);
    calls = [];
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      await jira.reportComposeDeploy({ env: "noclone", container: "api", imageRef: `${REG}:1.2`, oldTag: null, success: true });
    } finally {
      console.warn = origWarn;
      fs.renameSync(moved, dir);
    }
    assert.deepStrictEqual(sent()[0].issueKeys, ["SI-3"]);
    assert.strictEqual(lastState("noclone", "api"), c1, "not moved past an unread range");
  });

  await test("a Jira outage doesn't lose the range: the next deploy covers it again", async () => {
    await jira.reportComposeDeploy({ env: "uat", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true });
    assert.strictEqual(lastState("uat", "api"), c1);
    jiraDown = true;
    const origErr = console.error;
    console.error = () => {};
    try {
      assert.strictEqual(await jira.reportComposeDeploy({ env: "uat", container: "api", imageRef: `${REG}:1.1`, oldTag: "1.0", success: true }), null);
    } finally {
      console.error = origErr;
      jiraDown = false;
    }
    assert.strictEqual(lastState("uat", "api"), c1, "not moved while the report failed");
    calls = [];
    await jira.reportComposeDeploy({ env: "uat", container: "api", imageRef: `${REG}:1.2`, oldTag: "1.1", success: true });
    assert.deepStrictEqual(sent()[0].issueKeys.slice().sort(), ["SI-2", "SI-3"]);
    assert.strictEqual(lastState("uat", "api"), c3);
  });

  await test("a rejected report still moves the recorded commit (a rejection won't change on retry)", async () => {
    jiraRejects = true;
    const origErr = console.error;
    console.error = () => {};
    try {
      await jira.reportComposeDeploy({ env: "rej", container: "api", imageRef: `${REG}:1.1`, oldTag: null, success: true });
    } finally {
      console.error = origErr;
      jiraRejects = false;
    }
    assert.strictEqual(lastState("rej", "api"), c2);
  });

  await test("a refused payload (400) moves the recorded commit; 429 and 403 keep the range", async () => {
    const origErr = console.error;
    console.error = () => {};
    try {
      jiraDown = 429;
      await jira.reportComposeDeploy({ env: "fourxx", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true });
      assert.strictEqual(lastState("fourxx", "api"), undefined);
      jiraDown = 403; // missing permission: fixable, so the range is kept
      await jira.reportComposeDeploy({ env: "fourxx", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true });
      assert.strictEqual(lastState("fourxx", "api"), undefined);
      tokenStatus = 400; // bad credentials, not a refused payload: range kept
      jira.resetCaches();
      await jira.reportComposeDeploy({ env: "fourxx", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true });
      assert.strictEqual(lastState("fourxx", "api"), undefined);
      tokenStatus = 0;
      jiraDown = 400;
      await jira.reportComposeDeploy({ env: "fourxx", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true });
      assert.strictEqual(lastState("fourxx", "api"), c1);
    } finally {
      console.error = origErr;
      jiraDown = false;
    }
  });

  await test("quick successive deploys to one container record in deploy order", async () => {
    calls = [];
    delays.push(150, 0); // the first report is the slow one
    const a = jira.reportComposeDeploy({ env: "race", container: "api", imageRef: `${REG}:1.1`, oldTag: null, success: true });
    const b = jira.reportComposeDeploy({ env: "race", container: "api", imageRef: `${REG}:1.2`, oldTag: "1.1", success: true });
    await Promise.all([a, b]);
    assert.strictEqual(lastState("race", "api"), c3, "the later deploy's commit wins");
    const [first, second] = sent();
    assert.deepStrictEqual(second.issueKeys, ["SI-3"], "the second range starts at the first deploy's commit");
    assert.ok(second.deploymentSequenceNumber > first.deploymentSequenceNumber);
  });

  await test("a Jira-off record waits for a report still in flight on the same container", async () => {
    delays.push(150);
    const slow = jira.reportComposeDeploy({ env: "wait", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true });
    jira.saveConfig({ enabled: false });
    const off = jira.reportComposeDeploy({ env: "wait", container: "api", imageRef: `${REG}:1.2`, oldTag: "1.0", success: true });
    await Promise.all([slow, off]);
    jira.saveConfig({ enabled: true });
    assert.strictEqual(lastState("wait", "api"), c3, "the later (Jira-off) deploy is not overwritten");
  });

  await test("an image no Dockyard build pushed is skipped", async () => {
    calls = [];
    assert.strictEqual(await jira.reportComposeDeploy({ env: "stage", container: "engine", imageRef: "other/engine:idx44", oldTag: null, success: true }), null);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(lastState("stage", "engine"), undefined);
  });

  await test("sequence numbers strictly increase across deploys", async () => {
    calls = [];
    await jira.reportComposeDeploy({ env: "test", container: "api", imageRef: `${REG}:1.0`, oldTag: null, success: true });
    await jira.reportComposeDeploy({ env: "test", container: "api", imageRef: `${REG}:1.1`, oldTag: "1.0", success: true });
    const [a, b] = sent();
    assert.ok(b.deploymentSequenceNumber > a.deploymentSequenceNumber);
  });

  await test("CapRover deploy runs: success, failure, and cancel (unknown, not recorded)", async () => {
    const insertDeployRun = (status, app) => {
      buildNo++;
      return db.prepare(
        "INSERT INTO build_runs (project, build_number, type, status, args_json, started_at) VALUES (?, ?, 'deploy', ?, ?, datetime('now'))"
      ).run(PROJECT, buildNo, status, JSON.stringify({ sourceBuildNumber: b1, env: "dev", app, image: `${REG}:1.0` })).lastInsertRowid;
    };
    calls = [];
    await jira.reportCapRoverDeployRun(insertDeployRun("success", "web"));
    await jira.reportCapRoverDeployRun(insertDeployRun("failed", "web"));
    await jira.reportCapRoverDeployRun(insertDeployRun("cancelled", "web2"));
    const ds = sent();
    assert.deepStrictEqual(ds.map((d) => d.state), ["successful", "failed", "unknown"]);
    assert.deepStrictEqual(ds[0].issueKeys, ["SI-1"]);
    assert.strictEqual(ds[0].environment.type, "development");
    assert.ok(ds[0].url.startsWith(`https://dock.example.com/builds/${PROJECT}/`));
    assert.strictEqual(lastState("dev", "caprover/web"), c1);
    assert.strictEqual(lastState("dev", "caprover/web2"), undefined);
  });

  await test("a non-Main stack is its own Jira environment; Main is the env itself (stable)", () => {
    const env = (e, stack) => jira.deploymentEnvironment(e, stack, {});
    assert.deepStrictEqual(env("box2", { id: 7, name: "Beta" }), { id: "box2/stack-7", displayName: "box2 · Beta", type: "unmapped" });
    assert.strictEqual(env("box2", { id: 7, name: "Beta (renamed)" }).id, "box2/stack-7", "rename keeps the id");
    assert.strictEqual(env("stage", { id: 7, name: "Beta" }).type, "staging", "type from the env key");
    assert.deepStrictEqual(env("dev", { id: 1, name: "Main" }), { id: "dev", displayName: "dev", type: "development" });
    assert.strictEqual(env("dev", { id: 1, name: " main " }).id, "dev");
    assert.deepStrictEqual(env("dev", null), { id: "dev", displayName: "dev", type: "development" });
    assert.strictEqual(env("dev", { id: 2, name: "" }).id, "dev", "an unnamed stack stays the env");
  });

  await test("deployment link: stack URL, else env URL, else the Dockyard page", async () => {
    assert.ok(jira.saveConfig({ envUrls: { stage: "javascript:alert(1)" } }).error, "bad env URL refused");
    assert.deepStrictEqual(jira.saveConfig({ envUrls: { stage: "https://stage.example.com/", dev: "" } }).envUrls, { stage: "https://stage.example.com" });
    const deployUrl = async (stack) => {
      calls = [];
      await jira.reportComposeDeploy({ env: "stage", stack, container: `api-${Math.random()}`, imageRef: `${REG}:1.1`, oldTag: null, success: true });
      return sent()[0].url;
    };
    assert.strictEqual(await deployUrl({ id: 9999, serverId: 9999, name: "Beta", publicUrl: "https://beta.example.com" }), "https://beta.example.com");
    assert.strictEqual(await deployUrl({ id: 9999, serverId: 9999, name: "Beta", publicUrl: null }), "https://stage.example.com");
    assert.strictEqual(await deployUrl({ id: 9999, serverId: 9999, name: "Beta", publicUrl: "https://u:p@bad.example.com" }), "https://stage.example.com", "a URL with credentials is ignored");
    // CapRover deploys use the env URL too.
    jira.saveConfig({ envUrls: { stage: "https://stage.example.com", dev: "https://dev.example.com" } });
    buildNo++;
    const capId = db.prepare(
      "INSERT INTO build_runs (project, build_number, type, status, args_json, started_at) VALUES (?, ?, 'deploy', 'success', ?, datetime('now'))"
    ).run(PROJECT, buildNo, JSON.stringify({ sourceBuildNumber: b1, env: "dev", app: "urlapp", image: `${REG}:1.0` })).lastInsertRowid;
    calls = [];
    await jira.reportCapRoverDeployRun(capId);
    assert.strictEqual(sent()[0].url, "https://dev.example.com");
    jira.saveConfig({ envUrls: {} });
    assert.ok((await deployUrl(null)).startsWith("https://dock.example.com/env/stage/api-"));
    // An env key that is also an Object.prototype name has no URL unless set.
    calls = [];
    await jira.reportComposeDeploy({ env: "constructor", stack: null, container: "c1", imageRef: `${REG}:1.1`, oldTag: null, success: true });
    assert.ok(sent()[0].url.startsWith("https://dock.example.com/env/constructor/"));
  });

  await test("never throws: a broken run id or missing args resolves to null", async () => {
    assert.strictEqual(await jira.reportCapRoverDeployRun(999999), null);
    assert.strictEqual(await jira.reportComposeDeploy({}), null);
  });

})()
  // Cleanup runs even if something outside a test() throws.
  .catch((err) => {
    failed++;
    console.error(err);
  })
  .finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (failed) {
      console.error(`\n${failed} test(s) failed`);
      process.exit(1);
    }
    console.log("\nall jira deployment tests passed");
    process.exit(0);
  });
