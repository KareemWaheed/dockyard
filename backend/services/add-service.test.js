const assert = require('assert');
const YAML = require('yaml');
const { validateAddService, planAddService, MASK } = require('./add-service');
const { extractTagVarName } = require('./compose');

const read = (text) => YAML.parse(text, { version: '1.1' });
const plan = (compose, env, def, opts) => {
  const err = validateAddService(def);
  if (err) throw new Error(`invalid: ${err}`);
  return planAddService(compose, env, def, opts);
};

const stack = '# stage\nservices:\n  web:\n    image: web:1 # pinned\n';
const SECRET = "p$ss #1";
const stage = {
  name: 'beta-backend',
  image: '${IMAGE_HOST}/namaa-web-apis',
  tag: 'stage-12',
  environment: [
    { key: 'SPRING_PROFILES_ACTIVE', value: 'stage', secret: false },
    { key: 'PRICE', value: 'a$b', secret: false },
    { key: 'DB_PASSWORD', value: SECRET, secret: true },
  ],
  traefik: {
    hosts: 'beta.stage.namaa.io, origin.beta.stage.namaa.io',
    pathPrefix: '/api/',
    port: 9901,
    middlewares: ['strip-api@file', 'body-limit@file', 'cors-open@file'], // any order in, fixed order out
  },
};

// --- Full stage example: tag and secret in .env, Traefik labels as in the stage stacks.
let p = plan(stack, 'IMAGE_HOST=registry.example:5000\n', stage);
let svc = read(p.compose).services['beta-backend'];
assert.deepStrictEqual(svc, {
  container_name: 'beta-backend',
  image: '${IMAGE_HOST}/namaa-web-apis:${TAG_BETA_BACKEND}',
  restart: 'always',
  labels: [
    'com.dockyard.managed=true',
    'traefik.enable=true',
    'traefik.http.routers.beta-backend.rule=(Host(`beta.stage.namaa.io`) || Host(`origin.beta.stage.namaa.io`)) && PathPrefix(`/api/`)',
    'traefik.http.routers.beta-backend.entrypoints=websecure',
    'traefik.http.routers.beta-backend.tls=true',
    'traefik.http.routers.beta-backend.middlewares=cors-open@file,body-limit@file,strip-api@file',
    'traefik.http.services.beta-backend.loadbalancer.server.port=9901',
  ],
  environment: ['SPRING_PROFILES_ACTIVE=stage', 'PRICE=a$$b', 'DB_PASSWORD=${BETA_BACKEND_DB_PASSWORD}'],
});
assert.strictEqual(extractTagVarName(svc.image), 'TAG_BETA_BACKEND', 'Update Tag finds the tag variable of the new service');
assert.ok(!p.compose.includes('p$ss') && !p.compose.includes('p$$ss'), 'secret not in the compose file');
assert.ok(p.compose.startsWith('# stage\n') && p.compose.includes('web:1 # pinned'), 'rest of the file kept');
assert.strictEqual(p.env, "IMAGE_HOST=registry.example:5000\nTAG_BETA_BACKEND=stage-12\nBETA_BACKEND_DB_PASSWORD='p$ss #1'\n");
assert.deepStrictEqual(p.envLines, [
  { name: 'TAG_BETA_BACKEND', line: 'TAG_BETA_BACKEND=stage-12', secret: false, reused: false },
  { name: 'BETA_BACKEND_DB_PASSWORD', line: `BETA_BACKEND_DB_PASSWORD=${MASK}`, secret: true, reused: false },
]);
assert.ok(!JSON.stringify(p.envLines).includes('p$ss') && !p.block.includes('p$ss'), 'preview never carries the secret');
assert.deepStrictEqual(read(p.block).services['beta-backend'], svc, 'preview block is the service that is written');

// --- The preview is written like the file: `restart: no` must stay the string "no" under YAML 1.1.
p = plan(stack, null, { name: 'job', image: 'reg/job', tag: '1', restart: 'no' });
assert.strictEqual(read(p.compose).services.job.restart, 'no');
assert.strictEqual(read(p.block).services.job.restart, 'no');
assert.ok(p.compose.endsWith(p.block.replace(/^services:\r?\n/, '')), 'preview block text is the text appended to the file');

