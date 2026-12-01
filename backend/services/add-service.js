const {
  insertService, parseComposeDoc, composeToJS, labelsToObject,
  escapeComposeDollars, envFileValue, updateEnvVar, varRefNames,
} = require('./compose');
const path = require('path').posix;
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
    const rawHosts = traefik.hosts;
    if (!(typeof rawHosts === 'string' || (Array.isArray(rawHosts) && rawHosts.every((h) => typeof h === 'string')))) {
      return 'Traefik: hosts must be a comma-separated string or a list of strings';
    }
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
// stack, or of a compose file in the same directory, already declares through its labels.
function refuseRouterInUse(files, router) {
  files.forEach((file, i) => {
    for (const [svcName, svc] of servicesOf(file)) {
      const labels = labelsToObject(svc && svc.labels);
      const used = Object.keys(labels).some((k) => k.startsWith(`traefik.http.routers.${router}.`) || k.startsWith(`traefik.http.services.${router}.`));
      if (used) throw new Error(`Traefik router ${router} is already used by ${who(file, svcName, i === 0)}${i === 0 ? ' in this stack' : ''}`);
    }
  });
}

// The compose files of the host's other stacks ({ path, content }): a service there that declares
// the router through its labels claims it too, even while it has no container (never started,
// brought down, or its start timed out). Returns { skipped: [{ path, reason }] }: files not parsed.
function refuseRouterInOtherStacks(files, router) {
  const skipped = [];
  for (const f of files) {
    let parsed;
    try {
      // Any file on the host lands here: aliases are bounded (MAX_ALIASES).
      parsed = { ...f, doc: parseComposeDoc(f.content).toJS({ maxAliasCount: MAX_ALIASES }) || {} };
    } catch (err) {
      skipped.push({ path: f.path, reason: /Excessive alias count/i.test(err.message) ? 'too many YAML aliases' : 'invalid YAML' });
      continue;
    }
    for (const [svcName, svc] of servicesOf(parsed)) {
      const labels = labelsToObject(svc && svc.labels);
      if (Object.keys(labels).some((k) => k.startsWith(`traefik.http.routers.${router}.`) || k.startsWith(`traefik.http.services.${router}.`))) {
        throw new Error(`Traefik router ${router} is already used by ${who(parsed, svcName, false)}. Choose another service name.`);
      }
    }
  }
  return { skipped };
}

// Every string in a parsed compose value, nested or not.
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));
  return out;
}

// Names Compose fills from the environment / .env: `- VAR` in a list, `VAR:` with no value in a map.
function bareNames(collection) {
  if (Array.isArray(collection)) return collection.filter((e) => typeof e === 'string' && !e.includes('=')).map((e) => e.trim());
  if (collection && typeof collection === 'object') return Object.entries(collection).filter(([, v]) => v == null).map(([k]) => k);
  return [];
}

// Alias expansions allowed in a file Dockyard did not choose to edit (another stack's, or one
// sharing the .env): enough for real stacks (yaml counts uses x each anchor's own aliases), but
// a "billion laughs" file throws instead of stalling the backend.
const MAX_ALIASES = 10000;

// The compose files that share the stack's .env: the stack's own (first) and every other one
// in the same directory, as { path, content }, parsed once.
function parseFiles(files) {
  return files.map((f, i) => {
    if (i === 0) return { ...f, doc: composeToJS(parseComposeDoc(f.content)) || {} };
    try {
      return { ...f, doc: parseComposeDoc(f.content).toJS({ maxAliasCount: MAX_ALIASES }) || {} };
    } catch (err) {
      const why = /Excessive alias count/i.test(err.message) ? 'it has too many YAML aliases' : err.message;
      throw new Error(`Cannot parse ${f.path}, which shares this stack's .env, so nothing was written: ${why}`);
    }
  });
}
function servicesOf(file) {
  const services = file.doc.services;
  return services && typeof services === 'object' ? Object.entries(services) : [];
}
function who(file, svcName, own) {
  return own ? `service ${svcName}` : `service ${svcName} of ${file.path}`;
}

// The variables the stack already reads, and who reads them: `${VAR}`, `${VAR:-x}`, `$VAR`...
// anywhere, plus bare environment and build.args entries (filled from .env).
// Map of name -> ['service web', ...].
function referencedVars(files) {
  const found = new Map();
  const add = (varName, reader) => {
    const list = found.get(varName) || [];
    if (!list.includes(reader)) list.push(reader);
    found.set(varName, list);
  };
  files.forEach((file, i) => {
    for (const [section, value] of Object.entries(file.doc)) {
      const entries = section === 'services' && value && typeof value === 'object' ? Object.entries(value) : [[null, value]];
      for (const [svcName, svc] of entries) {
        const reader = svcName === null ? `the ${section} section${i ? ` of ${file.path}` : ''}` : who(file, svcName, i === 0);
        for (const str of strings(svc)) varRefNames(str).forEach((n) => add(n, reader));
        if (svcName === null || !svc || typeof svc !== 'object') continue;
        bareNames(svc.environment).forEach((n) => add(n, reader));
        if (svc.build && typeof svc.build === 'object') bareNames(svc.build.args).forEach((n) => add(n, reader));
      }
    }
  });
  return found;
}

