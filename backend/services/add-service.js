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

// Names Compose fills from the environment / .env: `- VAR` in a list, `VAR:` with no value in a map.
function bareNames(collection) {
  if (Array.isArray(collection)) return collection.filter((e) => typeof e === 'string' && !e.includes('=')).map((e) => e.trim());
  if (collection && typeof collection === 'object') return Object.entries(collection).filter(([, v]) => v == null).map(([k]) => k);
  return [];
}

// The compose files that share the stack's .env: the stack's own (first) and every other one
// in the same directory, as { path, content }, parsed once.
function parseFiles(files) {
  return files.map((f) => ({ ...f, doc: composeToJS(parseComposeDoc(f.content)) || {} }));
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

// The .env names a service owns: TAG_<P> and <P>_<anything>. Two services must not be able
// to produce the same name: `my-app` / `my_app` / `MY.APP` share a prefix, `my` + key
// APP_PASSWORD gives MY_APP_PASSWORD like `my-app` + PASSWORD, and a service named `tag`
// owns TAG_<anything>.
function namespacesOverlap(a, b) {
  return a === b || a.startsWith(`${b}_`) || b.startsWith(`${a}_`) || `TAG_${a}`.startsWith(`${b}_`) || `TAG_${b}`.startsWith(`${a}_`);
}
function refuseVarPartClash(files, name) {
  const mine = varPart(name);
  files.forEach((file, i) => {
    for (const [other] of servicesOf(file)) {
      if ((i === 0 && other === name) || !namespacesOverlap(mine, varPart(other))) continue;
      throw new Error(`Service ${name} could use the same .env variable names as ${who(file, other, i === 0)} (${mine}_... and ${varPart(other)}_...); choose another name`);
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
function planAddService(composeContent, envContent, def, { composeDir = '/stack', siblings = [] } = {}) {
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
  const files = parseFiles([{ path: 'this stack', content: composeContent }, ...siblings]);
  if (vars.length) refuseVarPartClash(files, name);
  const referenced = referencedVars(files);
  const loaders = envFileUsers(files, composeDir);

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
      // env_file hands every .env variable to that service as container environment.
      if (loaders.length) {
        throw new Error(`${loaders.join(', ')} ${loaders.length > 1 ? 'load' : 'loads'} .env through env_file, so a new .env variable (${v.name}) would reach ${loaders.length > 1 ? 'them' : 'it'} too; nothing was written. Keep the values inline, or point that env_file at another file`);
      }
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