// --- No .env yet: it is created with the new lines only.
p = plan(stack, null, stage);
assert.strictEqual(p.env, "TAG_BETA_BACKEND=stage-12\nBETA_BACKEND_DB_PASSWORD='p$ss #1'\n");

// --- Collisions: a variable set to another value is refused, never overwritten.
assert.throws(() => plan(stack, 'TAG_BETA_BACKEND=stage-11\n', stage), /TAG_BETA_BACKEND is already set in \.env to a different value/);
// An existing secret variable is refused whatever its value, with one message, so a dry run
// cannot be used to test guesses against it.
const secretRefusal = (envText) => {
  try { plan(stack, envText, stage); } catch (err) { return err.message; }
  return null;
};
const sameValue = secretRefusal("BETA_BACKEND_DB_PASSWORD='p$ss #1'\n");
const otherValue = secretRefusal('BETA_BACKEND_DB_PASSWORD=other\n');
assert.match(sameValue, /BETA_BACKEND_DB_PASSWORD is already set in \.env; nothing was written/);
assert.strictEqual(sameValue, otherValue, 'same refusal whether the guess matches or not');
assert.ok(!sameValue.includes('p$ss') && !otherValue.includes('other'), 'never echoes a value');
// A leftover TAG_ variable nobody references, holding exactly the tag, is reused.
const tagOnly = { ...stage, environment: [] };
p = plan(stack, 'TAG_BETA_BACKEND=stage-12\n', tagOnly);
assert.strictEqual(p.env, null, 'nothing new for .env: it is not written');
assert.deepStrictEqual(p.envLines.map((l) => l.reused), [true]);
assert.strictEqual(plan(stack, "TAG_BETA_BACKEND='stage-12'\n", tagOnly).env, null, 'single-quoted same text is reused');
p = plan(stack, 'TAG_BETA_BACKEND=stage-12\n', stage);
assert.strictEqual(p.env, "TAG_BETA_BACKEND=stage-12\nBETA_BACKEND_DB_PASSWORD='p$ss #1'\n", 'only the missing variable is added');

// --- Reuse compares the raw text: unquoted `a$B` is substituted by Compose, so it is not `a$B`.
const { sameEnvText, rawEnvValue } = require('./add-service');
const { envFileValue } = require('./compose');
assert.strictEqual(rawEnvValue('X_P=a$B\n', 'X_P'), 'a$B');
assert.strictEqual(sameEnvText(rawEnvValue('X_P=a$B\n', 'X_P'), 'a$B', envFileValue('X_P', 'a$B')), false);
assert.strictEqual(sameEnvText(rawEnvValue("X_P='a$B'\n", 'X_P'), 'a$B', envFileValue('X_P', 'a$B')), true);
assert.strictEqual(sameEnvText(rawEnvValue('X_P="a$B"\n', 'X_P'), 'a$B', envFileValue('X_P', 'a$B')), false, 'double quotes substitute too');

// --- Every assignment form Compose's .env reader accepts counts as "already set".
assert.strictEqual(rawEnvValue('export X_P=1\n', 'X_P'), '1');
assert.strictEqual(rawEnvValue('X_P: 1\n', 'X_P'), '1');
assert.strictEqual(rawEnvValue('X_P = 1\n', 'X_P'), '1');
assert.strictEqual(rawEnvValue('X_PX=1\nX_P_2=1\n', 'X_P'), null, 'other names do not match');
for (const line of ['BETA_BACKEND_DB_PASSWORD: other', 'export BETA_BACKEND_DB_PASSWORD=other', "BETA_BACKEND_DB_PASSWORD: 'p$ss #1'"]) {
  assert.throws(() => plan(stack, `${line}\n`, stage), /BETA_BACKEND_DB_PASSWORD is already set in \.env; nothing was written/, line);
}
assert.throws(() => plan(stack, 'TAG_BETA_BACKEND: stage-11\n', stage), /TAG_BETA_BACKEND is already set in \.env to a different value/);
assert.strictEqual(plan(stack, 'TAG_BETA_BACKEND: stage-12\n', { ...stage, environment: [] }).env, null, 'NAME: value with the same tag is reused');

