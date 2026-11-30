const assert = require('assert');
const { detectMode, extractVarName, extractTagVarName, literalTagColon, updateImageInCompose, updateEnvVar } = require('./compose');

// The tag variable is only the reference that is the tag itself.
const tagForms = {
  '${IMAGE_HOST}/x:${TAG}': 'TAG',
  'repo:${TAG:-latest}': 'TAG',
  '${REG:-host:5000}/app:${TAG}': 'TAG',
  'repo/app:${TAG:-${FALLBACK}}': 'TAG',
  'repo/app:${TAG:?a:b}': 'TAG',
  '${REGISTRY}/app:1.2': null,
  '${REGISTRY}/app': null,
  'repo/app': null,
  'repo:v${TAG}': null,
  '${IMAGE:-app:1}': null,
};
for (const [image, name] of Object.entries(tagForms)) {
  assert.strictEqual(extractTagVarName(image), name, `${image} -> ${name}`);
  assert.strictEqual(detectMode(image), name ? 'env' : 'compose', `${image} mode`);
}

// Literal tag: the ':' after the last '/', with no variable in the tag.
assert.strictEqual(literalTagColon('${REGISTRY}/app:1.2'), '${REGISTRY}/app'.length);
assert.strictEqual(literalTagColon('host:5000/app:1'), 'host:5000/app'.length);
for (const image of ['${REGISTRY}/app', '${REG:-host:5000}/app', 'host:5000/app', 'app', 'repo:v${TAG}', 'app:', 'app@sha256:abc123', 'repo/app:1.2@sha256:abc123']) {
  assert.strictEqual(literalTagColon(image), -1, `${image} has no literal tag`);
}
assert.strictEqual(
  updateImageInCompose('services:\n  web:\n    image: ${REGISTRY}/app:1.2\n', 'web', '1.3'),
  'services:\n  web:\n    image: ${REGISTRY}/app:1.3\n',
  'literal tag after a registry variable is replaced, the variable kept',
);
assert.throws(() => updateImageInCompose('services:\n  web:\n    image: "${REG:-host:5000}/app"\n', 'web', '2'), /Cannot find a tag to replace/);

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
