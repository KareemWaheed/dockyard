const {
  insertService, parseComposeDoc, composeToJS, labelsToObject,
  escapeComposeDollars, envFileValue, updateEnvVar, envAssignmentRe, varRefNames,
} = require('./compose');
const { isValidName } = require('./shell');

// Add Service: plans the new service block and the .env lines it needs, without writing
// anything. The route uses the same plan for the preview (dry run) and for the real write,
// so what the user saw is what gets written.

const MASK = '********';
// Order the middlewares are chained in, whatever order they were picked in.
const MIDDLEWARES = ['cors-open@file', 'gzip@file', 'body-limit@file', 'strip-api@file'];

// Env keys may hold dots or dashes (spring.datasource.url): fine inline, and turned into
// `_` when they become part of a .env variable name.
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
// Docker tag grammar.
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const HOST_LABEL_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
// Lands inside a backtick-quoted Traefik rule and a compose label (where `$` is substituted).
const PATH_PREFIX_RE = /^\/[A-Za-z0-9._~/-]*$/;

// `beta-backend` -> `BETA_BACKEND`.
function varPart(text) {
  return String(text).toUpperCase().replace(/[^A-Z0-9]/g, '_');
}
function tagVarName(serviceName) {
  return `TAG_${varPart(serviceName)}`;
}
function secretVarName(serviceName, key) {
  return `${varPart(serviceName)}_${varPart(key)}`;
}

function isHostname(host) {
  return typeof host === 'string' && host.length <= 253 && host.split('.').every((l) => HOST_LABEL_RE.test(l));
}

function splitHosts(hosts) {
  const list = Array.isArray(hosts) ? hosts : String(hosts ?? '').split(',');
  return list.map((h) => String(h).trim()).filter(Boolean);
}

// The request's environment as rows. The old object form ({ KEY: value }) is all inline.
function envRows(environment) {
  if (environment == null) return [];
  if (Array.isArray(environment)) return environment;
  if (typeof environment === 'object') return Object.entries(environment).map(([key, value]) => ({ key, value, secret: false }));
  return null;
}

// Returns an error message, or null when the definition can be planned.
// Never puts a value in the message: it may be a secret.
function validateAddService(def) {
  const { name, image, tag, ports, restart, traefik } = def || {};
  if (!name || !image) return 'name and image required';
  if (!isValidName(name)) return 'Invalid service name';
  if (typeof image !== 'string' || /\s/.test(image)) return 'Invalid image';
  if (tag !== undefined) {
    if (typeof tag !== 'string' || !TAG_RE.test(tag)) return 'Invalid image tag: letters, digits, _ . - (at most 128, not starting with . or -)';
    // A ':' or '@' in the last path segment (outside ${...}) is a tag or digest already.
    const lastSegment = image.slice(image.lastIndexOf('/') + 1).replace(/\$\{[^}]*\}/g, '');
    if (/[:@]/.test(lastSegment)) {
      return 'Give the image without a tag; the tag goes in its own field';
    }
  }
  if (restart !== undefined && (typeof restart !== 'string' || !/^[a-z0-9:-]+$/.test(restart))) return 'Invalid restart policy';
  if (ports !== undefined && (!Array.isArray(ports) || ports.some((p) => typeof p !== 'string' || !p.trim()))) return 'ports must be a list of strings';

  const rows = envRows(def.environment);
  if (rows === null) return 'environment must be a list of { key, value, secret }';
  const keys = new Set();
  const vars = new Set(tag !== undefined ? [tagVarName(name)] : []);
  for (const row of rows) {
    if (!row || typeof row.key !== 'string' || !ENV_KEY_RE.test(row.key)) return `Invalid environment key: ${row && row.key}`;
    if (typeof row.value !== 'string') return `Value for ${row.key} must be a string`;
    if (keys.has(row.key)) return `Environment key ${row.key} is given twice`;
    keys.add(row.key);
    if (row.secret) {
      if (/[\r\n]/.test(row.value)) return `Value for ${row.key} must not contain a newline`;
      if (/^[0-9]/.test(name)) return 'A service name starting with a digit cannot name .env variables; rename it or keep its values inline';
      const v = secretVarName(name, row.key);
      if (vars.has(v)) return `${row.key} would be stored as ${v}, which another entry of this service already uses`;
      vars.add(v);
    }
  }

  if (traefik != null) {
    if (typeof traefik !== 'object') return 'traefik must be an object';
    if (name.includes('.')) return 'A Traefik-routed service name cannot contain a dot (it is used as the router name)';
    const hosts = splitHosts(traefik.hosts);
    if (!hosts.length) return 'Traefik: at least one host is required';
    const bad = hosts.find((h) => !isHostname(h));
    if (bad !== undefined) return `Traefik: invalid host ${bad}`;
    const prefix = traefik.pathPrefix ?? '';
    if (prefix !== '' && (typeof prefix !== 'string' || !PATH_PREFIX_RE.test(prefix))) return 'Traefik: the path prefix must start with / and use only letters, digits and / . _ ~ -';
    const port = Number(traefik.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^\d+$/.test(String(traefik.port).trim())) return 'Traefik: the container port must be a whole number from 1 to 65535';
    const mws = traefik.middlewares ?? [];
    if (!Array.isArray(mws)) return 'Traefik: middlewares must be a list';
    const unknown = mws.find((m) => !MIDDLEWARES.includes(m));
    if (unknown !== undefined) return `Traefik: unknown middleware ${unknown}`;
    if (mws.includes('strip-api@file') && !prefix) return 'Traefik: strip-api@file needs a path prefix';
  }
  return null;
}

