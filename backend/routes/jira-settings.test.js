// Run: node backend/routes/jira-settings.test.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dockyard-jira-settings-"));
process.env.DB_PATH = path.join(tmp, "test.db");
process.env.CONFIG_PATH = path.join(tmp, "missing.json");
process.env.ENCRYPTION_KEY = "b".repeat(64);

const express = require("express");
const db = require("../db");

const app = express();
app.use(express.json());
app.use("/api/settings", require("./settings"));
const server = http.createServer(app);

server.listen(0, async () => {
  const { port } = server.address();
  const url = (p) => `http://127.0.0.1:${port}/api/settings${p}`;
  const json = (method, p, body) =>
    fetch(url(p), { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  try {
    // Fresh install: disabled, no secret.
    let r = await json("GET", "/jira");
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await r.json(), {
      enabled: false, site: "", clientId: "", hasSecret: false, dockyardUrl: "", projectKeys: [], envTypes: {}, envUrls: {}, envTypeGuesses: {},
    });

    // Enabling without credentials is refused.
    r = await json("PUT", "/jira", { enabled: true });
    assert.strictEqual(r.status, 400);

    r = await json("PUT", "/jira", {
      enabled: true, site: "smart.atlassian.net", clientId: "cid", clientSecret: "topsecret",
      dockyardUrl: "https://dock.example.com", projectKeys: ["SI"],
    });
    assert.strictEqual(r.status, 200, await r.clone().text());
    const body = await r.json();
    assert.strictEqual(body.hasSecret, true);
    assert.ok(!JSON.stringify(body).includes("topsecret"));

    // GET never returns the secret, encrypted or not.
    r = await json("GET", "/jira");
    const text = await r.text();
    assert.ok(!text.includes("topsecret") && !text.includes("enc:v1:"), text);

    // The generic config routes can't read or overwrite the Jira settings.
    r = await json("GET", "/config/jira");
    assert.strictEqual(r.status, 400);
    r = await json("PUT", "/config/jira", { enabled: false });
    assert.strictEqual(r.status, 400);
    const stored = JSON.parse(db.prepare("SELECT value_json FROM app_config WHERE key = 'jira'").get().value_json);
    assert.strictEqual(stored.enabled, true, "generic PUT must not have changed it");
    assert.ok(stored.clientSecret.startsWith("enc:v1:"));

    // Other config keys still work.
    r = await json("PUT", "/config/gitlab", { token: "t" });
    assert.strictEqual(r.status, 200);

    // Test endpoint reports failures as 422 with a message.
    global.fetch = ((realFetch) => async (u, init) => {
      if (String(u).startsWith("https://api.atlassian.com/oauth/token"))
        return { ok: false, status: 401, text: async () => JSON.stringify({ error: "access_denied" }) };
      return realFetch(u, init);
    })(global.fetch);
    r = await json("POST", "/jira/test", {});
    assert.strictEqual(r.status, 422);
    assert.match((await r.json()).error, /401/);

    // A stack's public URL (linked from Jira deployments) is saved trimmed, and validated.
    const serverBody = (stacks) => ({ env_key: "box", name: "Box", host: "h", ssh_username: "u", ssh_password: "p", stacks });
    r = await json("POST", "/servers", serverBody([{ name: "Beta", path: "/b.yml", publicUrl: "https://beta.example.com/" }, { name: "Main", path: "/m.yml" }]));
    assert.strictEqual(r.status, 200, await r.clone().text());
    const box = (await (await json("GET", "/servers")).json()).find((x) => x.env_key === "box");
    assert.deepStrictEqual(box.stacks.map((x) => [x.name, x.public_url]), [["Beta", "https://beta.example.com"], ["Main", null]]);
    // Saving the stack without a publicUrl (blank in the form) clears it.
    const beta = box.stacks.find((x) => x.name === "Beta");
    r = await json("PUT", `/servers/${box.id}`, { ...serverBody(box.stacks.map((x) => ({ id: x.id, name: x.name, path: x.path }))), knownIds: box.stacks.map((x) => x.id) });
    assert.strictEqual(r.status, 200, await r.clone().text());
    const after = (await (await json("GET", "/servers")).json()).find((x) => x.env_key === "box");
    assert.strictEqual(after.stacks.find((x) => x.id === beta.id).public_url, null);

    r = await json("POST", "/servers", { ...serverBody([{ name: "Bad", path: "/x.yml", publicUrl: "ftp://nope" }]), env_key: "box2" });
    assert.strictEqual(r.status, 400);
    assert.match((await r.json()).error, /Public URL/);

    // Restoring a backup validates stack URLs: a credentialed one is dropped.
    const { exportConfig, importConfig } = require("../services/backup");
    const dump = exportConfig(db);
    const crafted = JSON.parse(JSON.stringify(dump));
    const target = crafted.servers.find((x) => x.env_key === "box").stacks[0];
    target.public_url = "https://user:pass@evil.example.com";
    const good = crafted.servers.find((x) => x.env_key === "box").stacks[1];
    good.public_url = "https://ok.example.com/";
    importConfig(db, crafted);
    const restored = (name) => db.prepare("SELECT s.public_url FROM compose_stacks s JOIN servers v ON v.id = s.server_id WHERE v.env_key = 'box' AND s.name = ?").get(name);
    assert.ok(restored(target.name), "the stack itself was restored");
    assert.strictEqual(restored(target.name).public_url, null, "credentialed URL dropped on restore");
    assert.strictEqual(restored(good.name).public_url, "https://ok.example.com", "a valid URL is kept (normalised)");

    console.log("jira settings routes: all tests passed");
    server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
});
