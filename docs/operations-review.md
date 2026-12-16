# Dockyard: what can I trust, and what changed?

Scope: frontend workflow review against master at 43b846d. The backend review was static; no servers, SSH sessions, Docker daemons or external integrations were used. This is not a certification of live operations.

## In this change

- A route switch drops environment-specific container state, selection and add-service drafts. A failed refresh of the *same* environment still retains its last known data.
- The overview distinguishes configuration failure, inaccessible environments and incomplete stack listings from a successful empty result. Recovery links remain visible even when no rows match. Missing rows in incomplete snapshots are unknown, not "not deployed".
- The clock is isolated from the grid. One drift pass per row feeds both filter and keyboard/button actions. A stale present cell breaks the promotion chain.
- The bulk bar runs in order under the existing confirmation policy. Successful rows leave the selection; failed rows can be reviewed before another attempt. There is no automatic retry. An ambiguous response is not proof of failure: review the refreshed state and history before repeating an operation.
- A batch of N operations schedules two query invalidations instead of 2N. This is a client-side count, not a measured network speedup. It matters because the server listing in backend/routes/servers.js reads manual stacks and host inventory. Background polling still runs normally.
- Secondary pages and individual settings panels load on demand. Workbox still precaches the shell, so a smaller entry bundle does not mean a smaller offline install.

## Next delivery slices (not implemented here)

1. **Before sharing beyond a trusted operator:** verify user identity at the server boundary. Separate viewer and operator access by environment, and add the operator to existing audit events. The README currently notes that there are no user accounts; keep the dashboard private. UI confirmations are not authorization.
2. **Change review:** show a redacted plan listing the environment, stack, services, and before/after tags. Require approval of that exact plan, bind it to the observed revision, and reject an expired or changed revision rather than silently applying a different plan. Never include raw environment values. Mock acceptance check: edit the snapshot between preview and confirmation; no write should run.
3. **Recovery:** group existing history by operation ID and display per-service results including "outcome unknown". Add post-change health verification and offer a verified rollback preview where reversible. Existing compose file validation and guarded restoration in backend/services/compose-apply.js do not guarantee runtime health. Do not silently retry an uncertain operation.
4. **If multiple writers or replicas are needed:** retain the per-stack ordering in backend/services/stack-lock.js, but coordinate through a shared, conflict-aware queue keyed by stable host and stack identity. The current lock is process-local. Test two competing plans against a fake adapter before considering a rollout.

Do not replace the typed production confirmation, or add a general-purpose remote command endpoint. Keep the next release focused on change review and recovery rather than additional integrations.