// Labels for a routed service, in the order of the stage stacks.
function traefikLabels(router, traefik) {
  const hosts = splitHosts(traefik.hosts);
  let rule = hosts.map((h) => `Host(\`${h}\`)`).join(' || ');
  if (traefik.pathPrefix) rule = `${hosts.length > 1 ? `(${rule})` : rule} && PathPrefix(\`${traefik.pathPrefix}\`)`;
  const picked = new Set(traefik.middlewares || []);
  const mws = MIDDLEWARES.filter((m) => picked.has(m));
  return [
    'traefik.enable=true',
    `traefik.http.routers.${router}.rule=${rule}`,
    `traefik.http.routers.${router}.entrypoints=websecure`,
    `traefik.http.routers.${router}.tls=true`,
    ...(mws.length ? [`traefik.http.routers.${router}.middlewares=${mws.join(',')}`] : []),
    `traefik.http.services.${router}.loadbalancer.server.port=${Number(traefik.port)}`,
  ];
}

// Traefik router and service names are global: refuse one that another service of this
// stack already declares through its labels.
function refuseRouterInUse(composeContent, router) {
  const services = composeToJS(parseComposeDoc(composeContent))?.services;
  if (!services || typeof services !== 'object') return;
  for (const [svcName, svc] of Object.entries(services)) {
    const labels = labelsToObject(svc && svc.labels);
    const used = Object.keys(labels).some((k) => k.startsWith(`traefik.http.routers.${router}.`) || k.startsWith(`traefik.http.services.${router}.`));
    if (used) throw new Error(`Traefik router ${router} is already used by service ${svcName} in this stack`);
  }
}

// Every string in a parsed compose value, nested or not.
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));
  return out;
}

// The variables the stack already reads, and who reads them: `${VAR}`, `${VAR:-x}`, `$VAR`...
// anywhere in a service, plus bare `- VAR` / `VAR:` environment entries (filled from .env).
// Map of name -> ['service web', ...].
function referencedVars(composeContent) {
  const doc = composeToJS(parseComposeDoc(composeContent)) || {};
  const found = new Map();
  const add = (varName, who) => {
    const list = found.get(varName) || [];
    if (!list.includes(who)) list.push(who);
    found.set(varName, list);
  };
  for (const [section, value] of Object.entries(doc)) {
    const entries = section === 'services' && value && typeof value === 'object' ? Object.entries(value) : [[null, value]];
    for (const [svcName, svc] of entries) {
      const who = svcName === null ? `the ${section} section` : `service ${svcName}`;
      for (const s of strings(svc)) varRefNames(s).forEach((n) => add(n, who));
      const env = svcName === null ? null : svc?.environment;
      if (Array.isArray(env)) env.filter((e) => typeof e === 'string' && !e.includes('=')).forEach((e) => add(e.trim(), who));
      else if (env && typeof env === 'object') Object.entries(env).filter(([, v]) => v == null).forEach(([k]) => add(k, who));
    }
  }
  return found;
}

// `my-app`, `my_app` and `MY.APP` would all name TAG_MY_APP and MY_APP_<KEY>.
function refuseVarPartClash(services, name) {
  if (!services || typeof services !== 'object') return;
  const clash = Object.keys(services).find((other) => other !== name && varPart(other) === varPart(name));
  if (clash) {
    throw new Error(`Service ${name} would use the same .env variable names as service ${clash} (${varPart(name)}_...); choose another name`);
  }
}

