// backend/services/jira.js
// Reports Dockyard builds to Jira Cloud's Builds API so they show in each
// ticket's Development panel. Auth is a Jira "OAuth credential" (client
// credentials grant). Reporting is best-effort: it never throws into the build
// pipeline and failures are only logged.
const db = require("../db");
const { encrypt, decryptField } = require("../encryption");
const { getAncestorHashes, getCommitSubjectsExcluding } = require("./git");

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
  };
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

async function submitBuilds(creds, builds) {
  const cloudId = await getCloudId(creds.site);
  const url = `${API_BASE}/builds/0.1/cloud/${cloudId}/bulk`;
  const send = async (token) =>
    fetchJson(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ builds }),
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
  const rejected = result?.rejectedBuilds || [];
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
    return submitBuilds(creds, [payload])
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
  resetCaches,
};
