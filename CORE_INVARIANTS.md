# Web Studio core invariants

The studio Worker owns D1 migrations. The current action type records dry-run preparation only. A future sender requires a separate architectural review.

| Boundary | Guarantee and required entry point |
|---|---|
| Identity and decisions | Use `canonicalizeContact`, `validateLeadInput` and the CRM API. Qualification is independent of permission. Provide the current lead version on every PATCH. Approval needs an exact recipient, channel, market, explicit basis and owner evidence. Changing the recipient, channel or market clears approval. Reapprove in a separate request. |
| Opt-outs | Insert canonical suppressions through the CRM API. Phone and WhatsApp share suppression matching. An opt-out revokes matching decisions in the same database statement. The reservation query and database guard both consult the current state. Removing suppression never restores an old decision. |
| Reservations | Use `runAutomationBatch`. A successful insert into the action ledger consumes one UTC-day quota unit. The same lead or recipient/channel cannot receive a second reservation that day. An aborted statement consumes zero. Historical reservations are immutable. |
| Notifications | Intake and its outbox event commit together. Only the dispatcher can claim an attempt. A 429 can retry after its persisted delay, at most three total attempts. Unknown results and expired sending leases require reconciliation. Disabled-period events stay held. A local or test runtime and the admin test button produce no provider delivery. |
| Trust | Verify admin reads and writes with `canAccessAdmin`. Use `hasSameOrigin` for mutations, bound queries for data, text rendering and bounded JSON readers. Require trusted Cloudflare IP metadata and a secret rate-limit key in production. |
| Test isolation | Use the dedicated local config, disposable runner, fixed fake transport and per-run identity handshake. Use synthetic data. Keep API keys, mailbox data and production D1 outside tests. |

## Ownership and extension points

Protected code includes migrations, the CRM validators and approval updates, reservation SQL, notification outbox, Access and Worker routing, local/test config, and the integration runner. Architectural review is required for changes to identity, eligibility evidence, opt-outs, action types, recipient selection, provider transport, access rules, retry semantics, quota accounting, retention of operational history or migrations. A privileged database administrator can change the schema. Application guarantees assume control of those credentials.

Routine features may add dashboard views, read-only reports, reviewed import mappings and unprivileged draft generators. Use the existing authenticated APIs. AI output is untrusted input. A draft can never approve itself. Gmail synchronization needs stable provider IDs, cursor recovery and reconciliation before enabling any sender. Recheck approval and suppression at the eventual provider boundary.

## Migration and validation

Preserve IDs, contact history, evidence and opt-outs. Record ambiguous matches for owner review. New work adds forward migrations. The coordinated 0005/0006 compatibility change is documented in README. Review any change to an already issued migration against both recorded and pending migration ledgers.

Run `npm run check`, `npm test`, `npm run test:integration` and the Chromium regression for dashboard changes. Core tests must cover historical conflicts, blocked approvals, revision races, suppression, interrupted reservation, UTC rollover, concurrent claims, provider uncertainty, disabled alerts and intake rollback. Rehearse upgrades on a separate restored database before release.
