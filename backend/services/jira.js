// backend/services/jira.js
// Reports Dockyard builds to Jira Cloud's Builds API so they show in each
// ticket's Development panel. Auth is a Jira "OAuth credential" (client
// credentials grant). Reporting is best-effort: it never throws into the build
// pipeline and failures are only logged.
const db = require("../db");
const { encrypt, decryptField } = require("../encryption");
const {
  getAncestorHashes,
  getCommitSubjectsExcluding,
  getCommitSubjectsExcludingAsync,
  commitExistsAsync,
} = require("./git");

const CONFIG_KEY = "jira";
const TOKEN_URL = "https://api.atlassian.com/oauth/token";
const API_BASE = "https://api.atlassian.com/jira";
const MAX_KEYS = 100; // Jira's limit per build/deployment
const BASELINE_LOOKBACK = 30; // previous builds checked for a built ancestor
const MAX_RANGE_COMMITS = 2000; // commits read per range (keys are capped at 100 anyway)
const HTTP_TIMEOUT_MS = 15_000;

// A Jira key: project key (2–10 chars, starts with a letter) + number. Bounded
// by anything but a letter/digit, so `SI-12_fix` and `fix_SI-12` still match.
// Project keys with underscores (a non-default Jira key format) aren't
// supported: `_` separates words in branch names far more often.
const KEY_RE = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]{1,9})-([1-9]\d{0,8})(?![0-9])/g;

const STATE_BY_STATUS = {
  queued: "pending",
  running: "in_progress",
  success: "successful",
  failed: "failed",
  cancelled: "cancelled",
  unverified: "unknown",
};

// ─── Config ──────────────────────────────────────────────────────────────────

function readRawConfig() {
  const row = db
    .prepare("SELECT value_json FROM app_config WHERE key = ?")
    .get(CONFIG_KEY);
  if (!row) return {};
  try {
    return JSON.parse(row.value_json) || {};
  } catch {
    return {};
  }
}

function normalizeProjectKeys(keys) {
  const list = Array.isArray(keys) ? keys : String(keys || "").split(/[\s,]+/);
  return [
    ...new Set(
      list
        .map((k) => String(k).trim().toUpperCase())
        .filter((k) => /^[A-Z][A-Z0-9]{1,9}$/.test(k))
    ),
  ];
}

const ENV_TYPES = ["unmapped", "development", "testing", "staging", "production"];

