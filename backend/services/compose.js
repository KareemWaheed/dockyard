const yaml = require('js-yaml');
const YAML = require('yaml');
const { isDeepStrictEqual } = require('util');

// 'env' when the tag is a variable (the .env file holds it), else 'compose' (the tag is
// literal text in the compose file, even if the registry or name use variables).
function detectMode(imageLine) {
  return extractTagVarName(imageLine) ? 'env' : 'compose';
}

// ${VAR}, ${VAR:-default}, ${VAR-default}, ${VAR:?err}, ${VAR?err}, ${VAR:+alt}, ${VAR+alt}
const VAR_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-?+][^}]*)?\}/g;

function extractVarName(imageLine) {
  // Extract all ${VAR} references, return the last one's name (typically the tag variable)
  const matches = [...String(imageLine).matchAll(VAR_REF_RE)];
  if (!matches.length) return null;
  return matches[matches.length - 1][1];
}

// The variable that holds the image tag: the image must end with `:${VAR}` or a
// modifier form like `:${VAR:-default}` (the default may itself contain ':' or ${...}).
// null when the tag is literal, e.g. `${REGISTRY}/app:1.2`, or there is no tag.
function extractTagVarName(imageLine) {
  const s = String(imageLine);
  if (!s.endsWith('}')) return null;
  let depth = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    if (s[i] === '}') depth++;
    else if (s[i] === '{' && --depth === 0) {
      if (s[i - 1] !== '$' || s[i - 2] !== ':') return null;
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-?+][\s\S]*)?\}$/.exec(s.slice(i - 1));
      return m ? m[1] : null;
    }
  }
  return null;
}

// Index of the ':' before a literal tag, or -1: the last ':' must come after the last '/'
// (else it is a registry port) and the tag must not contain a variable reference.
// Digest-pinned images (`name@sha256:...`) have no tag to replace: -1.
function literalTagColon(imageLine) {
  const image = String(imageLine);
  if (image.includes('@')) return -1;
  const idx = image.lastIndexOf(':');
  if (idx === -1 || idx < image.lastIndexOf('/')) return -1;
  const tag = image.slice(idx + 1);
  return tag && !/[${}]/.test(tag) ? idx : -1;
}

// The variable name when the whole value is a single ${VAR...} or $VAR reference, else null.
const SOLE_VAR_REF_RE = new RegExp(`^${VAR_REF_RE.source}$`);
const SOLE_BARE_VAR_RE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
function soleVarRef(value) {
  const v = String(value).trim();
  const m = SOLE_VAR_REF_RE.exec(v) || SOLE_BARE_VAR_RE.exec(v);
  return m ? m[1] : null;
}

// Names of the variables Compose substitutes into a compose-file value: ${NAME...} and
// $NAME (also inside a ${A:-${B}} default). `$$` is a literal `$`, not a reference.
function varRefNames(value) {
  const s = String(value);
  const names = [];
  for (let i = s.indexOf('$'); i !== -1; i = s.indexOf('$', i)) {
    if (s[i + 1] === '$') { i += 2; continue; }
    if (s[i + 1] === '{') {
      let depth = 0;
      let end = i + 1;
      for (; end < s.length; end++) {
        if (s[end] === '{') depth++;
        else if (s[end] === '}' && --depth === 0) break;
      }
      const inner = s.slice(i + 2, end);
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(inner);
      if (name) names.push(name[0], ...varRefNames(inner.slice(name[0].length)));
      i = end + 1;
      continue;
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i + 1));
    if (name) names.push(name[0]);
    i += 1 + (name ? name[0].length : 0);
  }
  return names;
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