// The text after `NAME=` on the last line that sets it (what Compose uses), or null.
function rawEnvValue(envContent, varName) {
  const matches = [...envContent.matchAll(envAssignmentRe(varName))];
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  return last[0].slice(last[1].length).trimEnd();
}

// Reuse only text that Compose reads exactly as `value`: what we would write, or the value
// single-quoted (read literally). `X=a$B` unquoted is substituted, so it does not match `a$B`.
function sameEnvText(raw, value, text) {
  return raw === text || raw === `'${value}'`;
}

// Plans adding `def` (already validated) to the stack.
// envContent: the stack's .env text, or null when it does not exist (only read when needed).
// Returns { compose, env, block, envLines }: env is null when the .env is not changed;
// envLines are the .env lines for the preview, secret values masked.
function planAddService(composeContent, envContent, def) {
  const { name } = def;
  const vars = []; // { name, value, secret }
  let image = def.image;
  if (def.tag !== undefined) {
    const v = tagVarName(name);
    image = `${def.image}:\${${v}}`;
    vars.push({ name: v, value: def.tag, secret: false });
  }

  // Inline values are literal: `$` becomes `$$` so the container gets it unchanged.
  const environment = envRows(def.environment).map((row) => {
    if (!row.secret) return `${row.key}=${escapeComposeDollars(row.value)}`;
    const v = secretVarName(name, row.key);
    vars.push({ name: v, value: row.value, secret: true });
    return `${row.key}=\${${v}}`;
  });

  const labels = ['com.dockyard.managed=true'];
  if (def.traefik) {
    refuseRouterInUse(composeContent, name);
    labels.push(...traefikLabels(name, def.traefik));
  }

  const service = { container_name: name, image, restart: def.restart || 'always', labels };
  // image and ports are written as given: a `$` there can only be meant as a variable
  // reference (e.g. ${REGISTRY}/app), since a literal `$` is not valid in either.
  if (def.ports?.length) service.ports = def.ports.map((p) => p.trim());
  if (environment.length) service.environment = environment;

  const compose = insertService(composeContent, name, service);
  const existing = composeToJS(parseComposeDoc(composeContent))?.services;
  refuseVarPartClash(existing, name);
  const referenced = referencedVars(composeContent);

  // .env: variables are only ever added, and never ones the stack already uses, so this
  // never changes what another service reads. Only a TAG_ variable that nothing references
  // and that holds exactly the text we would write is reused (e.g. left over from a removed
  // service). An existing secret variable is always refused with the same message, so the
  // preview never tells whether a guessed value matches.
  let env = envContent ?? '';
  let envChanged = false;
  const envLines = [];
  for (const v of vars) {
    const users = referenced.get(v.name);
    if (users) {
      throw new Error(`${v.name} is already used by ${users.join(', ')} in this stack; nothing was written. Choose another service name`);
    }
    const text = envFileValue(v.name, v.value); // refuses values .env cannot hold
    const current = envContent == null ? null : rawEnvValue(envContent, v.name);
    const reused = current !== null;
    if (reused && (v.secret || !sameEnvText(current, v.value, text))) {
      throw new Error(v.secret
        ? `${v.name} is already set in .env; nothing was written. Rename the service or remove ${v.name} from .env by hand`
        : `${v.name} is already set in .env to a different value; nothing was written. Rename the service or remove ${v.name} from .env by hand`);
    }
    if (!reused) {
      env = updateEnvVar(env, v.name, v.value);
      envChanged = true;
    }
    envLines.push({ name: v.name, line: `${v.name}=${v.secret ? MASK : text}`, secret: v.secret, reused });
  }

  // Written by the same YAML 1.1 writer as the compose file (`restart: "no"` stays quoted).
  const block = insertService('services:\n', name, service);
  return { compose, env: envChanged ? env : null, block, envLines };
}

// True when the definition stores anything in .env (so the route reads it).
function needsEnvFile(def) {
  return def.tag !== undefined || envRows(def.environment).some((r) => r.secret);
}

module.exports = {
  MASK, MIDDLEWARES, tagVarName, secretVarName, validateAddService, traefikLabels, planAddService, needsEnvFile,
  referencedVars, rawEnvValue, sameEnvText,
};
