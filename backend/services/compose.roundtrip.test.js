const assert = require('assert');
const yaml = require('js-yaml');
const { updateImageInCompose, addEnvVarToCompose, setManagedLabelInCompose, appendService } = require('./compose');

const LONG = 'a'.repeat(100);

// Hand-written style: extra spaces before comments, unindented list, quoted
// scalars, a long flow sequence, blank lines, an anchor and two aliases.
const messy = [
  '# Staging stack: sso',
  'name: sso   # project name',
  '',
  'x-logging: &ref_0',
  '  driver: json-file    # keep spacing',
  '  options:',
  '    max-size: "10m"',
  '',
  'services:',
  '  web:',
  '    image: "registry.example.com:5000/web:1.0"   # pinned',
  `    command: [ "node", "server.js", "--flag=${LONG}" ]`,
  '    environment:',
  '    - A=1     # first',
  '    - DB_PASSWORD=${DB_PASSWORD_SSO}',
  '    logging: *ref_0',
  '    labels:',
  '      - "com.example.keep=yes"',
  '',
  '  db:',
  '    image: postgres:16',
  '    environment:',
  "      POSTGRES_USER: 'admin'   # quoted",
  '    logging: *ref_0',
  '',
].join('\n');

function assertKeepsCommentsAndAnchors(out, label) {
  for (const s of ['# Staging stack: sso', '# project name', '# keep spacing', '# pinned', '# quoted', '&ref_0', `--flag=${LONG}`]) {
    assert.ok(out.includes(s), `${label}: keeps ${s.slice(0, 30)}`);
  }
  assert.strictEqual(out.match(/logging: \*ref_0/g).length, 2, `${label}: both aliases kept`);
  const parsed = yaml.load(out);
  assert.deepStrictEqual(parsed.services.web.logging, parsed['x-logging'], `${label}: alias still resolves`);
}

// --- Scalar edits: only the edited value changes, every other byte is kept.
assert.strictEqual(
  updateImageInCompose(messy, 'web', '2.0'),
  messy.replace('web:1.0"', 'web:2.0"'),
  'update-tag on a quoted image keeps the whole file',
);
assert.strictEqual(
  updateImageInCompose(messy, 'db', '17'),
  messy.replace('postgres:16', 'postgres:17'),
  'update-tag on a plain image keeps the whole file',
);
assert.strictEqual(
  addEnvVarToCompose(messy, 'web', 'A', '2'),
  messy.replace('- A=1 ', '- A=2 '),
  'existing list entry edited in place, comment kept',
);
assert.strictEqual(
  addEnvVarToCompose(messy, 'db', 'POSTGRES_USER', "o'neil"),
  messy.replace("'admin'", "'o''neil'"),
  'existing map entry edited in place, quoting style kept',
);
assert.strictEqual(
  addEnvVarToCompose(messy, 'web', 'A', 'x #y'),
  messy.replace('- A=1 ', '- "A=x #y" '),
  'a value that is not safe as a plain scalar gets quoted',
);
assert.strictEqual(
  setManagedLabelInCompose(messy, 'web', false),
  messy,
  'removing a label that is not there changes nothing',
);

// --- Structural edits on the hand-written file: comments, anchors, long lines survive.
let out = addEnvVarToCompose(messy, 'web', 'NEW_KEY', 'v');
assertKeepsCommentsAndAnchors(out, 'add env var');
assert.deepStrictEqual(yaml.load(out).services.web.environment, ['A=1', 'DB_PASSWORD=${DB_PASSWORD_SSO}', 'NEW_KEY=v']);
assert.ok(out.includes('\n    - NEW_KEY=v\n'), 'new entry follows the unindented list style');

out = setManagedLabelInCompose(messy, 'web', true);
assertKeepsCommentsAndAnchors(out, 'toggle managed on');
assert.deepStrictEqual(yaml.load(out).services.web.labels, ['com.example.keep=yes', 'com.dockyard.managed=true']);

out = setManagedLabelInCompose(messy, 'db', true);
assertKeepsCommentsAndAnchors(out, 'toggle managed on (no labels yet)');
assert.ok(out.includes('com.dockyard.managed: "true"'), 'label value stays a string');

out = setManagedLabelInCompose(setManagedLabelInCompose(messy, 'web', true), 'web', false);
assertKeepsCommentsAndAnchors(out, 'toggle managed off');
assert.deepStrictEqual(yaml.load(out).services.web.labels, ['com.example.keep=yes']);

out = appendService(messy, { name: 'api', image: 'api:1', ports: ['8080:80'], environment: { TZ: 'UTC' } });
assertKeepsCommentsAndAnchors(out, 'append service');
assert.deepStrictEqual(yaml.load(out).services.api, {
  container_name: 'api', image: 'api:1', restart: 'always',
  labels: { 'com.dockyard.managed': 'true' }, ports: ['8080:80'], environment: ['TZ=UTC'],
});

