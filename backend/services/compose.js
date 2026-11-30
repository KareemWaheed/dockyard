const yaml = require('js-yaml');

function detectMode(imageLine) {
  return /\$\{[^}]+\}/.test(imageLine) ? 'env' : 'compose';
}

// ${VAR}, ${VAR:-default}, ${VAR-default}, ${VAR:?err}, ${VAR?err}, ${VAR:+alt}, ${VAR+alt}
const VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-?+][^}]*)?\}/g;

function extractVarName(imageLine) {
  // Extract all ${VAR} references, return the last one's name (typically the tag variable)
  const matches = [...String(imageLine).matchAll(VAR_REF_RE)];
  if (!matches.length) return null;
  return matches[matches.length - 1][1];
}

// The variable name when the whole value is a single ${VAR...} reference, else null.
const SOLE_VAR_REF_RE = new RegExp(`^${VAR_REF_RE.source}$`);
function soleVarRef(value) {
  const m = SOLE_VAR_REF_RE.exec(String(value).trim());
  return m ? m[1] : null;
}

function parseEnvFile(content) {
  const vars = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx > -1) vars[trimmed.slice(0, idx)] = trimmed.slice(idx + 1);
  }
  return vars;
}

function stringifyEnvFile(vars) {
  return Object.entries(vars).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
}

