const assert = require('assert');
const YAML = require('yaml');
const { addEnvVarToCompose, appendService, applyEnvChanges, getServiceImage, detectMode } = require('./compose');

const read11 = (text) => YAML.parse(text, { version: '1.1' });

// --- A value built from several references is refused naming only the variables,
// never the value (it may hold a password).
const secretUrl = 'services:\n  a:\n    environment:\n      - DB=postgres://u:s3cret@${HOST}/db\n';
assert.throws(
  () => applyEnvChanges(secretUrl, '', 'a', [{ key: 'DB', value: 'x' }]),
  (err) => err.message === 'DB mixes literal text or several variables (HOST); edit the .env variables it references instead',
);
assert.throws(
  () => applyEnvChanges('services:\n  a:\n    environment:\n      DB: "p4ss-${A:-dflt-s3cret}-$B"\n', '', 'a', [{ key: 'DB', value: 'x' }]),
  (err) => /\(A, B\)/.test(err.message) && !/p4ss|s3cret|dflt/.test(err.message),
);

// --- KEY=$OTHER (no braces) is a reference like ${OTHER}: the .env variable is written.
const bare = applyEnvChanges('services:\n  a:\n    environment:\n      - A=$PW\n', 'PW=old\n', 'a', [{ key: 'A', value: 'new' }]);
assert.deepStrictEqual(bare, { compose: null, env: 'PW=new\n' });
const bareMap = applyEnvChanges('services:\n  a:\n    environment:\n      A: $PW\n', 'PW=old\n', 'a', [{ key: 'A', value: 'new' }]);
assert.deepStrictEqual(bareMap, { compose: null, env: 'PW=new\n' });
assert.throws(
  () => applyEnvChanges('services:\n  a:\n    environment:\n      - A=$USER:$PW\n', '', 'a', [{ key: 'A', value: 'x' }]),
  /A mixes literal text or several variables \(USER, PW\)/,
);

// --- Detection reads the same Document the edit uses (review item 10).
// A service merged from defaults: the inherited ${TAG} image is found, so update-tag uses .env.
const mergedImage = 'x-d: &d\n  image: app:${TAG}\nservices:\n  a:\n    <<: *d\n';
assert.strictEqual(getServiceImage(mergedImage, 'a'), 'app:${TAG}');
assert.strictEqual(detectMode(getServiceImage(mergedImage, 'a')), 'env');
assert.strictEqual(getServiceImage('services:\n  a:\n    build: .\n', 'a'), null);
assert.throws(() => getServiceImage('services:\n  a:\n    image: x:1\n', 'b'), /Service b not found/);
// An env entry inherited through `<<` that references a variable feeds .env, not the compose file.
const inheritedRef = applyEnvChanges('x: &e\n  A: ${PW}\nservices:\n  a:\n    environment:\n      <<: *e\n', 'PW=1\n', 'a', [{ key: 'A', value: '2' }]);
assert.deepStrictEqual(inheritedRef, { compose: null, env: 'PW=2\n' });

// --- appendService refuses a name that already exists instead of replacing the service.
const existing = 'services:\n  a:\n    image: x:1\n    volumes: [d:/d]\n';
assert.throws(() => appendService(existing, { name: 'a', image: 'y:2' }), /Service a already exists in this stack/);
assert.ok(read11(appendService(existing, { name: 'b', image: 'y:2' })).services.a.volumes, 'other services kept');
const mergedServices = 'x-svcs: &s\n  a:\n    image: x:1\nservices:\n  <<: *s\n  b:\n    image: y:1\n';
assert.throws(() => appendService(mergedServices, { name: 'a', image: 'z:1' }), /Service a already exists in this stack/, 'inherited through <<');
// Keys are compared by their text: under YAML 1.1 an unquoted `on:` parses as true, `1:` as a number.
for (const [key, name] of [['on', 'on'], ['yes', 'yes'], ['null', 'null'], ['1', '1'], ['"on"', 'on']]) {
  assert.throws(() => appendService(`services:\n  ${key}:\n    image: x:1\n`, { name, image: 'y:1' }), /Service .* already exists in this stack/, `existing ${key}`);
}
assert.throws(() => appendService('x-base: &b\n  on: {image: a:1}\nservices:\n  <<: *b\n', { name: 'on', image: 'y:1' }), /already exists in this stack/, 'merged on');
// Another name is fine: read the way Compose reads it (YAML 1.1), the new key is the string `off`
// (quoted, so it is not the boolean false) and the existing service is kept.
const offOut = appendService('services:\n  on:\n    image: x:1\n', { name: 'off', image: 'y:1' });
const offSvc = read11(offOut).services.off;
assert.ok(offSvc, `services.off exists in:\n${offOut}`);
assert.strictEqual(offSvc.image, 'y:1');
assert.strictEqual(offSvc.container_name, 'off');
// Read as Compose does (YAML 1.1): the unquoted `on:` key is the boolean true there.
assert.strictEqual(read11(offOut).services.true.image, 'x:1', 'existing service kept');
assert.ok(read11(appendService(mergedServices, { name: 'c', image: 'z:1' })).services.c, 'a new name still works next to <<');

// --- `- A` (no `=`) is the entry for A: an inline edit replaces it with A=v, not a duplicate.
const bareEntry = 'services:\n  a:\n    environment:\n      - A\n      - B=1\n';
assert.strictEqual(addEnvVarToCompose(bareEntry, 'a', 'A', 'v'), 'services:\n  a:\n    environment:\n      - A=v\n      - B=1\n');
// update-env: Compose fills `- A` (and map `A:` with no value) from .env, like A=${A},
// so A is written to .env and the compose file is left alone.
assert.deepStrictEqual(applyEnvChanges(bareEntry, 'X=1\nA=old\n', 'a', [{ key: 'A', value: 'v' }]), { compose: null, env: 'X=1\nA=v\n' });
assert.deepStrictEqual(applyEnvChanges(bareEntry, '', 'a', [{ key: 'A', value: 'p$ss' }]), { compose: null, env: "A='p$ss'\n" });
assert.deepStrictEqual(
  applyEnvChanges('services:\n  a:\n    environment:\n      A:\n      B: "1"\n', '', 'a', [{ key: 'A', value: 'v' }]),
  { compose: null, env: 'A=v\n' },
);
// A key that merely starts with A is a different entry.
assert.deepStrictEqual(read11(addEnvVarToCompose('services:\n  a:\n    environment:\n      - AB\n', 'a', 'A', 'v')).services.a.environment, ['AB', 'A=v']);

console.log('compose edit tests passed');