// { envKey: jiraEnvironmentType } overrides; invalid entries are dropped.
function normalizeEnvTypes(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  // Sorted, so the stored config (and the UI's dirty check) doesn't depend on edit order.
  return Object.fromEntries(
    Object.entries(map)
      // Any env key Dockyard can have (they aren't charset-restricted), so every
      // env the UI offers a selector for keeps its override.
      .filter(([env, type]) => env.length <= 200 && !/[\x00-\x1f]/.test(env) && ENV_TYPES.includes(type))
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

// Jira environment type for a Dockyard env key: an explicit override, else a
// guess from the name (checked in this order, so "preprod" is staging).
function environmentType(envKey, overrides = {}) {
  if (Object.hasOwn(overrides, envKey)) return overrides[envKey];
  const k = String(envKey).toLowerCase();
  // "non-prod" and "pre-production" are checked here, before "prod" can match them.
  if (/(^|[^a-z])(stg|stage|staging|uat|(pre|non)-?prod(uction)?)([^a-z]|$)/.test(k)) return "staging";
  if (/(^|[^a-z])(prod|production|live)([^a-z]|$)/.test(k)) return "production";
  if (/(^|[^a-z])(test|testing|qa)([^a-z]|$)/.test(k)) return "testing";
  if (/(^|[^a-z])(dev|develop|development)([^a-z]|$)/.test(k)) return "development";
  return "unmapped";
}

// The guessed Jira type of every env Dockyard deploys to (servers and CapRover
// targets), so the settings UI shows the server's guess instead of copying it.
function envTypeGuesses() {
  const keys = db
    .prepare("SELECT env_key FROM servers UNION SELECT env_key FROM caprover_targets")
    .all()
    .map((r) => r.env_key)
    .filter(Boolean);
  return Object.fromEntries(keys.map((k) => [k, environmentType(k)]));
}

// Public view: never includes the secret.
function getPublicConfig() {
  const c = readRawConfig();
  return {
    enabled: !!c.enabled,
    site: c.site || "",
    clientId: c.clientId || "",
    hasSecret: !!c.clientSecret,
    dockyardUrl: c.dockyardUrl || "",
    projectKeys: normalizeProjectKeys(c.projectKeys),
    envTypes: normalizeEnvTypes(c.envTypes),
    envUrls: normalizeEnvUrls(c.envUrls),
  };
}

// An http(s) URL without credentials (it's sent to Jira), trailing slash dropped;
// null when empty or invalid.
function cleanPublicUrl(url) {
  const s = String(url ?? "").trim().replace(/\/+$/, "");
  if (!s || s.length > 2000) return null;
  try {
    const u = new URL(s);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
    return u.href.replace(/\/+$/, ""); // normalised: the parser drops tabs/newlines
  } catch {
    return null;
  }
}

// { envKey: url } — the link for deployments to that env (when the stack has none).
function normalizeEnvUrls(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  return Object.fromEntries(
    Object.entries(map)
      .filter(([env]) => env.length <= 200 && !/[\x00-\x1f]/.test(env))
      .map(([env, url]) => [env, cleanPublicUrl(url)])
      .filter(([, url]) => url)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

function validateSite(site) {
  return /^[a-z0-9][a-z0-9-]*\.atlassian\.net$/.test(site);
}

function validateDockyardUrl(url) {
  if (!url) return true;
  try {
    const u = new URL(url);
    // No credentials: the URL is sent to Jira in every build link.
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
  } catch {
    return false;
  }
}

// Validates and stores settings. clientSecret: a new value replaces the stored
// one; empty/undefined keeps it. Returns { error } or the public config.
function saveConfig(body = {}) {
  const current = readRawConfig();
  const site = String(body.site ?? current.site ?? "").trim().toLowerCase();
  const clientId = String(body.clientId ?? current.clientId ?? "").trim();
  const dockyardUrl = String(body.dockyardUrl ?? current.dockyardUrl ?? "")
    .trim()
    .replace(/\/+$/, "");
  const enabled =
    typeof body.enabled === "boolean" ? body.enabled : !!current.enabled;
  const projectKeys = normalizeProjectKeys(
    body.projectKeys ?? current.projectKeys
  );
  const envTypes = normalizeEnvTypes(body.envTypes ?? current.envTypes);
  const rawEnvUrls = body.envUrls ?? current.envUrls ?? {};
  const envUrls = normalizeEnvUrls(rawEnvUrls);
  const badUrl = Object.entries(rawEnvUrls && typeof rawEnvUrls === "object" ? rawEnvUrls : {})
    .find(([, url]) => String(url ?? "").trim() && !cleanPublicUrl(url));
  if (badUrl)
    return { error: `URL for ${badUrl[0]} must be an http(s) URL without a username or password` };
  const newSecret = String(body.clientSecret ?? "").trim();
  const clientSecret = newSecret
    ? encrypt(newSecret)
    : current.clientSecret || null;

  if (site && !validateSite(site))
    return { error: "Site must look like your-site.atlassian.net" };
  if (!validateDockyardUrl(dockyardUrl))
    return { error: "Dockyard URL must be an http(s) URL without a username or password" };
  if (enabled && (!site || !clientId || !clientSecret || !dockyardUrl))
    return {
      error:
        "Site, client ID, secret and Dockyard URL are required to enable Jira reporting",
    };

  db.prepare(
    "INSERT OR REPLACE INTO app_config (key, value_json) VALUES (?, ?)"
  ).run(
    CONFIG_KEY,
    JSON.stringify({
      enabled,
      site,
      clientId,
      clientSecret,
      dockyardUrl,
      projectKeys,
      envTypes,
      envUrls,
    })
  );
  resetCaches();
  return getPublicConfig();
}

// ─── Issue keys ──────────────────────────────────────────────────────────────

// Unique keys in first-seen order, optionally limited to known project keys.
function extractIssueKeys(texts, allowedProjects = []) {
  const allow = allowedProjects.length ? new Set(allowedProjects) : null;
  const seen = new Set();
  for (const text of texts) {
    if (!text) continue;
    for (const m of String(text).matchAll(KEY_RE)) {
      if (allow && !allow.has(m[1])) continue;
      seen.add(`${m[1]}-${m[2]}`);
    }
  }
  return [...seen];
}

function parseJson(text, fallback) {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
}

// Keys a build covers: the branch name plus every commit reachable from this one
// but from no ancestor commit an earlier *successful* build of this project
// built. So a fresh release branch picks up everything since the builds it
// descends from, a merge doesn't re-claim commits already built on either side,
// and a failed build's tickets carry over to the next success. Falls back to the
// run's recent commits when no built ancestor is known.
function computeBuildIssueKeys(runId) {
  const run = db
    .prepare(
      "SELECT id, project, branch, commits_json FROM build_runs WHERE id = ?"
    )
    .get(runId);
  if (!run) return [];
  const commits = parseJson(run.commits_json, []);
  const head = commits[0]?.hash;
  const texts = [run.branch];
  let subjects = null;

  if (head) {
    // Successfully built head commit → that build's stored keys (null for
    // pre-feature builds); unsuccessful builds' keys, to carry over when there's
    // no successful ancestor to bound the range.
    const builtAt = new Map();
    const unsuccessful = [];
    for (const prev of db
      .prepare(
        "SELECT status, commits_json, issue_keys_json FROM build_runs WHERE project = ? AND type = 'build' AND id < ? AND commits_json IS NOT NULL ORDER BY id DESC LIMIT ?"
      )
      .all(run.project, run.id, BASELINE_LOOKBACK)) {
      const hash = parseJson(prev.commits_json, [])[0]?.hash;
      const keys = parseJson(prev.issue_keys_json, null);
      if (!hash) continue;
      if (prev.status === "success") {
        if (!builtAt.has(hash)) builtAt.set(hash, keys);
      } else if (Array.isArray(keys)) {
        unsuccessful.push({ hash, keys });
      }
    }
    if (Array.isArray(builtAt.get(head))) {
      // Rebuild of a successfully built commit: it covers what that build covered.
      subjects = [];
      texts.push(...builtAt.get(head));
    } else if (builtAt.size || unsuccessful.length) {
      const ancestors = new Set(getAncestorHashes(run.project, head) || []);
      const builtAncestors = [...builtAt.keys()].filter(
        (h) => h !== head && ancestors.has(h)
      );
      if (builtAncestors.length) {
        // The range covers any failed builds after those ancestors too.
        subjects = getCommitSubjectsExcluding(
          run.project,
          head,
          builtAncestors,
          MAX_RANGE_COMMITS
        );
      } else {
        for (const u of unsuccessful)
          if (ancestors.has(u.hash)) texts.push(...u.keys);
      }
    }
  }
  if (!subjects) subjects = commits.map((c) => c.subject);
  texts.push(...subjects);

  const { projectKeys } = getPublicConfig();
  return extractIssueKeys(texts, projectKeys);
}

// Skipped while Jira reporting is off, so builds don't pay for the git work.
function storeBuildIssueKeys(runId) {
  if (!activeCredentials()) return null;
  const keys = computeBuildIssueKeys(runId);
  db.prepare("UPDATE build_runs SET issue_keys_json = ? WHERE id = ?").run(
    JSON.stringify(keys),
    runId
  );
  return keys;
}

// ─── Payloads ────────────────────────────────────────────────────────────────

// Repo URL without credentials or a trailing .git, for links.
function cleanRepoUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    return u.toString().replace(/\.git$/, "").replace(/\/+$/, "");
  } catch {
    return null;
  }
}

let lastSeq = 0;
// Jira only applies an update whose sequence number is higher than the stored
// one, so this must strictly increase even within the same millisecond.
function nextSequence() {
  lastSeq = Math.max(Date.now(), lastSeq + 1);
  return lastSeq;
}

const clip = (s, n = 255) => String(s ?? "").slice(0, n);

function buildPayload(run, { project, dockyardUrl, sequence, lastUpdated }) {
  const keys = parseJson(run.issue_keys_json, []).slice(0, MAX_KEYS);
  const commits = parseJson(run.commits_json, []);
  const repoUrl = cleanRepoUrl(project?.repo);
  const name = project?.name || run.project;
  const payload = {
    schemaVersion: "1.0",
    pipelineId: clip(`dockyard-${run.project}`),
    buildNumber: run.build_number,
    updateSequenceNumber: sequence,
    displayName: clip(`${name} #${run.build_number}`),
    description: clip(run.branch ? `Dockyard build of ${run.branch}` : "Dockyard build"),
    label: clip(run.branch || name),
    url: `${dockyardUrl}/builds/${encodeURIComponent(run.project)}/${run.build_number}`,
    state: STATE_BY_STATUS[run.status] || "unknown",
    lastUpdated,
    issueKeys: keys,
  };
  const refUri = repoUrl && run.branch
    ? `${repoUrl}/-/tree/${encodeURIComponent(run.branch)}`
    : null;
  // Jira caps these at 255 chars; a cut URL would be broken, so omit instead.
  if (commits[0]?.hash && refUri && refUri.length <= 255 && run.branch.length <= 255) {
    payload.references = [
      {
        commit: { id: commits[0].hash, repositoryUri: repoUrl },
        ref: { name: run.branch, uri: refUri },
      },
    ];
  }
  return payload;
}

// ─── Atlassian API ───────────────────────────────────────────────────────────

let tokenCache = null; // { token, expiresAt, clientId }
const cloudIdCache = new Map(); // site → cloudId

function resetCaches() {
  tokenCache = null;
  cloudIdCache.clear();
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  const body = parseJson(text, null);
  if (!res.ok) {
    const err = new Error(
      `${init.method || "GET"} ${url} returned ${res.status}${
        body?.message || body?.error_description || body?.error
          ? `: ${body.message || body.error_description || body.error}`
          : ""
      }`
    );
    err.status = res.status;
    err.fromApi = url.startsWith(API_BASE);
    throw err;
  }
  return body;
}

async function getToken({ clientId, clientSecret }) {
  if (
    tokenCache &&
    tokenCache.clientId === clientId &&
    tokenCache.expiresAt > Date.now() + 60_000
  )
    return tokenCache.token;
  const body = await fetchJson(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      audience: "api.atlassian.com",
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!body?.access_token) throw new Error("Atlassian returned no access token");
  const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) : 900;
  tokenCache = { token: body.access_token, expiresAt: Date.now() + ttl * 1000, clientId };
  return body.access_token;
}

async function getCloudId(site) {
  if (cloudIdCache.has(site)) return cloudIdCache.get(site);
  const body = await fetchJson(`https://${site}/_edge/tenant_info`);
  if (!body?.cloudId) throw new Error(`No cloudId returned for ${site}`);
  cloudIdCache.set(site, body.cloudId);
  return body.cloudId;
}

// Resolves enabled credentials, or null when reporting is off/incomplete.
function activeCredentials() {
  const c = readRawConfig();
  if (!c.enabled || !c.site || !c.clientId || !c.clientSecret || !c.dockyardUrl)
    return null;
  return {
    site: c.site,
    clientId: c.clientId,
    clientSecret: decryptField(c.clientSecret),
    dockyardUrl: c.dockyardUrl || "",
  };
}

// kind: "builds" | "deployments" (the API path segment and the body's array key)
async function submit(creds, kind, items) {
  const cloudId = await getCloudId(creds.site);
  const url = `${API_BASE}/${kind}/0.1/cloud/${cloudId}/bulk`;
  const send = async (token) =>
    fetchJson(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ [kind]: items }),
    });
  try {
    return await send(await getToken(creds));
  } catch (err) {
    // Only a 401 from the Builds API means a stale token; a 401 from the token
    // endpoint itself is bad credentials, and retrying won't help.
    if (err.status !== 401 || !err.fromApi) throw err;
    tokenCache = null;
    return send(await getToken(creds));
  }
}

