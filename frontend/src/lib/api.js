import { isAuthRedirect, markSessionExpired } from "@/lib/session";

const BASE = "/api";

export class SessionExpiredError extends Error {
  constructor() {
    super("Your sign-in has expired — sign in again to continue.");
    this.name = "SessionExpiredError";
    this.sessionExpired = true;
  }
}

// Every API call goes through here. Redirects are not followed: a redirect on /api can only
// be the SSO proxy (Cloudflare Access) sending us to its login page, which fetch can't follow
// cross-origin anyway — it would surface as an opaque "Failed to fetch".
async function apiFetch(url, init) {
  const r = await fetch(url, { ...init, redirect: "manual" });
  if (isAuthRedirect(r)) {
    markSessionExpired();
    throw new SessionExpiredError();
  }
  return r;
}

// Builds a readable Error from a failed response. JSON {error} bodies pass
// through; HTML bodies (proxy/Cloudflare error pages, Express default 404s)
// are collapsed to a short status line instead of dumping page source.
async function readError(r) {
  const text = await r.text();
  try {
    const parsed = JSON.parse(text);
    if (parsed.error) return new Error(parsed.error);
  } catch {}
  if (/^\s*</.test(text)) {
    return new Error(
      `HTTP ${r.status} — the server returned an error page instead of a response (backend down or unreachable?)`,
    );
  }
  return new Error(text.slice(0, 300) || `HTTP ${r.status}`);
}

