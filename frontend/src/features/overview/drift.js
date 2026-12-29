// Only compare adjacent *present* services in promotion order. A stale cell
// breaks the chain: never promote into it, from it, or past it.
export function computeDrift(row, envOrder) {
  const drift = {};
  let upstream = null;
  for (const env of envOrder) {
    const cell = row.cells[env];
    if (cell?.kind !== 'present') continue;
    if (cell.stale) {
      upstream = null;
      continue;
    }
    if (upstream && upstream.tag !== cell.tag) {
      drift[env] = { upstreamEnv: upstream.env, upstreamTag: upstream.tag };
    }
    upstream = { env, tag: cell.tag };
  }
  return drift;
}