function logResult(label, result) {
  const rejected = result?.rejectedBuilds || result?.rejectedDeployments || [];
  const unknown = result?.unknownIssueKeys || [];
  if (rejected.length)
    console.error(
      `[JIRA] ${label} rejected: ${rejected
        .flatMap((r) => (r.errors || []).map((e) => e.message))
        .join("; ")}`
    );
  if (unknown.length)
    console.warn(`[JIRA] ${label}: unknown issue keys ${unknown.join(", ")}`);
}

// ─── Entry points ────────────────────────────────────────────────────────────

function getProject(projectKey) {
  const row = db
    .prepare("SELECT value_json FROM app_config WHERE key = 'projects'")
    .get();
  return parseJson(row?.value_json, {})[projectKey] || null;
}

// Report a build run's current state. Snapshots everything synchronously so a
// slow earlier call can't overtake a later state; never throws.
// Returns the pending promise (resolves to the API result or null).
function reportBuildRun(runId) {
  try {
    const creds = activeCredentials();
    if (!creds) return Promise.resolve(null);
    const run = db
      .prepare(
        "SELECT project, build_number, type, status, branch, commits_json, issue_keys_json FROM build_runs WHERE id = ?"
      )
      .get(runId);
    if (!run || run.type !== "build") return Promise.resolve(null);
    if (!parseJson(run.issue_keys_json, []).length) return Promise.resolve(null);
    const payload = buildPayload(run, {
      project: getProject(run.project),
      dockyardUrl: creds.dockyardUrl,
      sequence: nextSequence(),
      lastUpdated: new Date().toISOString(),
    });
    const label = `Build #${run.build_number} for ${run.project} (${payload.state})`;
    return submit(creds, "builds", [payload])
      .then((result) => {
        logResult(label, result);
        return result;
      })
      .catch((err) => {
        console.error(`[JIRA] ${label} not reported: ${err.message}`);
        return null;
      });
  } catch (err) {
    console.error(`[JIRA] Could not report run ${runId}: ${err.message}`);
    return Promise.resolve(null);
  }
}

