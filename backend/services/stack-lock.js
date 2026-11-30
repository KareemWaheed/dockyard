const path = require('path').posix;

// In-process lock per stack: actions that read, rewrite and redeploy a stack's files run
// one after the other, so two overlapping edits never compute from the same stale read
// or roll back each other's writes. Only guards this Dockyard process, not other writers.
const tails = new Map(); // key -> promise that settles when the last queued holder is done

async function withStackLock(key, fn) {
  const previous = tails.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  tails.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

// Several env rows may point at one machine: they are told apart by their host text (trimmed,
// lowercased; an IP and a hostname of one machine still differ).
function hostKey(server) {
  return String((server && server.host) || '').trim().toLowerCase();
}

// The compose file and the .env next to it belong to the stack directory, so two compose
// files in one directory (sharing a .env) share a lock, whichever env row they are under.
function stackLockKey(server, stackPath) {
  // A server row, never an env name: a string has no .host and would put every host under one key.
  if (!server || typeof server !== 'object') throw new TypeError('stackLockKey needs the server row');
  // normalize: `/opt/app//dc.yml` and `/opt/app/./dc.yml` are the same stack as `/opt/app/dc.yml`.
  return `${hostKey(server)}\0${path.dirname(path.normalize(stackPath))}`;
}

module.exports = { withStackLock, stackLockKey, hostKey };