// --- A variable the stack already reads is never reused or added, whatever .env holds.
const usesMyApp = 'services:\n  my-app:\n    image: reg/app:${TAG_MY_APP}\n';
assert.throws(() => plan(usesMyApp, 'TAG_MY_APP=1\n', { name: 'my_app', image: 'reg/app', tag: '1' }), /TAG_MY_APP could also be a variable of service my-app \(it owns TAG_MY_APP and MY_APP_\.\.\.\)/);
const otherUser = 'services:\n  api:\n    image: reg/api:${TAG_MY_APP}\n';
assert.throws(() => plan(otherUser, 'TAG_MY_APP=1\n', { name: 'my_app', image: 'reg/app', tag: '1' }), /TAG_MY_APP is already used by service api in this stack/);
const webDefault = 'services:\n  web:\n    image: reg/web:${TAG_WEB:-latest}\n';
assert.throws(() => plan(webDefault, null, { name: 'WEB', image: 'reg/web', tag: '2' }), /TAG_WEB could also be a variable of service web \(it owns TAG_WEB and WEB_\.\.\.\)/);
assert.throws(() => plan('services:\n  old:\n    image: reg/web:${TAG_WEB:-latest}\n', null, { name: 'WEB', image: 'reg/web', tag: '2' }), /TAG_WEB is already used by service old in this stack/, '${VAR:-default} with no .env line');
for (const ref of ['$TAG_NEW', '${TAG_NEW-x}', '${TAG_NEW:?missing}']) {
  assert.throws(() => plan(`services:\n  a:\n    image: reg/a:1\n    command: echo ${ref}\n`, null, { name: 'new', image: 'reg/n', tag: '1' }), /TAG_NEW is already used by service a/, ref);
}
assert.throws(() => plan('services:\n  a:\n    image: reg/a:1\n    environment:\n      - NEW_DB_PASSWORD\n', null,
  { name: 'new', image: 'reg/n', tag: '1', environment: [{ key: 'DB_PASSWORD', value: 'x', secret: true }] }), /NEW_DB_PASSWORD is already used by service a/, 'bare env entry');
assert.ok(plan('services:\n  a:\n    image: reg/a:1\n    command: echo $$TAG_NEW\n', null, { name: 'new', image: 'reg/n', tag: '1' }), '$$ is a literal, not a reference');
assert.throws(() => plan('services:\n  my-app:\n    image: r:1\n', null, { name: 'MY.APP', image: 'r', tag: '1' }), /TAG_MY_APP could also be a variable of service my-app/);

// --- Namespaces: only a variable this request writes is checked against the TAG_<P> / <P>_... of every other service.
const myApp = 'services:\n  my-app:\n    image: r:1\n';
const my = { name: 'my', image: 'r', tag: '1', environment: [{ key: 'APP_PASSWORD', value: 'x', secret: true }] };
assert.throws(() => plan(myApp, null, my), /MY_APP_PASSWORD could also be a variable of service my-app \(it owns TAG_MY_APP and MY_APP_\.\.\.\)/);
assert.ok(plan(myApp, null, { name: 'my', image: 'r', tag: '1' }), 'tag-only `my` next to `my-app`: TAG_MY is nobody else\'s');
const backend = 'services:\n  backend:\n    image: r:1\n';
assert.ok(plan(backend, null, { name: 'backend-worker', image: 'r', tag: '1' }), 'tag-only backend-worker next to backend (TAG_BACKEND_WORKER vs TAG_BACKEND)');
assert.throws(() => plan(backend, null, { name: 'backend-worker', image: 'r', tag: '1', environment: [{ key: 'PASSWORD', value: 'x', secret: true }] }),
  /BACKEND_WORKER_PASSWORD could also be a variable of service backend/, 'secret under the other prefix');
const worker = 'services:\n  backend-worker:\n    image: r:1\n';
assert.ok(plan(worker, null, { name: 'backend', image: 'r', tag: '1', environment: [{ key: 'PASSWORD', value: 'x', secret: true }] }), 'BACKEND_PASSWORD is not under BACKEND_WORKER_');
assert.throws(() => plan(worker, null, { name: 'backend', image: 'r', tag: '1', environment: [{ key: 'WORKER_TOKEN', value: 'x', secret: true }] }),
  /BACKEND_WORKER_TOKEN could also be a variable of service backend-worker/, 'the other way round');