export async function fetchContainers(env) {
  const r = await apiFetch(`${BASE}/servers/${encodeURIComponent(env)}/containers`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function containerAction(env, containerName, action, body) {
  const r = await apiFetch(
    `${BASE}/containers/${encodeURIComponent(env)}/${encodeURIComponent(containerName)}/${action}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function fetchBranches(project) {
  const r = await apiFetch(`${BASE}/builds/${encodeURIComponent(project)}/branches`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function fetchProjects() {
  const r = await apiFetch(`${BASE}/builds/projects`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function fetchProjectRemote(project) {
  const r = await apiFetch(`${BASE}/builds/${encodeURIComponent(project)}/remote`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function updateProjectRemote(project, repoUrl) {
  const r = await apiFetch(`${BASE}/builds/${encodeURIComponent(project)}/remote`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repoUrl }),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function saveNote(env, containerName, note) {
  return containerAction(env, containerName, "note", { note });
}

export async function addService(env, stackIdx, body) {
  const r = await apiFetch(`${BASE}/services/${encodeURIComponent(env)}/${stackIdx}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Starts a clone — returns { runId, buildNumber } or { alreadyCloned: true }
export async function cloneRepo(project) {
  const r = await apiFetch(`${BASE}/builds/${encodeURIComponent(project)}/clone`, { method: "POST" });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Starts a build — returns { runId, buildNumber }
export async function startBuild(project, branch, args) {
  const r = await apiFetch(`${BASE}/builds/${encodeURIComponent(project)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ branch, args }),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// List runs for a project (no log content) — returns { runs, hasMore }
export async function fetchBuildRuns(project, { offset = 0, limit = 20 } = {}) {
  const r = await apiFetch(
    `${BASE}/builds/${encodeURIComponent(project)}/runs?offset=${offset}&limit=${limit}`,
  );
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Cancel a running build
export async function cancelBuildRun(project, buildNumber) {
  const r = await apiFetch(`${BASE}/builds/${encodeURIComponent(project)}/runs/${buildNumber}`, {
    method: "DELETE",
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Replay a finished build with the same branch + args
export async function replayBuildRun(project, buildNumber) {
  const r = await apiFetch(
    `${BASE}/builds/${encodeURIComponent(project)}/runs/${buildNumber}/replay`,
    { method: "POST" },
  );
  if (!r.ok) throw await readError(r);
  return r.json();
}

// FortiVPN service state on the backend host machine
export async function getVpnStatus() {
  const r = await apiFetch(`${BASE}/servers/vpn-status`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Streams VPN start/stop/restart output (runs locally on the backend machine)
export async function vpnAction(action, onChunk, onDone) {
  const r = await apiFetch(`${BASE}/servers/vpn/${action}`, { method: "POST" });
  if (!r.ok) {
    const err = await r.text();
    onChunk(`ERROR: ${err}\n`);
    onDone(1);
    return;
  }
  await streamWithSentinel(r, onChunk, onDone);
}

export const restartVpn = (onChunk, onDone) =>
  vpnAction("restart", onChunk, onDone);

// Streams whitelist output
export async function whitelistIp(env, onChunk, onDone) {
  const r = await apiFetch(`${BASE}/awssg/whitelist`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ env }),
  });
  if (!r.ok) {
    const err = await r.text();
    onChunk(`ERROR: ${err}\n`);
    onDone(1);
    return;
  }
  await streamWithSentinel(r, onChunk, onDone);
}

async function streamWithSentinel(r, onChunk, onDone) {
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  while (true) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    const exitMatch = buffer.match(/__EXIT_CODE__(\d+)/);
    if (exitMatch) {
      const before = buffer.slice(0, buffer.indexOf("__EXIT_CODE__"));
      if (before) onChunk(before);
      onDone(parseInt(exitMatch[1]));
      finished = true;
      return;
    }
    if (done) break;
    // Flush safe prefix (keep possible partial sentinel at end)
    const safeEnd = buffer.lastIndexOf("__E");
    const flush = safeEnd > 0 ? buffer.slice(0, safeEnd) : buffer;
    if (flush) onChunk(flush);
    buffer = buffer.slice(flush.length);
  }
  // Stream ended without sentinel — flush remaining and signal failure
  if (!finished) {
    if (buffer) onChunk(buffer);
    onDone(1);
  }
}

// ─── Maintenance ─────────────────────────────────────────────────────────────

export async function getMaintenance(env) {
  const r = await apiFetch(`${BASE}/maintenance/${encodeURIComponent(env)}`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function setMaintenance(env, enabled) {
  const r = await apiFetch(`${BASE}/maintenance/${encodeURIComponent(env)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// ─── History ─────────────────────────────────────────────────────────────────

export async function fetchHistory(
  env,
  { container, limit = 100, offset = 0 } = {},
) {
  const params = new URLSearchParams({ limit, offset });
  if (container) params.set("container", container);
  const url = env
    ? `${BASE}/history/${encodeURIComponent(env)}?${params}`
    : `${BASE}/history?${params}`;
  const r = await apiFetch(url);
  if (!r.ok) throw await readError(r);
  return r.json();
}

// ─── Settings ────────────────────────────────────────────────────────────────

export async function fetchSettingsServers() {
  const r = await apiFetch(`${BASE}/settings/servers`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function createSettingsServer(body) {
  const r = await apiFetch(`${BASE}/settings/servers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function updateSettingsServer(id, body) {
  const r = await apiFetch(`${BASE}/settings/servers/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function deleteSettingsServer(id) {
  const r = await apiFetch(`${BASE}/settings/servers/${id}`, { method: "DELETE" });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function setServerEnabled(id, enabled) {
  const r = await apiFetch(`${BASE}/settings/servers/${id}/enabled`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function fetchNotifications() {
  const r = await apiFetch(`${BASE}/settings/notifications`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function createNotification(body) {
  const r = await apiFetch(`${BASE}/settings/notifications`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function updateNotification(id, body) {
  const r = await apiFetch(`${BASE}/settings/notifications/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function deleteNotification(id) {
  const r = await apiFetch(`${BASE}/settings/notifications/${id}`, {
    method: "DELETE",
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function testNotification(id) {
  const r = await apiFetch(`${BASE}/settings/notifications/${id}/test`, {
    method: "POST",
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function fetchCapRoverTargets() {
  const r = await apiFetch(`${BASE}/settings/caprover-targets`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function createCapRoverTarget(body) {
  const r = await apiFetch(`${BASE}/settings/caprover-targets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function updateCapRoverTarget(id, body) {
  const r = await apiFetch(`${BASE}/settings/caprover-targets/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Validate a CapRover target's URL/app/token without saving it.
// Test failures come back as 200 { ok: false, error } — proxies like
// Cloudflare replace origin 5xx bodies with their own error page.
export async function testCapRoverTarget(body) {
  const r = await apiFetch(`${BASE}/settings/caprover-targets/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function deleteCapRoverTarget(id) {
  const r = await apiFetch(`${BASE}/settings/caprover-targets/${id}`, {
    method: "DELETE",
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Jira reporting settings. The client secret is write-only: GET returns hasSecret.
export async function fetchJiraSettings() {
  const r = await apiFetch(`${BASE}/settings/jira`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function updateJiraSettings(body) {
  const r = await apiFetch(`${BASE}/settings/jira`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Checks the credentials (token + site) without saving; failures throw with the reason.
export async function testJiraSettings(body) {
  const r = await apiFetch(`${BASE}/settings/jira/test`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// Trigger a CapRover deploy of an image pushed by a finished build run
export async function deployRunToCapRover(
  project,
  buildNumber,
  targetId,
  imageName,
) {
  const r = await apiFetch(
    `${BASE}/builds/${encodeURIComponent(project)}/runs/${buildNumber}/deploy-caprover`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId, imageName }),
    },
  );
  if (!r.ok) throw await readError(r);
  return r.json();
}

// A key that was never saved (fresh install) comes back as null, not an error.
export async function fetchAppConfig(key) {
  const r = await apiFetch(`${BASE}/settings/config/${key}`);
  if (r.status === 404) return null;
  if (!r.ok) throw await readError(r);
  return r.json();
}

export const SAVE_TIMEOUT_MS = 15000;

// Gives up on a hung save so the settings page (which waits for it before leaving) never stalls.
export async function updateAppConfig(key, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SAVE_TIMEOUT_MS);
  try {
    const r = await apiFetch(`${BASE}/settings/config/${key}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!r.ok) throw await readError(r);
    return r.json();
  } catch (err) {
    if (err.name === "AbortError") throw new Error(`The server didn't answer within ${SAVE_TIMEOUT_MS / 1000}s — the change may not be saved.`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function exportSettings() {
  const r = await apiFetch(`${BASE}/settings/export`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function importSettings(payload) {
  const r = await apiFetch(`${BASE}/settings/import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// ─── Flyway ───────────────────────────────────────────────────────────────────

export async function fetchFlywayEnvs() {
  const r = await apiFetch(`${BASE}/flyway/envs`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function createFlywayEnv(body) {
  const r = await apiFetch(`${BASE}/flyway/envs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function updateFlywayEnv(id, body) {
  const r = await apiFetch(`${BASE}/flyway/envs/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function deleteFlywayEnv(id) {
  const r = await apiFetch(`${BASE}/flyway/envs/${id}`, { method: "DELETE" });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function createFlywayDatabase(envId, body) {
  const r = await apiFetch(`${BASE}/flyway/envs/${envId}/databases`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function updateFlywayDatabase(id, body) {
  const r = await apiFetch(`${BASE}/flyway/databases/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function deleteFlywayDatabase(id) {
  const r = await apiFetch(`${BASE}/flyway/databases/${id}`, { method: "DELETE" });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function startFlywayRun(body) {
  const r = await apiFetch(`${BASE}/flyway/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function fetchFlywayRuns() {
  const r = await apiFetch(`${BASE}/flyway/runs`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export async function cancelFlywayRun(id) {
  const r = await apiFetch(`${BASE}/flyway/runs/${id}`, { method: "DELETE" });
  if (!r.ok) throw await readError(r);
  return r.json();
}

// ─── Rebuild helpers ─────────────────────────────────────────────────────────

export async function fetchDeploySuggestions(env, service, { image = "", current = "" } = {}) {
  const params = new URLSearchParams({ image, current });
  const r = await apiFetch(`${BASE}/deploy-suggestions/${encodeURIComponent(env)}/${encodeURIComponent(service)}?${params}`);
  if (!r.ok) throw await readError(r);
  return r.json();
}

export function fetchVersionInfo(env, containerName, { stackPath, stackId, serviceName }) {
  return containerAction(env, containerName, "version-info", { stackPath, stackId, serviceName });
}

// Single build run with full log — throws Error with .status (404 when missing)
export async function fetchBuildRun(project, buildNumber) {
  const r = await apiFetch(`${BASE}/builds/${encodeURIComponent(project)}/runs/${buildNumber}`);
  if (!r.ok) {
    const err = await readError(r);
    err.status = r.status;
    throw err;
  }
  return r.json();
}

// Single flyway run with full log + env/db names — throws Error with .status
export async function fetchFlywayRun(id) {
  const r = await apiFetch(`${BASE}/flyway/runs/${id}`);
  if (!r.ok) {
    const err = await readError(r);
    err.status = r.status;
    throw err;
  }
  return r.json();
}