// Compose edits go through the `yaml` Document API so comments, anchors and
// aliases survive. A changed scalar is spliced into the original text, so the
// rest of the file stays byte-for-byte the same; structural changes (adding or
// removing an entry) re-serialise the document, keeping comments and anchors.
//
// Docker Compose reads YAML with go-yaml, which keeps YAML 1.1 meanings: `0440` is octal
// (288), `yes`/`on` are booleans. Parsing as YAML 1.2 would read `mode: 0440` as 440 and
// write it back that way. go-yaml has no 1.1 sexagesimal numbers though (`- 8080:80` stays
// a string), so those tags are left out: the `yaml` package would otherwise rewrite
// `1:20` as `01:20`.
//
// Numbers, booleans, nulls and dates read from the file are written back with their own
// text when it still means the same value: re-formatting them could change what Compose
// reads (`12345678901234567890` -> `12345678901234567000`, a timestamp -> ISO form,
// `1e400` -> `.inf`), and the read-back check below compares parsed values, which would
// not notice that precision loss.
function sameScalarValue(a, b) {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return Object.is(a, b);
}
function keepSourceText(tag, allTags) {
  if (!tag.test || !tag.stringify || tag.tag === 'tag:yaml.org,2002:str') return tag;
  return {
    ...tag,
    stringify(item, ctx, onComment, onChompKeep) {
      const src = item.source;
      // The tag that parsed the text may differ from the one picked to write it (float vs .inf).
      for (const t of typeof src === 'string' ? allTags : []) {
        if (!t.test || t.tag !== tag.tag || !t.test.test(src)) continue;
        let parsed;
        try { parsed = t.resolve(src, () => {}, ctx.options || {}); } catch { parsed = undefined; }
        if (YAML.isScalar(parsed)) parsed = parsed.value; // some float tags return a node
        if (sameScalarValue(parsed, item.value)) return src;
      }
      return tag.stringify(item, ctx, onComment, onChompKeep);
    },
  };
}
const YAML_OPTIONS = {
  version: '1.1',
  customTags: (tags) => {
    const kept = tags.filter((t) => t.format !== 'TIME');
    return kept.map((t) => keepSourceText(t, kept));
  },
};

function parseComposeDoc(content) {
  const doc = YAML.parseDocument(content, YAML_OPTIONS);
  if (doc.errors.length) throw new Error(`Cannot parse compose file: ${doc.errors[0].message}`);
  return doc;
}

function composeToJS(doc) {
  return doc.toJS({ maxAliasCount: -1 });
}

// Last check before anything is written: the new text, read back, must hold exactly the
// edited document. Anything else (a number, boolean or date changing meaning when written
// back) is refused rather than deployed.
function checkedOutput(doc, out) {
  const again = YAML.parseDocument(out, YAML_OPTIONS);
  if (again.errors.length || !isDeepStrictEqual(composeToJS(again), composeToJS(doc))) {
    throw new Error('Rewriting the compose file would change other settings too; nothing was written. Make this change by hand.');
  }
  return out;
}