assert.throws(() => plan('services:\n  tag:\n    image: r:1\n', null, { name: 'x', image: 'r', tag: '1' }), /TAG_X could also be a variable of service tag/, 'a service named tag owns TAG_*');
assert.ok(plan('services:\n  x:\n    image: r:1\n', null, { name: 'tag', image: 'r', tag: '1' }), 'TAG_TAG is not x\'s');
assert.ok(plan(myApp, null, { name: 'my', image: 'my:1' }), 'nothing for .env: no namespace rule');

// --- Bare build.args entries are filled from .env too.
const buildArgs = (args) => `services:\n  a:\n    image: r:1\n    build:\n      context: .\n      args:\n${args}`;
assert.throws(() => plan(buildArgs('        - TAG_NEW\n'), null, { name: 'new', image: 'r', tag: '1' }), /TAG_NEW is already used by service a/, 'list form');
assert.throws(() => plan(buildArgs('        TAG_NEW:\n'), null, { name: 'new', image: 'r', tag: '1' }), /TAG_NEW is already used by service a/, 'map form, null');
assert.ok(plan(buildArgs('        - TAG_NEW=1\n'), null, { name: 'new', image: 'r', tag: '1' }), 'a literal arg is not a reference');

// --- env_file that loads the stack's .env: every new .env variable would reach that service.
// The tag then goes inline (with a note), non-secret rows stay inline, and secret rows are refused.
const withEnvFile = (ef) => `services:\n  legacy:\n    image: r:1\n    env_file: ${ef}\n`;
const inlineTag = (ef, envText = null) => plan(withEnvFile(ef), envText, { name: 'new', image: 'reg/n', tag: '1', environment: [{ key: 'TZ', value: 'UTC', secret: false }] }, { composeDir: '/srv/app' });
for (const ef of ['.env', './.env', '[other.env, .env]', '[{path: ./.env, required: false}]', '/srv/app/.env', '${ENV_DIR}/.env', '$ENV_FILE', '[{path: "${CONF:-.}/app.env"}]']) {
  const p = inlineTag(ef, 'A=1\n');
  assert.deepStrictEqual(read(p.compose).services.new.image, 'reg/n:1', `${ef}: literal tag`);
  assert.deepStrictEqual(read(p.compose).services.new.environment, ['TZ=UTC'], `${ef}: inline env`);
  assert.strictEqual(p.env, null, `${ef}: .env untouched`);
  assert.deepStrictEqual(p.envLines, []);
  assert.match(p.note, /The tag is written inline \(image: reg\/n:1\) because service legacy loads it through env_file, so every new \.env variable would reach it too\./, ef);
  assert.throws(() => plan(withEnvFile(ef), null, { name: 'new', image: 'reg/n', tag: '1', environment: [{ key: 'DB_PASSWORD', value: 'x', secret: true }] }, { composeDir: '/srv/app' }),
    /This stack's \.env cannot hold secrets safely: service legacy loads it through env_file, so every new \.env variable would reach it too; nothing was written\. Keep DB_PASSWORD inline/, ef);
}
for (const ef of ['app.env', './config/.env', '/srv/other/.env', '[{path: secrets.env}]', 'app$$.env']) {
  const p = inlineTag(ef);
  assert.strictEqual(read(p.compose).services.new.image, 'reg/n:${TAG_NEW}', `${ef} is not the stack .env`);
  assert.strictEqual(p.note, null);
}

// --- The caller can say the .env is not usable (a detected stack whose working dir is not confirmed).
let pb = plan(stack, null, { name: 'det', image: 'reg/d', tag: '7' }, { envBlocked: 'Dockyard cannot confirm which .env project app reads' });
assert.strictEqual(read(pb.compose).services.det.image, 'reg/d:7');
assert.match(pb.note, /The tag is written inline \(image: reg\/d:7\) because Dockyard cannot confirm which \.env project app reads\./);
assert.throws(() => plan(stack, null, { name: 'det', image: 'reg/d', tag: '7', environment: [{ key: 'API_KEY', value: 'k', secret: true }] }, { envBlocked: 'Dockyard cannot confirm which .env project app reads' }),
  /cannot hold secrets safely: Dockyard cannot confirm which \.env project app reads; nothing was written/);

// --- Other compose files in the same directory read the same .env.
const sibling = { path: '/srv/app/docker-compose.admin.yml', content: 'services:\n  admin:\n    image: r:${TAG_NEW}\n' };
assert.throws(() => plan(stack, null, { name: 'new', image: 'r', tag: '1' }, { composeDir: '/srv/app', siblings: [sibling] }),
  /TAG_NEW is already used by service admin of \/srv\/app\/docker-compose\.admin\.yml/);
pb = plan(stack, null, { name: 'other', image: 'r', tag: '1' }, { composeDir: '/srv/app', siblings: [{ ...sibling, content: 'services:\n  admin:\n    image: r:1\n    env_file: .env\n' }] });
assert.match(pb.note, /because service admin of \/srv\/app\/docker-compose\.admin\.yml loads it through env_file/);
assert.throws(() => plan(stack, null, { name: 'admin', image: 'r', tag: '1' }, { composeDir: '/srv/app', siblings: [{ ...sibling, content: 'services:\n  admin:\n    image: r:1\n' }] }),
  /TAG_ADMIN could also be a variable of service admin of \/srv\/app\/docker-compose\.admin\.yml/, 'same name in a sibling file');
// Traefik router names in sibling files count too.
const routedSibling = { path: '/srv/app/docker-compose.edge.yml', content: 'services:\n  edge:\n    image: r:1\n    labels:\n      - traefik.http.services.api.loadbalancer.server.port=80\n' };
assert.throws(() => plan(stack, null, { name: 'api', image: 'r:1', traefik: { hosts: 'a.example.com', port: 80 } }, { composeDir: '/srv/app', siblings: [routedSibling] }),
  /Traefik router api is already used by service edge of \/srv\/app\/docker-compose\.edge\.yml/);
assert.ok(plan(stack, null, { name: 'api2', image: 'r:1', traefik: { hosts: 'a.example.com', port: 80 } }, { composeDir: '/srv/app', siblings: [routedSibling] }));

// --- A value .env cannot hold is refused (same rule as Update Env), without echoing it.
assert.throws(
  () => plan(stack, '', { ...stage, environment: [{ key: 'DB_PASSWORD', value: "it's", secret: true }] }),
  (err) => /BETA_BACKEND_DB_PASSWORD contains a single quote or a backslash/.test(err.message) && !err.message.includes("it's"),
);

// --- Duplicate service name (also through <<) and a router name another service uses.
assert.throws(() => plan(stack, null, { ...stage, name: 'web' }), /Service web already exists in this stack/);
const merged = 'x-base: &base\n  api: {image: a:1}\nservices:\n  <<: *base\n';
assert.throws(() => plan(merged, null, { name: 'api', image: 'a', tag: '2' }), /Service api already exists in this stack/);
const routed = 'services:\n  web:\n    image: web:1\n    labels:\n      - traefik.http.routers.api.rule=Host(`a.b`)\n';
assert.throws(() => plan(routed, null, { name: 'api', image: 'a', tag: '1', traefik: { hosts: 'x.y', port: 80 } }), /Traefik router api is already used by service web/);
assert.ok(plan(routed, null, { name: 'api', image: 'a', tag: '1' }), 'an internal service may share the name');

// --- Internal service: no Traefik labels at all; restart and ports as given.
p = plan(stack, null, { name: 'worker', image: 'reg/worker', tag: '3', restart: 'unless-stopped', ports: ['9000:9000'] });
assert.deepStrictEqual(read(p.compose).services.worker, {
  container_name: 'worker', image: 'reg/worker:${TAG_WORKER}', restart: 'unless-stopped',
  labels: ['com.dockyard.managed=true'], ports: ['9000:9000'],
});

// --- Rule and middleware variants.
const labelsOf = (traefik) => read(plan(stack, null, { name: 'app', image: 'a', tag: '1', traefik }).compose).services.app.labels;
assert.deepStrictEqual(labelsOf({ hosts: ['one.example.com'], port: '8080', middlewares: [] }), [
  'com.dockyard.managed=true',
  'traefik.enable=true',
  'traefik.http.routers.app.rule=Host(`one.example.com`)',
  'traefik.http.routers.app.entrypoints=websecure',
  'traefik.http.routers.app.tls=true',
  'traefik.http.services.app.loadbalancer.server.port=8080',
], 'no middlewares label when none is picked');
assert.ok(labelsOf({ hosts: 'one.example.com', pathPrefix: '/x', port: 80, middlewares: ['gzip@file', 'body-limit@file'] }).includes(
  'traefik.http.routers.app.middlewares=gzip@file,body-limit@file',
));
assert.ok(labelsOf({ hosts: 'one.example.com', pathPrefix: '/x', port: 80 }).includes('traefik.http.routers.app.rule=Host(`one.example.com`) && PathPrefix(`/x`)'));
assert.ok(labelsOf({ hosts: 'a.example.com,b.example.com', port: 80 }).includes('traefik.http.routers.app.rule=Host(`a.example.com`) || Host(`b.example.com`)'));

// --- Old request shape (literal image, env object) still works, all inline.
p = plan(stack, null, { name: 'api', image: 'api:1', environment: { TZ: 'UTC' } });
assert.strictEqual(read(p.compose).services.api.image, 'api:1');
assert.deepStrictEqual(read(p.compose).services.api.environment, ['TZ=UTC']);
assert.strictEqual(p.env, null);

// --- Validation.
const bad = (def, re) => assert.match(String(validateAddService(def)), re, JSON.stringify(def));
const base = { name: 'app', image: 'reg/app', tag: '1' };
bad({ ...base, name: 'a b' }, /Invalid service name/);
bad({ ...base, tag: 'bad tag' }, /Invalid image tag/);
bad({ ...base, tag: '-x' }, /Invalid image tag/);
bad({ ...base, image: 'reg/app:1' }, /without a tag/);
bad({ ...base, image: 'reg/app:${T}' }, /without a tag/);
bad({ ...base, image: 'reg/app@sha256:abc' }, /without a tag/);
assert.strictEqual(validateAddService({ ...base, image: 'reg.example:5000/app' }), null, 'registry port is not a tag');
assert.strictEqual(validateAddService({ ...base, image: '${IMAGE_HOST}/app' }), null, 'variable registry is fine');
bad({ ...base, environment: [{ key: '1X', value: '' }] }, /Invalid environment key/);
bad({ ...base, environment: [{ key: 'A', value: '1' }, { key: 'A', value: '2' }] }, /given twice/);
bad({ ...base, environment: [{ key: 'A', value: 'x\ny', secret: true }] }, /newline/);
bad({ ...base, environment: [{ key: 'db.pass', value: 'x', secret: true }, { key: 'DB_PASS', value: 'y', secret: true }] }, /APP_DB_PASS, which another entry/);
bad({ ...base, name: '1app', environment: [{ key: 'K', value: 'x', secret: true }] }, /starting with a digit/);
assert.strictEqual(validateAddService({ ...base, name: '1app', environment: [{ key: 'K', value: 'x' }] }), null, 'inline values are fine for such a name');
const tr = (traefik) => ({ ...base, traefik: { hosts: 'a.example.com', port: 80, ...traefik } });
bad(tr({ hosts: '' }), /at least one host/);
bad(tr({ hosts: [123] }), /hosts must be a comma-separated string or a list of strings/);
bad(tr({ hosts: ['a.example.com', null] }), /list of strings/);
bad(tr({ hosts: { a: 1 } }), /list of strings/);
bad(tr({ hosts: 'a.example.com, bad_host' }), /invalid host bad_host/);
bad(tr({ hosts: 'a.example.com`) || Host(`evil' }), /invalid host/);
bad(tr({ hosts: '-a.example.com' }), /invalid host/);
bad(tr({ port: 0 }), /1 to 65535/);
bad(tr({ port: 65536 }), /1 to 65535/);
bad(tr({ port: '80a' }), /1 to 65535/);
bad(tr({ port: '' }), /1 to 65535/);
bad(tr({ pathPrefix: 'api' }), /path prefix must start with \//);
bad(tr({ pathPrefix: '/a`b' }), /path prefix/);
bad(tr({ pathPrefix: '/${X}' }), /path prefix/);
bad(tr({ middlewares: ['strip-api@file'] }), /needs a path prefix/);
bad(tr({ middlewares: ['evil@file'] }), /unknown middleware/);
bad({ ...tr({}), name: 'my.app' }, /cannot contain a dot/);
assert.strictEqual(validateAddService(tr({ hosts: ['a.example.com', 'b.example.com'], pathPrefix: '/api/', port: '9901', middlewares: ['strip-api@file'] })), null);

console.log('add-service planner tests passed');
