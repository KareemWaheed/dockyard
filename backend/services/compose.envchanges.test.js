const assert = require('assert');
const yaml = require('js-yaml');
const { validateEnvChanges, applyEnvChanges, updateEnvVar } = require('./compose');

assert.strictEqual(validateEnvChanges([{ key: 'API_URL', value: 'http://x' }]), null);
assert.match(validateEnvChanges([]), /at least one/);
assert.match(validateEnvChanges('nope'), /at least one/);
assert.match(validateEnvChanges([{ key: 'A.B', value: '1' }]), /Invalid key/);
assert.match(validateEnvChanges([{ key: 'X|Y', value: '1' }]), /Invalid key/);
assert.match(validateEnvChanges([{ key: '1ABC', value: '1' }]), /Invalid key/);
assert.match(validateEnvChanges([{ key: 'OK', value: 'a\nINJECTED=1' }]), /newline/);
assert.match(validateEnvChanges([{ key: 'OK', value: 5 }]), /must be a string/);

const compose = [
  'services:',
  '  web:',
  '    image: app:1',
  '    environment:',
  '      - PLAIN=old',
  '      - FROM_FILE=${FROM_FILE}',
  '',
].join('\n');
const envFile = 'FROM_FILE=before\nOTHER=keep\n';

const out = applyEnvChanges(compose, envFile, 'web', [
  { key: 'PLAIN', value: 'new' },
  { key: 'ADDED', value: 'yes' },
  { key: 'FROM_FILE', value: 'after' },
]);
const svc = yaml.load(out.compose).services.web;
assert.ok(svc.environment.includes('PLAIN=new'));
assert.ok(svc.environment.includes('ADDED=yes'));
assert.ok(!svc.environment.includes('PLAIN=old'));
assert.strictEqual(out.env, 'FROM_FILE=after\nOTHER=keep\n');

const onlyCompose = applyEnvChanges(compose, envFile, 'web', [{ key: 'PLAIN', value: 'x' }]);
assert.strictEqual(onlyCompose.env, null, '.env untouched → null');
const onlyEnv = applyEnvChanges(compose, envFile, 'web', [{ key: 'FROM_FILE', value: 'y' }]);
assert.strictEqual(onlyEnv.compose, null, 'compose untouched → null');
assert.throws(() => applyEnvChanges(compose, envFile, 'missing', [{ key: 'A', value: '1' }]), /not found/);

// I-1: `$`-bearing values are never run through String.prototype.replace's special
// replacement patterns ($$, $&, $`, $1...), and are single-quoted so Compose does not
// substitute them (see compose.dollar.test.js for what Compose reads back).
for (const value of ['x$$y', 'p$&q', 'a$`b', 'v$1w']) {
  const result = updateEnvVar('FROM_FILE=before\nOTHER=keep\n', 'FROM_FILE', value);
  assert.strictEqual(result, `FROM_FILE='${value}'\nOTHER=keep\n`, `updateEnvVar must not interpret $ specials in ${JSON.stringify(value)}`);
}
assert.throws(() => updateEnvVar('FROM_FILE=before\n', 'FROM_FILE', "x$'z"), /FROM_FILE contains a single quote or a backslash/);
const dollarOut = applyEnvChanges(compose, envFile, 'web', [{ key: 'FROM_FILE', value: 'x$$y' }]);
assert.strictEqual(dollarOut.env, "FROM_FILE='x$$y'\nOTHER=keep\n");

// KEY=${OTHER}: the referenced variable is the one written to .env (list and map forms).
const listStyle = [
  'services:',
  '  sso:',
  '    image: sso:1',
  '    environment:',
  '      - DB_PASSWORD=${DB_PASSWORD_SSO}',
  '      - DB_USER=${DB_USER_SSO:-sso}',
  '      - DB_URL=jdbc:postgresql://${DB_HOST}:5432/${DB_NAME}',
  '',
].join('\n');
const mapStyle = [
  'services:',
  '  sso:',
  '    image: sso:1',
  '    environment:',
  '      DB_PASSWORD: ${DB_PASSWORD_SSO}',
  '      DB_USER: "${DB_USER_SSO:-sso}"',
  '      DB_URL: jdbc:postgresql://${DB_HOST}:5432/${DB_NAME}',
  '',
].join('\n');
const ssoEnv = 'DB_PASSWORD=shared\nDB_PASSWORD_SSO=old\nDB_USER_SSO=u\n';
for (const [label, file] of [['list', listStyle], ['map', mapStyle]]) {
  const r = applyEnvChanges(file, ssoEnv, 'sso', [
    { key: 'DB_PASSWORD', value: 'n3w' },
    { key: 'DB_USER', value: 'admin' },
  ]);
  assert.strictEqual(r.env, 'DB_PASSWORD=shared\nDB_PASSWORD_SSO=n3w\nDB_USER_SSO=admin\n', `${label}: referenced vars written, DB_PASSWORD untouched`);
  assert.strictEqual(r.compose, null, `${label}: compose untouched`);
  assert.throws(
    () => applyEnvChanges(file, ssoEnv, 'sso', [{ key: 'DB_URL', value: 'x' }]),
    /mixes literal text or several variables/,
    `${label}: a value built from several references is refused`,
  );
}

console.log('compose env-changes tests passed');
