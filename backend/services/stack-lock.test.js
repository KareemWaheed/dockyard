const assert = require('assert');
const { withStackLock, stackLockKey } = require('./stack-lock');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // Two overlapping calls on one key run one after the other, in call order.
  const log = [];
  const job = (name, ms) => async () => { log.push(`${name} start`); await tick(ms); log.push(`${name} end`); return name; };
  const results = await Promise.all([withStackLock('k', job('a', 30)), withStackLock('k', job('b', 1)), withStackLock('k', job('c', 1))]);
  assert.deepStrictEqual(results, ['a', 'b', 'c']);
  assert.deepStrictEqual(log, ['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);

  // Different keys do not wait for each other.
  log.length = 0;
  await Promise.all([withStackLock('x', job('x', 30)), withStackLock('y', job('y', 1))]);
  assert.deepStrictEqual(log, ['x start', 'y start', 'y end', 'x end']);

  // A failing holder releases the lock and its error reaches only its own caller.
  log.length = 0;
  const failing = withStackLock('k', async () => { log.push('fail start'); await tick(10); throw new Error('boom'); });
  const after = withStackLock('k', job('after', 1));
  await assert.rejects(failing, /boom/);
  assert.strictEqual(await after, 'after');
  assert.deepStrictEqual(log, ['fail start', 'after start', 'after end']);

  // Keys: per host and stack directory (the .env lives there); env rows on one host share them.
  const stage = { host: 'h1' };
  assert.strictEqual(stackLockKey(stage, '/srv/a/docker-compose.yml'), stackLockKey(stage, '/srv/a/other.yml'));
  assert.notStrictEqual(stackLockKey(stage, '/srv/a/docker-compose.yml'), stackLockKey({ host: 'h2' }, '/srv/a/docker-compose.yml'));
  assert.notStrictEqual(stackLockKey(stage, '/srv/a/docker-compose.yml'), stackLockKey(stage, '/srv/b/docker-compose.yml'));
  assert.strictEqual(stackLockKey(stage, '/srv/a/docker-compose.yml'), stackLockKey({ host: ' H1 ' }, '/srv/a/x.yml'), 'another env row on the same host');

  // an env name instead of the server row is refused (a string has no .host: every host would share one key)
  assert.throws(() => stackLockKey('stage', '/srv/a/docker-compose.yml'), /needs the server row/);

  for (const alias of ['/opt/app//dc.yml', '/opt/app/./dc.yml', '/opt/x/../app/dc.yml']) {
    assert.strictEqual(stackLockKey(stage, alias), stackLockKey(stage, '/opt/app/dc.yml'), alias);
  }

  console.log('stack-lock tests passed');
})().catch((err) => { console.error(err); process.exit(1); });