function updateImageInCompose(composeContent, serviceName, newTag) {
  // Replace the tag in the image line for the given service
  // Works for literal image lines: replaces everything after the last colon
  const doc = yaml.load(composeContent);
  const service = doc.services?.[serviceName];
  if (!service) throw new Error(`Service ${serviceName} not found in compose file`);

  const currentImage = service.image;
  const colonIdx = currentImage.lastIndexOf(':');
  if (colonIdx === -1) throw new Error(`Cannot parse image line: ${currentImage}`);
  service.image = currentImage.slice(0, colonIdx + 1) + newTag;
  return yaml.dump(doc, { lineWidth: -1, quotingType: '"' });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function updateEnvVar(envContent, varName, newValue) {
  const re = new RegExp(`^(${escapeRegExp(varName)}=).*$`, 'm');
  if (re.test(envContent)) {
    // A replacer function (not a "$1..." replacement pattern) so `$$`, `$'`,
    // `$&`, etc. in newValue are never interpreted as special substitutions.
    return envContent.replace(re, (_match, prefix) => prefix + newValue);
  }
  // Variable not present — append it
  const trailing = envContent.endsWith('\n') ? '' : '\n';
  return envContent + trailing + `${varName}=${newValue}\n`;
}

function addEnvVarToCompose(composeContent, serviceName, key, value) {
  const doc = yaml.load(composeContent);
  const service = doc.services?.[serviceName];
  if (!service) throw new Error(`Service ${serviceName} not found`);
  if (!service.environment) service.environment = [];
  if (Array.isArray(service.environment)) {
    // Remove existing entry if present
    service.environment = service.environment.filter(e => !e.startsWith(`${key}=`));
    service.environment.push(`${key}=${value}`);
  } else {
    service.environment[key] = value;
  }
  return yaml.dump(doc, { lineWidth: -1 });
}

function labelsToObject(labels) {
  if (!labels) return {};
  if (Array.isArray(labels)) {
    return labels.reduce((acc, entry) => {
      if (typeof entry !== 'string') return acc;
      const idx = entry.indexOf('=');
      if (idx === -1) acc[entry] = 'true';
      else acc[entry.slice(0, idx)] = entry.slice(idx + 1);
      return acc;
    }, {});
  }
  return { ...labels };
}

function mergeLabelsLikeOriginal(originalLabels, nextLabels) {
  if (Array.isArray(originalLabels)) {
    return Object.entries(nextLabels).map(([key, value]) => `${key}=${value}`);
  }
  return nextLabels;
}

function getServiceLabel(composeContent, serviceName, labelKey) {
  const doc = yaml.load(composeContent);
  const service = doc.services?.[serviceName];
  if (!service) throw new Error(`Service ${serviceName} not found`);
  const labels = labelsToObject(service.labels);
  return labels[labelKey] ?? null;
}

function setManagedLabelInCompose(composeContent, serviceName, enabled) {
  const doc = yaml.load(composeContent);
  const service = doc.services?.[serviceName];
  if (!service) throw new Error(`Service ${serviceName} not found`);

  const currentLabels = labelsToObject(service.labels);
  if (enabled) currentLabels['com.dockyard.managed'] = 'true';
  else delete currentLabels['com.dockyard.managed'];

  if (Object.keys(currentLabels).length === 0) delete service.labels;
  else service.labels = mergeLabelsLikeOriginal(service.labels, currentLabels);

  return yaml.dump(doc, { lineWidth: -1, quotingType: '"' });
}

function appendService(composeContent, serviceDef) {
  const doc = yaml.load(composeContent);
  if (!doc.services) doc.services = {};
  doc.services[serviceDef.name] = buildServiceObject(serviceDef);
  return yaml.dump(doc, { lineWidth: -1, quotingType: '"' });
}

function buildServiceObject(def) {
  const svc = {
    container_name: def.name,
    image: def.image,
    restart: def.restart || 'always',
    labels: { 'com.dockyard.managed': 'true' },
  };
  if (def.ports?.length) svc.ports = def.ports;
  if (def.environment && Object.keys(def.environment).length) {
    svc.environment = Object.entries(def.environment).map(([k, v]) => `${k}=${v}`);
  }
  return svc;
}

function buildServiceBlock(def) {
  const obj = { [def.name]: buildServiceObject(def) };
  // Wrap in a services key for the test assertion check
  const doc = { services: obj };
  return yaml.dump(doc, { lineWidth: -1, quotingType: '"' });
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Returns an error message, or null when every change is safe to write.
function validateEnvChanges(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return 'changes must contain at least one { key, value }';
  for (const c of changes) {
    if (!c || typeof c.key !== 'string' || !ENV_KEY_RE.test(c.key)) return `Invalid key: ${c && c.key}`;
    if (typeof c.value !== 'string') return `Value for ${c.key} must be a string`;
    if (/[\r\n]/.test(c.value)) return `Value for ${c.key} must not contain a newline`;
  }
  return null;
}

// Applies each change to the compose file or .env, matching the single-key
// behavior of update-env: keys whose compose entry references ${…} live in .env.
function applyEnvChanges(composeContent, envContent, serviceName, changes) {
  const service = yaml.load(composeContent).services?.[serviceName];
  if (!service) throw new Error(`Service ${serviceName} not found`);
  let compose = composeContent;
  let envOut = envContent;
  let composeChanged = false;
  let envChanged = false;
  for (const { key, value } of changes) {
    let current;
    if (Array.isArray(service.environment)) {
      const entry = service.environment.find((e) => typeof e === 'string' && e.startsWith(`${key}=`));
      current = entry?.slice(key.length + 1);
    } else {
      current = service.environment?.[key];
    }
    if (typeof current === 'string' && current.includes('${')) {
      // KEY=${OTHER} is fed by OTHER in .env, so that is the variable to write.
      const ref = soleVarRef(current);
      if (!ref) throw new Error(`${key} is built from several values (${current}); edit the .env variables it references instead`);
      envOut = updateEnvVar(envOut, ref, value);
      envChanged = true;
    } else {
      compose = addEnvVarToCompose(compose, serviceName, key, value);
      composeChanged = true;
    }
  }
  return { compose: composeChanged ? compose : null, env: envChanged ? envOut : null };
}

module.exports = {
  detectMode,
  extractVarName,
  parseEnvFile,
  stringifyEnvFile,
  updateImageInCompose,
  updateEnvVar,
  escapeRegExp,
  addEnvVarToCompose,
  getServiceLabel,
  setManagedLabelInCompose,
  appendService,
  buildServiceBlock,
  validateEnvChanges,
  applyEnvChanges,
};