// Services that load the stack's .env whole through env_file (string, list, or { path }).
function envFileUsers(files, composeDir) {
  const stackEnv = path.join(composeDir, '.env');
  const users = [];
  files.forEach((file, i) => {
    for (const [svcName, svc] of servicesOf(file)) {
      const ef = svc && svc.env_file;
      const list = Array.isArray(ef) ? ef : ef == null ? [] : [ef];
      const paths = list.map((e) => (e && typeof e === 'object' ? e.path : e)).filter((e) => typeof e === 'string');
      // A path built from variables (`${ENV_DIR}/.env`) may well be the stack's .env: counted as one.
      if (paths.some((p) => varRefNames(p).length || path.resolve(composeDir, p) === stackEnv)) users.push(who(file, svcName, i === 0));
    }
  });
  return users;
}

// Every other service owns the .env names TAG_<P> and <P>_<anything> (<P> its prefix), whether
// it uses them yet or not. A variable this request writes must not fall in one: `my_app`'s
// TAG_MY_APP is `my-app`'s, `my` + key APP_PASSWORD gives `my-app`'s MY_APP_PASSWORD, and
// `backend-worker` + PASSWORD gives BACKEND_WORKER_PASSWORD, which `backend` owns. A tag-only
// `backend-worker` (TAG_BACKEND_WORKER) next to `backend` is fine.
function refuseVarPartClash(files, name, varNames) {
  files.forEach((file, i) => {
    for (const [other] of servicesOf(file)) {
      if (i === 0 && other === name) continue;
      const theirs = varPart(other);
      const clash = varNames.find((v) => v === `TAG_${theirs}` || v.startsWith(`${theirs}_`));
      if (clash) throw new Error(`${clash} could also be a variable of ${who(file, other, i === 0)} (it owns TAG_${theirs} and ${theirs}_...); nothing was written. Choose another service name or key`);
    }
  });
}

// The text after `NAME=` on the last line that sets it (what Compose uses), or null.
// Lines Compose's .env reader takes as setting `varName`: `NAME=v`, `export NAME=v`,
// `NAME = v`, and the YAML-like `NAME: v`. Variable names here are [A-Z0-9_] only.
function rawEnvValue(envContent, varName) {
  const re = new RegExp(`^[ \t]*(?:export[ \t]+)?${varName}[ \t]*(?:=|:(?=[ \t]|$))[ \t]*(.*)$`, 'gm');
  const matches = [...envContent.matchAll(re)];
  if (!matches.length) return null;
  return matches[matches.length - 1][1].trimEnd();
}

// Reuse only text that Compose reads exactly as `value`: what we would write, or the value
// single-quoted (read literally). `X=a$B` unquoted is substituted, so it does not match `a$B`.
function sameEnvText(raw, value, text) {
  return raw === text || raw === `'${value}'`;
}

// Plans adding `def` (already validated) to the stack.
// envContent: the stack's .env text, or null when it does not exist (only read when needed).
// opts.composeDir: the stack's directory (where its .env is); opts.siblings: the other compose
// files in that directory ([{ path, content }]), which read the same .env.
// Returns { compose, env, block, envLines }: env is null when the .env is not changed;
// envLines are the .env lines for the preview, secret values masked.
function planAddService(composeContent, envContent, def, { composeDir = '/stack', siblings = [], envBlocked = null } = {}) {
  const { name } = def;
  const files = parseFiles([{ path: 'this stack', content: composeContent }, ...siblings]);
  const loaders = envFileUsers(files, composeDir);
  // Why the stack's .env cannot take new variables (null when it can): a service loads it whole
  // through env_file (every new variable would reach it), or the caller could not confirm it is
  // the .env the stack reads (opts.envBlocked).
  const blocked = envBlocked || (loaders.length
    ? `${loaders.join(', ')} ${loaders.length > 1 ? 'load' : 'loads'} it through env_file, so every new .env variable would reach ${loaders.length > 1 ? 'them' : 'it'} too`
    : null);
  const secretKeys = envRows(def.environment).filter((r) => r.secret).map((r) => r.key);
  if (blocked && secretKeys.length) {
    throw new Error(`This stack's .env cannot hold secrets safely: ${blocked}; nothing was written. Keep ${secretKeys.join(', ')} inline (turn "secret" off), or add ${secretKeys.length > 1 ? 'them' : 'it'} by hand`);
  }

  const vars = []; // { name, value, secret }
  const notes = [];
  let image = def.image;
  if (def.tag !== undefined && blocked) {
    // Without a usable .env the tag goes in the compose file; Update Tag then edits it there.
    image = `${def.image}:${def.tag}`;
    notes.push(`The tag is written inline (image: ${image}) because ${blocked}.`);
  } else if (def.tag !== undefined) {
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
    refuseRouterInUse(files, name);
    labels.push(...traefikLabels(name, def.traefik));
  }

  const service = { container_name: name, image, restart: def.restart || 'always', labels };
  // image and ports are written as given: a `$` there can only be meant as a variable
  // reference (e.g. ${REGISTRY}/app), since a literal `$` is not valid in either.
  if (def.ports?.length) service.ports = def.ports.map((p) => p.trim());
  if (environment.length) service.environment = environment;

  const compose = insertService(composeContent, name, service);
  if (vars.length) refuseVarPartClash(files, name, vars.map((v) => v.name));
  const referenced = referencedVars(files);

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
  return { compose, env: envChanged ? env : null, block, envLines, note: notes.length ? notes.join(' ') : null };
}

// True when the definition stores anything in .env (so the route reads it).
function needsEnvFile(def) {
  return def.tag !== undefined || envRows(def.environment).some((r) => r.secret);
}

module.exports = {
  MASK, MIDDLEWARES, tagVarName, secretVarName, validateAddService, traefikLabels, planAddService, needsEnvFile, envRows,
  referencedVars, rawEnvValue, sameEnvText, refuseRouterInOtherStacks,
};
