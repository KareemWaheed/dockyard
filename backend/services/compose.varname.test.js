const assert = require('assert');
const { detectMode, extractVarName, updateEnvVar } = require('./compose');

// Every compose interpolation form returns only the variable name.
const forms = {
  'repo/app:${TAG}': 'TAG',
  'repo/app:${TAG:-latest}': 'TAG',
  'repo/app:${TAG-latest}': 'TAG',
  'repo/app:${TAG:?tag is required}': 'TAG',
  'repo/app:${TAG?tag is required}': 'TAG',
  'repo/app:${TAG:+alt}': 'TAG',
  '${REGISTRY:-r.example:5000}/app:${IMAGE_TAG:-dev}': 'IMAGE_TAG',
  'repo/app:${TAG:-${FALLBACK}}': 'TAG',
};
for (const [image, name] of Object.entries(forms)) {
  assert.strictEqual(detectMode(image), 'env', `${image} is env mode`);
  assert.strictEqual(extractVarName(image), name, `${image} -> ${name}`);
}
assert.strictEqual(extractVarName('repo/app:1.0'), null);
assert.strictEqual(extractVarName('repo/app:${}'), null, 'no valid name -> null');

// The extracted name drives a targeted .env rewrite.
assert.strictEqual(
  updateEnvVar('TAG=1\nTAGX=keep\n', extractVarName('repo/app:${TAG:-latest}'), '2'),
  'TAG=2\nTAGX=keep\n',
);

console.log('compose var-name tests passed');
