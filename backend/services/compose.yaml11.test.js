const assert = require('assert');
const YAML = require('yaml');
const { addEnvVarToCompose, setManagedLabelInCompose, appendService, updateImageInCompose } = require('./compose');

// Docker Compose (go-yaml) reads `0440` as octal 288 and `yes` as true; a rewrite must keep that.
const read11 = (text) => YAML.parse(text, { version: '1.1' });

const stack = [
  'services:',
  '  web:',
  '    image: web:1',
  '    user: "1000"',
  '    configs:',
  '      - source: app',
  '        target: /etc/app.conf',
  '        mode: 0440',
  '    ports:',
  '      - 8080:80',
  '      - 1:20',
  '    environment:',
  '      A: "1"',
  '    tty: yes',
  'configs:',
  '  app:',
  '    file: ./app.conf',
  '',
].join('\n');

const edits = {
  'toggle-managed': () => setManagedLabelInCompose(stack, 'web', true),
  'add env key': () => addEnvVarToCompose(stack, 'web', 'B', '2'),
  'add service': () => appendService(stack, { name: 'api', image: 'api:1' }),
};
for (const [label, edit] of Object.entries(edits)) {
  const out = edit();
  assert.match(out, /^ {8}mode: 0440$/m, `${label}: octal mode written back as 0440`);
  const svc = read11(out).services.web;
  assert.strictEqual(svc.configs[0].mode, 0o440, `${label}: mode still means 0440 (288)`);
  assert.strictEqual(svc.tty, true, `${label}: yes still a boolean`);
  // go-yaml has no sexagesimal numbers: ports stay as written, not rewritten as 01:20.
  assert.match(out, /^ {6}- 8080:80\n {6}- 1:20$/m, `${label}: ports kept as written`);
}

// Numbers, dates, booleans and nulls are written back with their own text on a structural
// rewrite: re-formatting could lose precision that the parsed-value check cannot see.
for (const v of ['12345678901234567890', '2001-12-14t21:59:43.10-05:00', '1e400', '0.1000000000000000055511151231257827', '0x1F', '1_000', '.5', '1.10', '-.inf', 'NULL', 'On', '~']) {
  const src = `services:\n  web:\n    environment:\n      ID: ${v}\n`;
  assert.strictEqual(addEnvVarToCompose(src, 'web', 'B', 'x'), `${src}      B: x\n`, `${v} kept as written`);
}

// A value that YAML 1.1 reads as a boolean or octal is quoted when written plain.
const yesOut = addEnvVarToCompose('services:\n  web:\n    environment:\n      A: x\n', 'web', 'A', 'yes');
assert.strictEqual(read11(yesOut).services.web.environment.A, 'yes', 'yes written as a string');
const octOut = addEnvVarToCompose('services:\n  web:\n    environment:\n      A: x\n', 'web', 'A', '0755');
assert.strictEqual(read11(octOut).services.web.environment.A, '0755', '0755 written as a string');
// go-yaml v3 also reads 0o17 as a number (YAML 1.2 rules): quoted too.
assert.match(addEnvVarToCompose('services:\n  web:\n    environment:\n      A: x\n', 'web', 'A', '0o17'), /A: "0o17"/);

// If writing the document back would change anything but the edit, nothing is returned.
// Simulate the YAML 1.2 bug (0440 written as 440) by tampering with the serialiser.
const realToString = YAML.Document.prototype.toString;
YAML.Document.prototype.toString = function (...args) { return realToString.apply(this, args).replace('0440', '440'); };
try {
  assert.throws(() => setManagedLabelInCompose(stack, 'web', true), /would change other settings too; nothing was written/);
  assert.throws(() => addEnvVarToCompose(stack, 'web', 'B', '2'), /would change other settings too/);
  assert.throws(() => appendService(stack, { name: 'api', image: 'api:1' }), /would change other settings too/);
} finally {
  YAML.Document.prototype.toString = realToString;
}

// CRLF files stay CRLF after a structural rewrite (and after an in-place edit).
const crlf = 'services:\r\n  web:\r\n    image: web:1 # pinned\r\n    environment:\r\n      - A=1\r\n';
for (const [label, out] of [
  ['append env', addEnvVarToCompose(crlf, 'web', 'B', '2')],
  ['replace env', addEnvVarToCompose(crlf, 'web', 'A', '2')],
  ['toggle-managed', setManagedLabelInCompose(crlf, 'web', true)],
  ['add service', appendService(crlf, { name: 'api', image: 'api:1' })],
  ['update tag', updateImageInCompose(crlf, 'web', '2')],
]) {
  assert.ok(!/[^\r]\n/.test(out), `${label}: every line ends with \\r\\n: ${JSON.stringify(out)}`);
  assert.ok(out.includes('# pinned\r\n'), `${label}: comment kept`);
}
assert.strictEqual(
  addEnvVarToCompose(crlf, 'web', 'B', '2'),
  'services:\r\n  web:\r\n    image: web:1 # pinned\r\n    environment:\r\n      - A=1\r\n      - B=2\r\n',
);

console.log('compose YAML 1.1 tests passed');