// --- Structural edits on a file already in the serialiser's style come back exact.
const tidy = [
  '# tidy',
  'x-logging: &ref_0',
  '  driver: json-file # inline',
  '',
  'services:',
  '  web:',
  '    image: web:1 # pinned',
  '    environment:',
  '      - A=1',
  '    logging: *ref_0',
  '    labels:',
  '      - com.example.keep=yes',
  '      - com.dockyard.managed=true',
  '',
].join('\n');
assert.strictEqual(
  addEnvVarToCompose(tidy, 'web', 'B', '2'),
  tidy.replace('      - A=1\n', '      - A=1\n      - B=2\n'),
  'appending an env entry only adds that line',
);
assert.strictEqual(
  setManagedLabelInCompose(tidy, 'web', false),
  tidy.replace('      - com.dockyard.managed=true\n', ''),
  'removing the managed label only removes that line',
);

// --- An empty `services:` key is treated like a missing one.
for (const empty of ['services:\n', 'name: app\nservices:\n']) {
  assert.deepStrictEqual(
    yaml.load(appendService(empty, { name: 'api', image: 'api:1' })).services.api.image,
    'api:1',
    `appendService on ${JSON.stringify(empty)}`,
  );
}

// --- Duplicate managed labels: enabling keeps the first one's position as =true, drops the rest.
const dupLabels = 'services:\n  web:\n    image: web:1\n    labels:\n      - com.dockyard.managed=false\n      - keep=1\n      - com.dockyard.managed=false\n';
assert.strictEqual(
  setManagedLabelInCompose(dupLabels, 'web', true),
  'services:\n  web:\n    image: web:1\n    labels:\n      - com.dockyard.managed=true\n      - keep=1\n',
  'duplicate managed labels normalised on enable',
);


const withAlias = 'x-env: &env\n  - A=1\nservices:\n  web:\n    image: web:1\n    environment: *env\n';
assert.throws(() => addEnvVarToCompose(withAlias, 'web', 'A', '2'), /alias/, 'aliased environment is not mutated');
const withMerge = 'x-base: &base\n  labels:\n    - keep=1\nservices:\n  web:\n    <<: *base\n    image: web:1\n';
assert.throws(() => setManagedLabelInCompose(withMerge, 'web', true), /inherits/, 'merged labels are not shadowed');
const aliasedEnvItem = 'x-a: &a A=1\nservices:\n  web:\n    image: web:1\n    environment:\n      - *a\n      - B=2\n';
assert.throws(() => addEnvVarToCompose(aliasedEnvItem, 'web', 'A', '2'), /alias or inherited through '<<'/, 'aliased env list item is refused');
assert.match(addEnvVarToCompose(aliasedEnvItem, 'web', 'B', '3'), /- B=3/, 'other keys in a list with an alias still edit');
const aliasedEnvValue = 'x-a: &a "1"\nservices:\n  web:\n    image: web:1\n    environment:\n      A: *a\n';
assert.throws(() => addEnvVarToCompose(aliasedEnvValue, 'web', 'A', '2'), /alias or inherited through '<<'/, 'aliased env map value is refused');
const mergedEnv = 'x-env: &env\n  A: "1"\nservices:\n  web:\n    image: web:1\n    environment:\n      <<: *env\n      B: "2"\n';
assert.throws(() => addEnvVarToCompose(mergedEnv, 'web', 'A', '2'), /alias or inherited through '<<'/, 'env map with << is refused');
const aliasedLabel = 'x-m: &m "false"\nservices:\n  web:\n    image: web:1\n    labels:\n      com.dockyard.managed: *m\n';
assert.throws(() => setManagedLabelInCompose(aliasedLabel, 'web', true), /alias or inherited through '<<'/, 'aliased label value is refused');
const mergedLabels = 'x-l: &l\n  com.dockyard.managed: "true"\nservices:\n  web:\n    image: web:1\n    labels:\n      <<: *l\n      other: x\n';
assert.throws(() => setManagedLabelInCompose(mergedLabels, 'web', false), /alias or inherited through '<<'/, 'labels map with << is refused');
const aliasedLabelItem = 'x-m: &m com.dockyard.managed=true\nservices:\n  web:\n    image: web:1\n    labels:\n      - *m\n';
assert.throws(() => setManagedLabelInCompose(aliasedLabelItem, 'web', false), /alias or inherited through '<<'/, 'aliased label list item is refused');
const anchoredImage ='services:\n  a:\n    image: &img repo/app:1 # c\n  b:\n    image: *img\n';
assert.throws(() => updateImageInCompose(anchoredImage, 'a', '2'), /image of a is shared through anchor &img with other services; edit it by hand/, 'anchored image used elsewhere is refused');
const lonelyAnchor = 'services:\n  a:\n    image: &img repo/app:1 # c\n';
assert.strictEqual(updateImageInCompose(lonelyAnchor, 'a', '2'), lonelyAnchor.replace('app:1', 'app:2'), 'an anchor nothing refers to is edited, anchor kept');
assert.throws(() => updateImageInCompose(anchoredImage, 'b', '2'), /alias/, 'aliased image is refused');
assert.throws(() => updateImageInCompose('services:\n  web: [\n', 'web', '2'), /Cannot parse compose file/);
assert.throws(() => updateImageInCompose(messy, 'missing', '2'), /not found/);

console.log('compose round-trip tests passed');
