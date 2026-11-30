const assert = require('assert');
const YAML = require('yaml');
const { updateImageInCompose, addEnvVarToCompose, setManagedLabelInCompose } = require('./compose');

const read11 = (text) => YAML.parse(text, { version: '1.1' });

// --- Anchored nodes that an alias uses elsewhere are refused: editing them would change
// the other service too (review exp1/exp3).
assert.throws(
  () => updateImageInCompose('services:\n  a:\n    image: &img repo/app:1.0\n  b:\n    image: *img\n', 'a', '2.0'),
  /image of a is shared through anchor &img/,
);
assert.throws(
  () => addEnvVarToCompose('services:\n  a:\n    environment: &e\n      A: 1\n  b:\n    environment: *e\n', 'a', 'A', '2'),
  /environment of a is shared through anchor &e with other services; edit it by hand/,
);
assert.throws(
  () => addEnvVarToCompose('services:\n  a:\n    environment: &e\n      - A=1\n  b:\n    environment: *e\n', 'a', 'C', '2'),
  /environment of a is shared through anchor &e/,
  'appending to a shared list is refused too',
);
assert.throws(
  () => setManagedLabelInCompose('services:\n  a:\n    labels: &l\n      x: y\n  b:\n    labels: *l\n', 'a', true),
  /labels of a is shared through anchor &l/,
);
// The entry itself carries the anchor.
assert.throws(
  () => addEnvVarToCompose('services:\n  a:\n    environment:\n      - &p A=1\n  b:\n    environment:\n      - *p\n', 'a', 'A', '2'),
  /A in environment of a is shared through anchor &p/,
);
assert.throws(
  () => addEnvVarToCompose('services:\n  a:\n    environment:\n      A: &p "1"\n  b:\n    environment:\n      A: *p\n', 'a', 'A', '2'),
  /A in environment of a is shared through anchor &p/,
);
assert.throws(
  () => setManagedLabelInCompose('services:\n  a:\n    labels:\n      - &m com.dockyard.managed=true\n  b:\n    labels:\n      - *m\n', 'a', false),
  /com.dockyard.managed in labels of a is shared through anchor &m/,
);
// A whole service that another one merges in.
assert.throws(
  () => setManagedLabelInCompose('services:\n  a: &a\n    image: x:1\n  b:\n    <<: *a\n    image: y:1\n', 'a', true),
  /Service a is shared through anchor &a/,
);

// Anchors nothing refers to, or that only other entries share, do not block an edit.
// The new value is a string, so it is quoted (a plain 2 would be a number); the anchor stays.
assert.strictEqual(
  addEnvVarToCompose('services:\n  a:\n    environment: &e\n      A: 1\n', 'a', 'A', '2'),
  'services:\n  a:\n    environment: &e\n      A: "2"\n',
);
const otherEntryShared = 'services:\n  a:\n    environment:\n      - &p B=1\n      - A=1\n  b:\n    environment:\n      - *p\n';
assert.strictEqual(addEnvVarToCompose(otherEntryShared, 'a', 'A', '2'), otherEntryShared.replace('- A=1', '- A=2'));

// --- `<<` merges: refuse only what the merge source defines (review item 7).
// toggle-managed on a service merging defaults that have no labels adds the labels.
const noLabelsInDefaults = 'x-d: &d\n  restart: always\nservices:\n  a:\n    <<: *d\n    image: x:1\n';
const toggled = read11(setManagedLabelInCompose(noLabelsInDefaults, 'a', true)).services.a;
assert.deepStrictEqual(toggled.labels, { 'com.dockyard.managed': 'true' });
assert.strictEqual(toggled.restart, 'always', 'merge still applies');
// ...but not when the defaults define labels (adding them would hide the inherited ones).
assert.throws(
  () => setManagedLabelInCompose('x-d: &d\n  labels:\n    keep: "1"\nservices:\n  a:\n    <<: *d\n    image: x:1\n', 'a', true),
  /a inherits labels through '<<'; edit it by hand/,
);
// Also through a list of merges and a nested merge.
assert.throws(
  () => setManagedLabelInCompose('x-l: &l\n  labels: {k: v}\nx-d: &d\n  <<: *l\n  restart: always\nservices:\n  a:\n    <<: [*d]\n    image: x:1\n', 'a', true),
  /a inherits labels through '<<'/,
);
// Own key B in an env map next to `<<: *e` is editable when e has no B.
const ownKeyNextToMerge = 'x-e: &e\n  A: 1\nservices:\n  a:\n    environment:\n      <<: *e\n      B: 2\n';
assert.strictEqual(addEnvVarToCompose(ownKeyNextToMerge, 'a', 'B', '3'), ownKeyNextToMerge.replace('B: 2', 'B: "3"'));
assert.deepStrictEqual(read11(addEnvVarToCompose(ownKeyNextToMerge, 'a', 'C', 'x')).services.a.environment, { A: 1, B: 2, C: 'x' });
// The inherited key A is still refused.
assert.throws(() => addEnvVarToCompose(ownKeyNextToMerge, 'a', 'A', '3'), /A in environment of a is an alias or inherited through '<<'/);
// Labels map with `<<`: the inherited key is refused, own keys are fine.
const labelsMerge = 'x-l: &l\n  com.dockyard.managed: "true"\nservices:\n  a:\n    labels:\n      <<: *l\n      other: x\n';
assert.throws(() => setManagedLabelInCompose(labelsMerge, 'a', false), /inherited through '<<'/);
const labelsMergeOther = 'x-l: &l\n  other: x\nservices:\n  a:\n    image: x:1\n    labels:\n      <<: *l\n';
assert.deepStrictEqual(read11(setManagedLabelInCompose(labelsMergeOther, 'a', true)).services.a.labels, { other: 'x', 'com.dockyard.managed': 'true' });

// An image inherited through `<<` gives a clear error instead of "Cannot parse image line".
assert.throws(
  () => updateImageInCompose('x-d: &d\n  image: app:1\nservices:\n  a:\n    <<: *d\n', 'a', '2'),
  /image of a is inherited through '<<'; edit it by hand/,
);

console.log('compose anchor and merge tests passed');