// ─── Deployments ─────────────────────────────────────────────────────────────

// Registry refs compare equal with or without Docker Hub's implicit prefixes.
function normalizeImageRef(ref) {
  return String(ref || "")
    .trim()
    .replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, "")
    .replace(/^library\//, "");
}

// The tag of an image ref: "reg:5000/app" → "latest", "app:1.2" → "1.2".
function imageTag(ref) {
  const r = normalizeImageRef(ref);
  if (r.includes("@")) return r.slice(r.indexOf("@") + 1, r.indexOf("@") + 20);
  const colon = r.lastIndexOf(":");
  return colon > r.lastIndexOf("/") ? r.slice(colon + 1) : "latest";
}

const escapeLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// The latest successful build that pushed exactly this image ref. "Latest"
// matters for mutable tags (e.g. one rebuilt and re-pushed for every release).
// The SQL narrows by tag; the exact (normalized) match is checked here.
function findBuildForImage(imageRef) {
  const want = normalizeImageRef(imageRef);
  if (!want) return null;
  const rows = db
    .prepare(
      "SELECT id, project, build_number, branch, commits_json, issue_keys_json, pushed_images_json FROM build_runs WHERE type = 'build' AND status = 'success' AND pushed_images_json LIKE ? ESCAPE '\\' ORDER BY id DESC"
    )
    .iterate(`%${escapeLike(`:${imageTag(want)}"`)}%`);
  // Stops at the newest match (a tag like "latest" matches every build).
  for (const r of rows) {
    if (parseJson(r.pushed_images_json, []).some((img) => normalizeImageRef(img) === want)) {
      rows.return();
      return r;
    }
  }
  return null;
}

// Keys a deployment covers: the build's own keys plus every commit in the
// deployed commit that wasn't in the commit last deployed to the same
// env/container. So deploying build #12 to prod after #9 also covers #10–#11.
// Async: git runs off the event loop. Resolves to { keys, complete }:
// complete is false when the range couldn't be read (the build's own keys are
// still returned), so the caller doesn't record the commit and lose the range.
async function deploymentIssueKeys(build, env, container) {
  const commits = parseJson(build.commits_json, []);
  const head = commits[0]?.hash;
  const own = parseJson(build.issue_keys_json, null);
  const texts = [build.branch, ...(own ?? commits.map((c) => c.subject))];
  const last = db
    .prepare("SELECT project, commit_hash FROM jira_deploy_state WHERE env = ? AND container = ?")
    .get(env, container);
  let complete = true;
  if (head && last?.commit_hash && last.project === build.project && last.commit_hash !== head) {
    const range = await getCommitSubjectsExcludingAsync(build.project, head, [last.commit_hash], MAX_RANGE_COMMITS);
    if (range) texts.push(...range);
    // A recorded commit that no longer exists (force-push + gc, re-clone) can
    // never be read again: that range is gone, so don't block recording on it.
    else complete = (await commitExistsAsync(build.project, last.commit_hash)) === false;
  }
  return { keys: extractIssueKeys(texts, getPublicConfig().projectKeys).slice(0, MAX_KEYS), complete };
}

function recordDeployedCommit(env, container, build) {
  const head = parseJson(build.commits_json, [])[0]?.hash;
  if (!head) return;
  db.prepare(
    "INSERT INTO jira_deploy_state (env, container, project, commit_hash, updated_at) VALUES (?, ?, ?, ?, datetime('now')) ON CONFLICT(env, container) DO UPDATE SET project = excluded.project, commit_hash = excluded.commit_hash, updated_at = excluded.updated_at"
  ).run(env, container, build.project, head);
}

// The Jira environment a deploy lands in. A stack named "Main" (the default
// name) is the server's env itself ("dev"); any other stack is its own
// environment ("stage · Beta"), so their latest deploys don't replace each
// other. Stable: it never depends on which other stacks exist. The id uses the
// stack's row id, so renaming a stack keeps its history. The type comes from
// the env.
function deploymentEnvironment(env, stack, envTypes) {
  const type = environmentType(env, envTypes);
  const name = String(stack?.name ?? "").trim();
  if (stack?.id != null && name && name.toLowerCase() !== "main")
    return { id: clip(`${env}/stack-${stack.id}`), displayName: clip(`${env} · ${name}`), type };
  return { id: clip(env), displayName: clip(env), type };
}

// Where a deployment links: the stack's public URL, else the env's, else Dockyard.
function deploymentUrl({ stack, env, envUrls, fallback }) {
  return cleanPublicUrl(stack?.publicUrl) || (Object.hasOwn(envUrls, env) ? envUrls[env] : null) || fallback;
}

function deploymentPayload({ build, env, environment, tag, oldTag, container, state, url, dockyardUrl, sequence, lastUpdated, keys }) {
  const project = getProject(build.project);
  const name = project?.name || build.project;
  return {
    schemaVersion: "1.0",
    deploymentSequenceNumber: sequence,
    updateSequenceNumber: sequence,
    issueKeys: keys,
    displayName: clip(`${name} #${build.build_number} → ${env}`),
    url,
    description: clip(`${container}: ${oldTag && oldTag !== tag ? `${oldTag} → ` : ""}${tag}`),
    lastUpdated,
    label: clip(tag),
    state,
    pipeline: {
      id: clip(`dockyard-${build.project}`),
      displayName: clip(name),
      url: `${dockyardUrl}/builds/${encodeURIComponent(build.project)}`,
    },
    environment,
  };
}

// env/container → tail of its report queue. Reports for one container run one
// after another, so each measures its range from the previous one's recorded
// commit and they record in deploy order.
const deployQueues = new Map();

// Runs `work` after the key's previous task; a failing task never blocks the
// next one, and the returned promise never rejects (errors are logged).
function enqueue(key, work) {
  const run = (deployQueues.get(key) || Promise.resolve())
    .then(work)
    .catch((err) => {
      console.error(`[JIRA] deploy report task failed: ${err.message}`);
      return null;
    });
  deployQueues.set(key, run);
  run.then(() => {
    if (deployQueues.get(key) === run) deployQueues.delete(key);
  });
  return run;
}

// Shared tail. While Jira is off, a successful deploy just records its commit.
// While on, the commit is recorded once Jira judged the report itself
// (accepted, rejected, or a 400/422 for the payload — none change on retry),
// but not after a network error, a 5xx, or a credentials/site/permission
// error (401/403/404/...): those get fixed, and the next deploy then covers
// the range.
// Order and timestamp are captured up front so a slow report can't outrank a
// later one. Never throws; resolves to the API result or null.
function sendDeployment({ creds, build, env, stack = null, container, tag, oldTag, state, url, success }) {
  const queueKey = `${env}\u0000${container}`;
  if (!creds) {
    // Queued too, so an earlier report still in flight can't overwrite it.
    return enqueue(queueKey, () => {
      if (success) recordDeployedCommit(env, container, build);
      return null;
    });
  }
  const sequence = nextSequence();
  const lastUpdated = new Date().toISOString();
  const { envTypes } = getPublicConfig();
  const environment = deploymentEnvironment(env, stack, envTypes);
  const label = `Deploy of ${build.project} #${build.build_number} to ${env}/${container} (${state})`;
  return enqueue(queueKey, async () => {
    let complete = false;
    try {
      const computed = await deploymentIssueKeys(build, env, container);
      const keys = computed.keys;
      complete = computed.complete;
      if (!complete) console.warn(`[JIRA] ${label}: commit range unreadable, kept for the next deploy`);
      if (!keys.length) {
        if (success && complete) recordDeployedCommit(env, container, build);
        return null;
      }
      const payload = deploymentPayload({
        build, env, environment, tag, oldTag, container, state, url,
        dockyardUrl: creds.dockyardUrl, sequence, lastUpdated, keys,
      });
      const result = await submit(creds, "deployments", [payload]);
      logResult(label, result);
      if (success && complete) recordDeployedCommit(env, container, build);
      return result;
    } catch (err) {
      console.error(`[JIRA] ${label} not reported: ${err.message}`);
      // The Deployments API refused the payload itself (not the token/site lookup).
      const permanent = err.fromApi && (err.status === 400 || err.status === 422);
      if (success && complete && permanent) recordDeployedCommit(env, container, build);
      return null;
    }
  });
}

// A compose deploy (update-tag / pull-recreate) of `imageRef` to env/container.
// Only a successful deploy moves the recorded commit: after a failed one the
// old version may still be running. `unknown` (e.g. the command timed out and
// may still be running) is reported as "unknown" and moves nothing.
// Never throws.
// `stack`: { id, serverId, name, publicUrl } of the compose stack deployed to.
function reportComposeDeploy({ env, stack = null, container, imageRef, oldTag, success, unknown = false }) {
  try {
    const build = findBuildForImage(imageRef);
    if (!build) return Promise.resolve(null); // not built by Dockyard
    const creds = activeCredentials();
    return sendDeployment({
      creds,
      build,
      env,
      stack,
      container,
      tag: imageTag(imageRef),
      oldTag,
      state: success ? "successful" : unknown ? "unknown" : "failed",
      url: creds
        ? deploymentUrl({
            stack,
            env,
            envUrls: getPublicConfig().envUrls,
            fallback: `${creds.dockyardUrl}/env/${encodeURIComponent(env)}/${encodeURIComponent(container)}`,
          })
        : "",
      success: success && !unknown,
    });
  } catch (err) {
    console.error(`[JIRA] Could not report deploy to ${env}/${container}: ${err.message}`);
    return Promise.resolve(null);
  }
}

// A CapRover deploy run (type 'deploy') at its final state. A cancelled run is
// "unknown": cancelling only stops watching, the deploy continues on CapRover.
function reportCapRoverDeployRun(runId) {
  try {
    const run = db
      .prepare("SELECT project, build_number, type, status, args_json FROM build_runs WHERE id = ?")
      .get(runId);
    if (!run || run.type !== "deploy") return Promise.resolve(null);
    const args = parseJson(run.args_json, {});
    if (!args.env || !args.app || args.sourceBuildNumber == null) return Promise.resolve(null);
    const build = db
      .prepare(
        "SELECT id, project, build_number, branch, commits_json, issue_keys_json FROM build_runs WHERE project = ? AND build_number = ? AND type = 'build'"
      )
      .get(run.project, args.sourceBuildNumber);
    if (!build) return Promise.resolve(null);
    const success = run.status === "success";
    const state = success ? "successful" : run.status === "failed" ? "failed" : "unknown";
    const creds = activeCredentials();
    return sendDeployment({
      creds,
      build,
      env: args.env,
      container: `caprover/${args.app}`,
      tag: args.image ? imageTag(args.image) : `#${build.build_number}`,
      oldTag: null,
      state,
      url: creds
        ? deploymentUrl({
            env: args.env,
            envUrls: getPublicConfig().envUrls,
            fallback: `${creds.dockyardUrl}/builds/${encodeURIComponent(run.project)}/${run.build_number}`,
          })
        : "",
      success,
    });
  } catch (err) {
    console.error(`[JIRA] Could not report deploy run ${runId}: ${err.message}`);
    return Promise.resolve(null);
  }
}

// Checks credentials end to end (token + site). Uses unsaved values when given.
async function testConnection(body = {}) {
  const c = readRawConfig();
  const site = String(body.site || c.site || "").trim().toLowerCase();
  const clientId = String(body.clientId || c.clientId || "").trim();
  const clientSecret = body.clientSecret
    ? String(body.clientSecret).trim()
    : decryptField(c.clientSecret);
  if (!validateSite(site)) throw new Error("Site must look like your-site.atlassian.net");
  if (!clientId || !clientSecret) throw new Error("Client ID and secret are required");
  tokenCache = null;
  await getToken({ clientId, clientSecret });
  tokenCache = null; // don't keep a token for unsaved credentials
  const cloudId = await getCloudId(site);
  return { ok: true, cloudId };
}

module.exports = {
  getPublicConfig,
  saveConfig,
  testConnection,
  extractIssueKeys,
  computeBuildIssueKeys,
  storeBuildIssueKeys,
  buildPayload,
  reportBuildRun,
  environmentType,
  deploymentEnvironment,
  cleanPublicUrl,
  envTypeGuesses,
  findBuildForImage,
  deploymentIssueKeys,
  reportComposeDeploy,
  reportCapRoverDeployRun,
  isActive: () => !!activeCredentials(),
  resetCaches,
};
