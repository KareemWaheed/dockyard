const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const YAML = require('yaml');
const { addEnvVarToCompose, appendService, applyEnvChanges, updateEnvVar, readEnvVar } = require('./compose');

// Values typed in Dockyard must reach the container unchanged. These models follow the
// rules of Compose v2 (compose-go) for the parts Dockyard writes:
//  - compose file: `$$` is a literal `$`; `${X}` / `$X` are substituted.
//  - .env: a single-quoted value is literal; an unquoted value is cut at ` #`, trimmed and
//    substituted.
function composeFileValue(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$') { out += text[i]; continue; }
    assert.strictEqual(text[i + 1], '$', `unescaped $ in ${JSON.stringify(text)} would be substituted`);
    out += '$';
    i++;
  }
  return out;
}
function dotenvValue(envText, name) {
  const lines = envText.split('\n').filter((l) => new RegExp(`^(export\\s+)?${name}\\s*=`).test(l));
  const raw = lines[lines.length - 1].replace(/^[^=]*=\s*/, '');
  if (raw.startsWith("'")) {
    assert.ok(raw.endsWith("'") && raw.length >= 2 && !raw.slice(1, -1).includes("'"), `bad single-quoted value ${raw}`);
    return raw.slice(1, -1);
  }
  assert.ok(!/["\\$]/.test(raw[0] || '') && !raw.includes('$'), `unquoted value ${raw} would be interpreted`);
  return raw.split(' #')[0].trimEnd();
}

const tricky = ['p$ss', 'p$ss #x', 'x$$y', '${HOME}', '$HOME', 'a b', '  lead', 'a#b', 'a #b', '"dq"', '`ls`', 'semi;colon', 'p@ss:w0rd/x', 'k=v', '100%', ''];

// --- .env values (KEY=${VAR} in the compose file, VAR written to .env)
for (const value of tricky) {
  const env = updateEnvVar('A=1\nPW=old # note\nB=2\n', 'PW', value);
  assert.strictEqual(dotenvValue(env, 'PW'), value, `.env value ${JSON.stringify(value)}: ${env}`);
  assert.strictEqual(readEnvVar(env, 'PW'), value, `readEnvVar ${JSON.stringify(value)}`);
  assert.match(env, /^A=1\nPW=.*\nB=2\n$/, 'other lines kept');
}
// Plain values stay unquoted.
assert.strictEqual(updateEnvVar('T=1\n', 'T', 'prod-14'), 'T=prod-14\n');
assert.strictEqual(updateEnvVar('', 'R', 'registry.example.com:5000/app'), 'R=registry.example.com:5000/app\n');
// A value .env cannot hold reliably is refused, without echoing it.
for (const value of ["it's", "p'$x", 'a\\b', 'trailing\\']) {
  assert.throws(() => updateEnvVar('PW=old\n', 'PW', value), (err) => /PW contains a single quote or a backslash/.test(err.message) && !err.message.includes(value));
}

// --- .env line forms: the last assignment wins; `export` and spaces around = are kept.
assert.strictEqual(updateEnvVar('T=1\nT=2\n', 'T', '9'), 'T=1\nT=9\n');
assert.strictEqual(updateEnvVar('export T=1\n', 'T', '9'), 'export T=9\n');
assert.strictEqual(updateEnvVar('T = 1\n', 'T', '9'), 'T = 9\n');
assert.strictEqual(updateEnvVar('TT=1\nT_X=2\n', 'T', '9'), 'TT=1\nT_X=2\nT=9\n', 'other names untouched, T appended');
assert.strictEqual(updateEnvVar('A=1\r\nT=1\r\n', 'T', '9'), 'A=1\r\nT=9\r\n', 'CRLF kept');
assert.strictEqual(readEnvVar('T=1\nexport T = "2"\n', 'T'), '2');
assert.strictEqual(readEnvVar('T=prod-1 # pinned\n', 'T'), 'prod-1');
assert.strictEqual(readEnvVar('X=1\n', 'T'), null);
// A quoted value followed by a comment gives the unquoted value (shown as the old tag in history).
assert.strictEqual(readEnvVar("TAG='1.2' # pinned\n", 'TAG'), '1.2');
assert.strictEqual(readEnvVar('TAG="1.2" #x\n', 'TAG'), '1.2');
assert.strictEqual(readEnvVar("TAG='a # b'\n", 'TAG'), 'a # b', 'a # inside the quotes is part of the value');
assert.strictEqual(readEnvVar("PW='p$ss #x' # note\n", 'PW'), 'p$ss #x');
// A quoted value continuing on the next lines is refused rather than half-replaced.
for (const env of ['T="line one\nline two"\n', "A=1\nT='a\nb'\nB=2\n", 'export T="x\\"\ny"\n']) {
  assert.throws(() => updateEnvVar(env, 'T', '9'), /^Error: T spans several lines in \.env; edit it by hand$/);
}
assert.strictEqual(updateEnvVar('T="one line"\n', 'T', '9'), 'T=9\n', 'a closed quote on one line is fine');
assert.strictEqual(updateEnvVar('T="a\\"b"\n', 'T', '9'), 'T=9\n', 'an escaped quote does not close');

// --- compose file values: `$` is doubled in list entries, map values and new services.
const list = 'services:\n  web:\n    image: app:1\n    environment:\n      - A=1\n';
const map = 'services:\n  web:\n    image: app:1\n    environment:\n      A: "1"\n';
const entryValue = (text, key) => {
  const env = YAML.parse(text, { version: '1.1' }).services.web.environment;
  if (!Array.isArray(env)) return composeFileValue(String(env[key]));
  const entry = env.find((e) => e.startsWith(`${key}=`));
  return composeFileValue(entry.slice(key.length + 1));
};
for (const value of tricky) {
  for (const [label, file] of [['list', list], ['map', map]]) {
    assert.strictEqual(entryValue(addEnvVarToCompose(file, 'web', 'A', value), 'A'), value, `${label} replace ${JSON.stringify(value)}`);
    assert.strictEqual(entryValue(addEnvVarToCompose(file, 'web', 'NEW', value), 'NEW'), value, `${label} add ${JSON.stringify(value)}`);
  }
  const added = YAML.parse(appendService(list, { name: 'web2', image: 'x:1', environment: { V: value } }), { version: '1.1' }).services.web2.environment;
  assert.strictEqual(composeFileValue(added[0].slice(2)), value, `add-service env ${JSON.stringify(value)}`);
}
// add-service keeps image references as references.
assert.strictEqual(YAML.parse(appendService(list, { name: 'web2', image: '${REGISTRY}/x:${TAG}' })).services.web2.image, '${REGISTRY}/x:${TAG}');

// Editing the same key twice: the stored `p$$ss` is a literal, not a reference.
const once = applyEnvChanges(list, '', 'web', [{ key: 'A', value: 'p$ss' }]);
assert.strictEqual(entryValue(once.compose, 'A'), 'p$ss');
const twice = applyEnvChanges(once.compose, '', 'web', [{ key: 'A', value: 'q$s' }]);
assert.deepStrictEqual([entryValue(twice.compose, 'A'), twice.env], ['q$s', null]);
// Through a ${VAR} entry the value goes to .env, quoted (review exp1 "dollar env").
const viaEnv = applyEnvChanges('services:\n  web:\n    environment:\n      - A=${PW}\n', 'PW=old\n', 'web', [{ key: 'A', value: 'p$ss #x' }]);
assert.deepStrictEqual(viaEnv, { compose: null, env: "PW='p$ss #x'\n" });
assert.strictEqual(dotenvValue(viaEnv.env, 'PW'), 'p$ss #x');

// --- Optional: ask a local `docker compose` what it reads (skipped when not installed).
const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
if (probe.status !== 0) {
  console.log('compose $ tests passed (docker compose not available: real-Compose check skipped)');
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dockyard-dollar-'));
  try {
    const values = tricky.filter((v) => v !== '');
    // E<i> entries reference V<i> from .env (written here by hand: they are references).
    let composeText = `services:\n  web:\n    image: app:1\n    environment:\n${values.map((_v, i) => `      - E${i}=\${V${i}}\n`).join('')}`;
    let envText = '';
    values.forEach((v, i) => {
      composeText = addEnvVarToCompose(composeText, 'web', `C${i}`, v);
      envText = updateEnvVar(envText, `V${i}`, v);
    });
    fs.writeFileSync(path.join(dir, 'docker-compose.yml'), composeText);
    fs.writeFileSync(path.join(dir, '.env'), envText);
    const out = spawnSync('docker', ['compose', 'config', '--format', 'json'], { cwd: dir, encoding: 'utf8' });
    assert.strictEqual(out.status, 0, out.stderr);
    const env = JSON.parse(out.stdout).services.web.environment;
    // `config` prints a re-escaped model: `$$` there is a literal `$`.
    const seen = (k) => String(env[k]).replace(/\$\$/g, '$');
    values.forEach((v, i) => {
      assert.strictEqual(seen(`C${i}`), v, `docker compose: compose-file value ${JSON.stringify(v)}`);
      assert.strictEqual(seen(`E${i}`), v, `docker compose: .env value ${JSON.stringify(v)}`);
    });
    console.log('compose $ tests passed (checked against local docker compose too)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
