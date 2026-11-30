// Add Service form: defaults, validation and the request body. The backend validates the
// same rules again (backend/services/add-service.js) and builds the preview itself.

export const MIDDLEWARES = ['cors-open@file', 'gzip@file', 'body-limit@file', 'strip-api@file'];
export const MASK = '********';

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const HOST_LABEL_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const PATH_PREFIX_RE = /^\/[A-Za-z0-9._~/-]*$/;
const SECRET_KEY_RE = /PASS|SECRET|KEY|TOKEN|DSN/i;

// Keys that look like credentials go to .env by default; the user can flip it.
export function isSecretKey(key) {
  return SECRET_KEY_RE.test(key || '');
}

export function envRow(key = '', value = '') {
  return { key, value, secret: isSecretKey(key), secretTouched: false };
}

export function emptyTraefik() {
  return { enabled: false, hosts: '', pathPrefix: '', port: '', middlewares: ['body-limit@file'] };
}

export function emptyForm() {
  return { name: '', repo: '', tag: '', restart: 'always', ports: '', env: [], traefik: emptyTraefik() };
}

export function splitHosts(hosts) {
  return String(hosts || '').split(',').map((h) => h.trim()).filter(Boolean);
}

function isHostname(host) {
  return host.length <= 253 && host.split('.').every((l) => HOST_LABEL_RE.test(l));
}

// strip-api only makes sense with a path prefix to strip.
export function effectiveMiddlewares(traefik) {
  const prefix = traefik.pathPrefix.trim();
  return MIDDLEWARES.filter((m) => traefik.middlewares.includes(m) && (m !== 'strip-api@file' || prefix));
}

// Rows the user left completely empty are ignored.
function filledRows(env) {
  return env.filter((r) => r.key.trim() || r.value);
}

// Returns an error message, or null.
export function validateForm(form) {
  const name = form.name.trim();
  if (!NAME_RE.test(name)) return 'Service name: letters, digits, _ . - (must start with a letter or digit)';
  const repo = form.repo.trim();
  if (!repo || /\s/.test(repo)) return 'Image repository is required (no spaces)';
  if (/[:@]/.test(repo.slice(repo.lastIndexOf('/') + 1).replace(/\$\{[^}]*\}/g, ''))) return 'Give the image repository without a tag; the tag has its own field';
  if (!TAG_RE.test(form.tag.trim())) return 'Tag: letters, digits, _ . - (not starting with . or -)';
  const seen = new Set();
  for (const row of filledRows(form.env)) {
    const key = row.key.trim();
    if (!ENV_KEY_RE.test(key)) return `Invalid environment key: ${key || '(empty)'}`;
    if (seen.has(key)) return `Environment key ${key} is given twice`;
    seen.add(key);
    if (row.secret && /[\r\n]/.test(row.value)) return `Value for ${key} must not contain a newline`;
    if (row.secret && /^[0-9]/.test(name)) return 'A service name starting with a digit cannot name .env variables; rename it or keep its values inline';
  }
  const t = form.traefik;
  if (t.enabled) {
    if (name.includes('.')) return 'A Traefik-routed service name cannot contain a dot (it is used as the router name)';
    const hosts = splitHosts(t.hosts);
    if (!hosts.length) return 'Traefik: at least one host is required';
    const bad = hosts.find((h) => !isHostname(h));
    if (bad !== undefined) return `Traefik: invalid host ${bad}`;
    const prefix = t.pathPrefix.trim();
    if (prefix && !PATH_PREFIX_RE.test(prefix)) return 'Traefik: the path prefix must start with / and use only letters, digits and / . _ ~ -';
    const port = String(t.port).trim();
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) return 'Traefik: the container port must be a whole number from 1 to 65535';
  }
  return null;
}

// The request body (without dryRun).
export function buildPayload(form) {
  const body = {
    name: form.name.trim(),
    image: form.repo.trim(),
    tag: form.tag.trim(),
    restart: form.restart,
    ports: form.ports.split(/[\s,]+/).map((p) => p.trim()).filter(Boolean),
    environment: filledRows(form.env).map((r) => ({ key: r.key.trim(), value: r.value, secret: !!r.secret })),
  };
  const t = form.traefik;
  if (t.enabled) {
    body.traefik = {
      hosts: splitHosts(t.hosts),
      pathPrefix: t.pathPrefix.trim(),
      port: Number(String(t.port).trim()),
      middlewares: effectiveMiddlewares(t),
    };
  }
  return body;
}

// A .env preview line as shown: secret values are masked here too, whatever the server sent.
export function previewEnvLine(line) {
  return line.secret ? `${line.name}=${MASK}` : line.line;
}