function stringifyComposeDoc(doc, original) {
  let out = doc.toString({
    lineWidth: 0,
    // Keep the file's own style for `key:\n- item` vs `key:\n  - item` and `[ a ]` vs `[a]`.
    indentSeq: !/^( *)[^\s#-][^\n]*:[ \t]*(#[^\n]*)?\r?\n\1- /m.test(original),
    flowCollectionPadding: /:[ \t]*[[{] /.test(original),
  });
  // Keep Windows line endings and a byte order mark when the file had them.
  if (original.includes('\r\n')) out = out.replace(/\r?\n/g, '\r\n');
  if (original.startsWith('\uFEFF') && !out.startsWith('\uFEFF')) out = `\uFEFF${out}`;
  return checkedOutput(doc, out);
}

// Under YAML 1.1 a merge key `<<` is parsed as a special key (a Symbol), so look for it
// by its source text rather than with map.has('<<').
function isMergeKey(key) {
  return YAML.isScalar(key) && (key.value === '<<' || (typeof key.value === 'symbol' && key.value.description === '<<'));
}

// The maps a `<<` in `map` merges in: `<<: *a`, `<<: [*a, *b]` or an inline map, and
// what those maps merge in themselves.
function mergeSources(doc, map, seen = new Set()) {
  const sources = [];
  for (const pair of map.items) {
    if (!isMergeKey(pair.key)) continue;
    const values = YAML.isSeq(pair.value) ? pair.value.items : [pair.value];
    for (const value of values) {
      const source = YAML.isAlias(value) ? value.resolve(doc) : value;
      if (!YAML.isMap(source) || seen.has(source)) continue;
      seen.add(source);
      sources.push(source, ...mergeSources(doc, source, seen));
    }
  }
  return sources;
}

// True when `key` reaches `map` through a `<<` merge.
function inheritsKey(doc, map, key) {
  return mergeSources(doc, map).some((source) => source.has(key));
}

// A node carrying an anchor that an alias elsewhere points at is shared: editing it
// would change every place that uses the alias (or merges it in with `<<`) too.
function refuseShared(doc, node, what) {
  if (!node || !node.anchor) return;
  let shared = false;
  YAML.visit(doc, {
    Alias(_key, alias) {
      if (alias.source === node.anchor && alias.resolve(doc) === node) {
        shared = true;
        return YAML.visit.BREAK;
      }
      return undefined;
    },
  });
  if (shared) throw new Error(`${what} is shared through anchor &${node.anchor} with other services; edit it by hand`);
}

function getServiceNode(doc, serviceName) {
  const service = doc.getIn(['services', serviceName], true);
  if (YAML.isAlias(service)) throw new Error(`Service ${serviceName} is a YAML alias; edit the anchored definition instead`);
  if (!YAML.isMap(service)) throw new Error(`Service ${serviceName} not found in compose file`);
  refuseShared(doc, service, `Service ${serviceName}`);
  return service;
}

// The service's own `key` node; refuses aliases, shared anchors and keys that would
// shadow the same key inherited through a `<<` merge.
function getOwnCollection(doc, service, serviceName, key) {
  let node = service.get(key, true);
  if (YAML.isScalar(node) && node.value == null) node = null; // `key:` with no value
  if (YAML.isAlias(node)) throw new Error(`${key} of ${serviceName} is a YAML alias; edit the anchored definition instead`);
  if (node == null && inheritsKey(doc, service, key)) {
    throw new Error(`${serviceName} inherits ${key} through '<<'; edit it by hand`);
  }
  refuseShared(doc, node, `${key} of ${serviceName}`);
  return node;
}

// A list entry that is an alias (`- *x`) pointing at this key's entry cannot be edited in place.
function refuseAliasedItem(doc, seq, isKeyValue, what) {
  for (const item of seq.items) {
    if (!YAML.isAlias(item)) continue;
    const target = item.resolve(doc);
    if (YAML.isScalar(target) && typeof target.value === 'string' && isKeyValue(target.value)) {
      throw new Error(`${what} is an alias or inherited through '<<'; edit the anchored definition instead`);
    }
  }
}

// A map entry that is an alias, or that the map also inherits through '<<', cannot be
// edited without shadowing or unmasking the anchored definition. Other keys of a map
// with a '<<' are the map's own and can be edited.
function refuseAliasedOrMerged(doc, map, key, what) {
  if (YAML.isAlias(map.get(key, true)) || inheritsKey(doc, map, key)) {
    throw new Error(`${what} is an alias or inherited through '<<'; edit the anchored definition instead`);
  }
}

function plainScalarSafe(value, inFlow) {
  try {
    if (/[\r\n]/.test(value)) return false;
    // A string under both YAML 1.1 (Compose) and 1.2 rules, e.g. not `yes`, `0755` or `0o17`.
    for (const opts of [YAML_OPTIONS, {}]) {
      if (YAML.parse(`k: ${value}`, opts)?.k !== value) return false;
      if (inFlow && YAML.parse(`[${value}]`, opts)?.[0] !== value) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// Replace one string scalar, keeping its quoting style and every other byte of the file.
function replaceScalar(content, doc, node, value, inFlow) {
  let text = null;
  if (node.value != null && node.range && node.range[1] > node.range[0]) {
    if (node.type === 'QUOTE_DOUBLE') text = JSON.stringify(value);
    else if (node.type === 'QUOTE_SINGLE') text = `'${value.replace(/'/g, "''")}'`;
    else if (node.type === 'PLAIN') text = plainScalarSafe(value, inFlow) ? value : JSON.stringify(value);
  }
  node.value = value;
  if (text === null) return stringifyComposeDoc(doc, content);
  return checkedOutput(doc, content.slice(0, node.range[0]) + text + content.slice(node.range[1]));
}

// A service as Compose sees it (plain JS, aliases and merges resolved), for reading only.
function resolvedService(doc, serviceName) {
  const service = composeToJS(doc)?.services?.[serviceName];
  if (service == null || typeof service !== 'object') throw new Error(`Service ${serviceName} not found in compose file`);
  return service;
}

// The image a service runs, read with the same parser the edits use: aliases and `<<`
// merges resolved. null when the service has none.
function getServiceImage(composeContent, serviceName) {
  const image = resolvedService(parseComposeDoc(composeContent), serviceName).image;
  return image == null ? null : String(image);
}

// The service's own image node, refused when it is an alias or an anchor other services use:
// a new tag (in the compose file or in the .env variable it names) would then be meant for
// one service but reach the others too.
function ownImageNode(doc, serviceName) {
  const service = getServiceNode(doc, serviceName);
  const node = service.get('image', true);
  if (YAML.isAlias(node)) throw new Error(`image of ${serviceName} is a YAML alias; edit the anchored definition instead`);
  refuseShared(doc, node, `image of ${serviceName}`);
  return { service, node };
}

// For update-tag when the tag lives in .env: the same alias / shared-anchor refusals as an
// edit of the image line itself.
function assertImageTagEditable(composeContent, serviceName) {
  ownImageNode(parseComposeDoc(composeContent), serviceName);
}

function updateImageInCompose(composeContent, serviceName, newTag) {
  // Replace the tag in the image line for the given service
  // Works for literal image lines: replaces everything after the last colon.
  // No `$` escaping here: the kept prefix may hold intended references (${REGISTRY}/app)
  // and the route only accepts tags made of [A-Za-z0-9_.-].
  const doc = parseComposeDoc(composeContent);
  const { service, node } = ownImageNode(doc, serviceName);
  if (node == null && inheritsKey(doc, service, 'image')) throw new Error(`image of ${serviceName} is inherited through '<<'; edit it by hand`);
  const currentImage = YAML.isScalar(node) ? node.value : undefined;
  if (typeof currentImage !== 'string') throw new Error(`Cannot parse image line: ${currentImage}`);
  const colonIdx = literalTagColon(currentImage);
  if (colonIdx === -1) throw new Error(`Cannot find a tag to replace in image ${currentImage}; edit it by hand`);
  return replaceScalar(composeContent, doc, node, currentImage.slice(0, colonIdx + 1) + newTag, service.flow);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Compose substitutes `$` in a compose file; `$$` stands for a literal `$`. Values typed
// in Dockyard are literal, so their `$` is doubled before it goes into the compose file.
function escapeComposeDollars(value) {
  return String(value).replace(/\$/g, () => '$$');
}

// The lines of a .env that set `name`: `NAME=v`, `export NAME=v`, `NAME = v`.
// Group 1 is everything up to the value.
function envAssignmentRe(name) {
  return new RegExp(`^([ \\t]*(?:export[ \\t]+)?${escapeRegExp(name)}[ \\t]*=[ \\t]*).*$`, 'gm');
}

// A value as Compose's .env reader (compose v2) takes it literally. Plain values stay
// unquoted. Anything else (spaces, `#`, `$`, quotes...) is single-quoted, which Compose reads
// without substitution. A value with a single quote or a backslash cannot be written so that
// every Compose v2 version reads it back unchanged, so it is refused.
const ENV_PLAIN_RE = /^[A-Za-z0-9_./:@,+=%-]*$/;
function envFileValue(varName, value) {
  if (ENV_PLAIN_RE.test(value)) return value;
  if (/['\\]/.test(value)) {
    throw new Error(`The value for ${varName} contains a single quote or a backslash, which the .env file cannot hold reliably; edit ${varName} in the .env file by hand`);
  }
  return `'${value}'`;
}

// True when a .env value opens a quote that the same line does not close.
function opensMultilineValue(raw) {
  const quote = raw[0];
  if (quote !== "'" && quote !== '"') return false;
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === '\\') { i++; continue; }
    if (raw[i] === quote) return false;
  }
  return true;
}

// Writes `varName` into a .env. Compose uses the last assignment of a name, so that is the
// line updated; the variable is appended when the file does not set it yet.
function updateEnvVar(envContent, varName, newValue) {
  const text = envFileValue(varName, newValue);
  const matches = [...envContent.matchAll(envAssignmentRe(varName))];
  // A quoted value may continue on the next lines; replacing only its first line would
  // leave the rest behind as garbage, so such a variable is left to a human.
  if (matches.some((m) => opensMultilineValue(m[0].slice(m[1].length)))) {
    throw new Error(`${varName} spans several lines in .env; edit it by hand`);
  }
  if (matches.length) {
    const last = matches[matches.length - 1];
    return envContent.slice(0, last.index) + last[1] + text + envContent.slice(last.index + last[0].length);
  }
  const trailing = envContent === '' || envContent.endsWith('\n') ? '' : '\n';
  return `${envContent}${trailing}${varName}=${text}\n`;
}

// The value a .env gives `name` (the last assignment), without quotes or a trailing
// ` # comment`; null when the file does not set it.
function readEnvVar(envContent, name) {
  const matches = [...String(envContent ?? '').matchAll(envAssignmentRe(name))];
  if (!matches.length) return null;
  const last = matches[matches.length - 1];
  const raw = last[0].slice(last[1].length).trimEnd();
  // A quoted value, optionally followed by a comment: `TAG='1.2' # pinned` -> 1.2.
  const quoted = /^(['"])(.*?)\1(?:[ \t]+#.*)?$/.exec(raw);
  if (quoted) return quoted[2];
  return raw.split(/[ \t]#/)[0].trimEnd();
}

// `value` is literal (typed in Dockyard): its `$` is escaped as `$$` for the compose file.
function addEnvVarToCompose(composeContent, serviceName, key, literalValue) {
  const value = escapeComposeDollars(literalValue);
  const doc = parseComposeDoc(composeContent);
  const service = getServiceNode(doc, serviceName);
  const env = getOwnCollection(doc, service, serviceName, 'environment');
  if (env == null) {
    service.set('environment', doc.createNode([`${key}=${value}`]));
  } else if (YAML.isSeq(env)) {
    // `- KEY` (no `=`, the value comes from the shell) is the entry for KEY too.
    const isKeyValue = (v) => v === key || v.startsWith(`${key}=`);
    refuseAliasedItem(doc, env, isKeyValue, `${key} in environment of ${serviceName}`);
    const isKey = (item) => YAML.isScalar(item) && typeof item.value === 'string' && isKeyValue(item.value);
    const matches = env.items.filter(isKey);
    for (const m of matches) refuseShared(doc, m, `${key} in environment of ${serviceName}`);
    if (matches.length === 1) return replaceScalar(composeContent, doc, matches[0], `${key}=${value}`, env.flow);
    if (matches.length === 0) {
      env.add(doc.createNode(`${key}=${value}`));
    } else {
      // Duplicates: keep the first one's position, drop the rest.
      matches[0].value = `${key}=${value}`;
      env.items = env.items.filter((item) => !isKey(item) || item === matches[0]);
    }
  } else if (YAML.isMap(env)) {
    refuseAliasedOrMerged(doc, env, key, `${key} in environment of ${serviceName}`);
    const node = env.get(key, true);
    refuseShared(doc, node, `${key} in environment of ${serviceName}`);
    if (YAML.isScalar(node)) return replaceScalar(composeContent, doc, node, value, env.flow);
    env.set(key, value);
  } else {
    throw new Error(`environment of ${serviceName} is neither a list nor a map`);
  }
  return stringifyComposeDoc(doc, composeContent);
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

function getServiceLabel(composeContent, serviceName, labelKey) {
  const doc = yaml.load(composeContent);
  const service = doc.services?.[serviceName];
  if (!service) throw new Error(`Service ${serviceName} not found`);
  const labels = labelsToObject(service.labels);
  return labels[labelKey] ?? null;
}

function setManagedLabelInCompose(composeContent, serviceName, enabled) {
  const KEY = 'com.dockyard.managed';
  const doc = parseComposeDoc(composeContent);
  const service = getServiceNode(doc, serviceName);
  const labels = getOwnCollection(doc, service, serviceName, 'labels');

  if (labels == null) {
    if (!enabled) return composeContent;
    service.set('labels', doc.createNode({ [KEY]: 'true' }));
  } else if (YAML.isSeq(labels)) {
    const isKeyValue = (v) => v === KEY || v.startsWith(`${KEY}=`);
    refuseAliasedItem(doc, labels, isKeyValue, `${KEY} in labels of ${serviceName}`);
    const isKey = (item) => YAML.isScalar(item) && typeof item.value === 'string' && isKeyValue(item.value);
    const matches = labels.items.filter(isKey);
    for (const m of matches) refuseShared(doc, m, `${KEY} in labels of ${serviceName}`);
    if (enabled) {
      if (matches.length === 0) labels.add(doc.createNode(`${KEY}=true`));
      else if (matches.length === 1) {
        if (matches[0].value === `${KEY}=true`) return composeContent;
        return replaceScalar(composeContent, doc, matches[0], `${KEY}=true`, labels.flow);
      } else {
        // Duplicates: keep the first one's position as =true, drop the rest.
        matches[0].value = `${KEY}=true`;
        labels.items = labels.items.filter((item) => !isKey(item) || item === matches[0]);
      }
    } else {
      if (matches.length === 0) return composeContent;
      labels.items = labels.items.filter((item) => !isKey(item));
      if (labels.items.length === 0) service.delete('labels');
    }
  } else if (YAML.isMap(labels)) {
    refuseAliasedOrMerged(doc, labels, KEY, `${KEY} in labels of ${serviceName}`);
    refuseShared(doc, labels.get(KEY, true), `${KEY} in labels of ${serviceName}`);
    if (enabled) {
      const node = labels.get(KEY, true);
      if (YAML.isScalar(node) && String(node.value) === 'true') return composeContent;
      if (YAML.isScalar(node)) return replaceScalar(composeContent, doc, node, 'true', labels.flow);
      labels.set(KEY, 'true');
    } else {
      if (!labels.has(KEY)) return composeContent;
      labels.delete(KEY);
      if (labels.items.length === 0) service.delete('labels');
    }
  } else {
    throw new Error(`labels of ${serviceName} are neither a list nor a map`);
  }
  return stringifyComposeDoc(doc, composeContent);
}

function appendService(composeContent, serviceDef) {
  return insertService(composeContent, serviceDef.name, buildServiceObject(serviceDef));
}

// True when `map` has a key written as `text` (quoted or not), whatever type it parses as.
function hasKeyText(map, text) {
  return map.items.some((pair) => !isMergeKey(pair.key) && YAML.isScalar(pair.key)
    && (pair.key.source ?? String(pair.key.value)) === text);
}

// Adds `serviceObject` under `services` as `name`; a name that exists (or that the
// `services` map gets through a `<<` merge) is refused rather than replaced.
function insertService(composeContent, name, serviceObject) {
  const doc = parseComposeDoc(composeContent);
  const services = doc.get('services', true);
  const node = doc.createNode(serviceObject);
  // `services:` with no value parses as a null Scalar: same as a missing key.
  if (services == null || (YAML.isScalar(services) && services.value == null)) doc.set('services', doc.createNode({ [name]: node }));
  else if (YAML.isMap(services)) {
    // Also a service the `services` map gets through a `<<` merge. Keys are compared by their
    // text: under YAML 1.1 an unquoted `on:` or `1:` key parses as a boolean or a number.
    if ([services, ...mergeSources(doc, services)].some((m) => hasKeyText(m, name))) throw new Error(`Service ${name} already exists in this stack`);
    services.set(name, node);
  }
  else throw new Error('services in the compose file is not a map');
  return stringifyComposeDoc(doc, composeContent);
}

function buildServiceObject(def) {
  const svc = {
    container_name: def.name,
    image: def.image,
    restart: def.restart || 'always',
    labels: { 'com.dockyard.managed': 'true' },
  };
  // image and ports are written as given: a `$` there can only be meant as a variable
  // reference (e.g. ${REGISTRY}/app:${TAG}), since a literal `$` is not valid in either.
  if (def.ports?.length) svc.ports = def.ports;
  // Environment values are literal: `$` becomes `$$` so the container gets it unchanged.
  if (def.environment && Object.keys(def.environment).length) {
    svc.environment = Object.entries(def.environment).map(([k, v]) => `${k}=${escapeComposeDollars(v)}`);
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
  // Read with the same parser the edit uses (aliases and `<<` merges resolved).
  const service = resolvedService(parseComposeDoc(composeContent), serviceName);
  let compose = composeContent;
  let envOut = envContent;
  let composeChanged = false;
  let envChanged = false;
  for (const { key, value } of changes) {
    let current;
    if (Array.isArray(service.environment)) {
      const entry = service.environment.find((e) => typeof e === 'string' && (e === key || e.startsWith(`${key}=`)));
      // `- KEY` (no `=`): Compose fills it from the environment / .env, like KEY=${KEY}.
      current = entry === key ? `\${${key}}` : entry?.slice(key.length + 1);
    } else {
      const env = service.environment;
      // `KEY:` with no value is the map form of the same thing.
      current = env && Object.prototype.hasOwnProperty.call(env, key) && env[key] == null ? `\${${key}}` : env?.[key];
    }
    const refs = typeof current === 'string' ? varRefNames(current) : [];
    if (refs.length) {
      // KEY=${OTHER} (or $OTHER) is fed by OTHER in .env, so that is the variable to write.
      const ref = soleVarRef(current);
      // Name the variables only: the rest of the value may hold a secret.
      if (!ref) throw new Error(`${key} mixes literal text or several variables (${[...new Set(refs)].join(', ')}); edit the .env variables it references instead`);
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
  extractTagVarName,
  literalTagColon,
  parseEnvFile,
  stringifyEnvFile,
  getServiceImage,
  assertImageTagEditable,
  updateImageInCompose,
  updateEnvVar,
  readEnvVar,
  escapeRegExp,
  addEnvVarToCompose,
  getServiceLabel,
  setManagedLabelInCompose,
  appendService,
  insertService,
  buildServiceBlock,
  parseComposeDoc,
  composeToJS,
  labelsToObject,
  escapeComposeDollars,
  envFileValue,
  envAssignmentRe,
  varRefNames,
  validateEnvChanges,
  applyEnvChanges,
};
