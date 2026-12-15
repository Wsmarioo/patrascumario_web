# Web Studio session report · 15 December 2026

> **Publication update, 15 December.** This document records the earlier handoff. Both repositories now include the full sandbox history on `codex/local-review-20261214`. The branch tips include history and documentation updates. The tested application revisions remain Studio `00618ab4` and demos `2ad6379`. See [local setup](../../review/START.md).

**Handoff to Scout. Recurring work stopped by owner request. Release decision remains no-go.** The last completed run was the 13:16 UTC audit. No further audit or design slot is queued by this handoff. See the [research index](ASTRA_RESEARCH_INDEX_2026-12-15.md) for exact revisions, startup and evidence.

## Which version to use

- **Published rehearsal** on `codex/local-review-20261214` has application code at `ffb3abf5ae49664e6adbf13f779936c97917f99e`. This handoff adds two documents only. Pulling this branch does not install any of the later fixes below.
- **Frozen candidate** in `Web-Studio-RC-20261215.zip` preserves the earlier decision point. Both local repositories used `codex/rc-1215`. It predates the latest deletion safeguard.
- **Latest tested pair** in `Web-Studio-Review-1316.zip` is the reference for any newly authorized evaluation. It includes the frozen work, newer Studio fixes and the latest demo layouts. Keep it separate until the owner selects a candidate.
- **Private design preview** is a restricted static copy of the 12:16 demo work. It disables outgoing actions. It has no Studio backend and proves nothing about deployed bookings or authentication. The local review kit has simulated forms and may contain external contact links. Leave them unopened.

## What changed, in order

All changes in this section are sandbox work relative to the published rehearsal.

1. **Dec 14 through candidate freeze · P1 data integrity.** Bound CSV confirmation to the reviewed input. Required reconciliation when duplicates would conceal opt-outs or prior contact. Kept warnings visible and replaced preview estimates with confirmed outcomes. Invalidated stale approvals after suppression, manual revocation, conflicts and uncertain saves across tabs. Protected unsaved notes through refresh, locked in-flight saves and guarded stale inquiry edits and archives. Local startup now stops on an occupied port. Studio and demo layouts use gray reserved spaces. Demo bookings remained local.
2. **After freeze · validation and mobile.** Demo forms now reject whitespace-only required values. The phone hub exposes destinations and languages. Studio at 05:16 began catching blank business names and invalid listing links before submission, preserving input and focusing the localized correction.
3. **07:16–11:16 · P1 CSV and P2 confirmation.** Pending or failed file reads could leave the wrong input ready for preview. The dashboard waits for the read and respects a pasted replacement. A successful inquiry receipt could remain visible while drafting a different request. Editing clears it. An unchanged retry retains its submission identity.
4. **Through 12:16 · phone feedback.** The owner wanted a lighter, more modern clinic with clearer booking, some of the earlier barber style in both languages, and more character in workshop typography without hiding prices. The design work restored barber gold, emphasized clinic visit choices and restyled Auto/Moto headings. Later changes improved enlarged text, short landscape screens, Back/Forward service selection and localized name errors. Keep gray placeholders, no new images, dependencies or unsupported claims. Pricing clarity was an open review question when work stopped.
5. **13:16 · P1 inquiry loss.** On Studio `5489bf83`, a stale dashboard view could delete an inquiry after a newer note was saved. Studio `00618ab4` now checks the previous status and note atomically on deletion. A stale or missing snapshot returns HTTP 409. Refresh and compare before deciding again. The two-tab regression retained the inquiry and note, then allowed a reviewed deletion. No schema change. The published and frozen copies lack this fix.

## Operating boundary

Use synthetic fixtures only. Qualification and outreach eligibility are independent. Keep opt-outs and prior contact history through imports and merges. Only the owner selects an eligible record and explicitly hands it off for research and copy-ready text. The owner reviews and sends manually. Messenger and Gmail are copy-only. WhatsApp may prefill only for eligible contacts and never sends automatically. No provider drafts, delivery, schedules or real contact during review.

## Next decisions and stop conditions

1. Keep automation stopped. Obtain the private 13:16 kit through an authorized channel if needed. Verify both hashes before relying on its evidence. Ask the owner which pair to promote before changing code, branches or environments.
2. **Staging needs separate authorization.** Verify isolated routes, Worker identities, branch controls, Access policy and secret provisioning. Both staging configs still need a verified shared staging D1 distinct from production. Keep schedules, provider delivery, sync and runtime generation off. Confirm Access forwards the deletion request body and rejects signed-out sessions.
3. **Rehearse recovery first.** Record compatible Worker versions, freeze writes for an authorized backup, encrypt it outside the checkouts and prove restoration in isolation. Compare IDs, counts, notes, suppressions, contacts, outbox and action history. Studio owns migrations. Inspect both historical ledger variants around 0005, apply only pending migrations through 0008 on the isolated restore and check integrity, foreign keys, review flags and eligibility. Stop on unexplained differences.
4. **Prove rollback.** Migration 0006 retired tables used by older Workers. Rolling back code cannot undo database changes. Keep delivery off, halt CRM writes, verify a compatible inbound-only fallback and reconcile later inquiries and opt-outs before any authorized binding switch. Never replace active data with a stale snapshot.
5. **No-go until documented staging success and separate owner approval for production.** Require synthetic retry, notes, deletion, CSV, access, delivery-off and booking checks on the selected pair. Local results do not establish Cloudflare readiness. This report authorizes no deployment.
