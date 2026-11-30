// Which stack rows had containers in each server's latest containers poll (hidden rows
// included). Settings uses it before deleting a detected stack: one that still has containers
// would be detected again on the next poll, so it is hidden instead.
const MAX_AGE_MS = 2 * 60 * 1000;
const latest = new Map(); // serverId -> { at, ids: Set<rowId> }

function recordOccupied(serverId, rowIds, now = Date.now()) {
  latest.set(Number(serverId), { at: now, ids: new Set(rowIds.map(Number)) });
}

// After a failed poll nothing is known about the server's containers.
function clearOccupied(serverId) {
  latest.delete(Number(serverId));
}

// true / false from a poll in the last two minutes, null when there is none.
function rowHasContainers(serverId, rowId, now = Date.now()) {
  const entry = latest.get(Number(serverId));
  if (!entry || now - entry.at > MAX_AGE_MS) return null;
  return entry.ids.has(Number(rowId));
}

module.exports = { recordOccupied, clearOccupied, rowHasContainers };
