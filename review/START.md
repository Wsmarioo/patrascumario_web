# Web Studio local review · 15 December 2026

Use a fresh folder with Git, Node 24 and Python 3. Clone the two review branches side by side. These include the 13:16 Studio changes and 12:16 demo layouts. The [research index](../docs/review/ASTRA_RESEARCH_INDEX_2026-12-15.md) records the original tested revisions.

Terminal A

```sh
git clone --branch codex/local-review-20261214 --single-branch https://github.com/Wsmarioo/patrascumario_web.git
git clone --branch codex/local-review-20261214 --single-branch https://github.com/Wsmarioo/web_studio_demos.git
cd patrascumario_web
npm ci --no-audit --no-fund
node scripts/local_review.mjs
```

With a populated dependency cache, add `--offline` to `npm ci`. In terminal B, from the folder containing both clones, run

```sh
python3 -m http.server 8892 --bind 127.0.0.1 --directory web_studio_demos/templates
```

Open [Studio](http://127.0.0.1:8787/), [local admin](http://127.0.0.1:8787/admin) and [demo hub](http://127.0.0.1:8892/). Local admin needs no login. Use fictional data only, leave external links alone and keep provider jobs off. The first simulated receipt failure is intentional. Retry unchanged and expect one record. Ctrl+C stops each server and the Studio runner discards its temporary database.

## Archived bundle walkthrough · December 14


Use the two private Git bundles in the review ZIP. Extract it to a fresh folder. Run these commands there with Git and Node 24. Keep the bundles private. No GitHub login, Cloudflare account, API keys or provider credentials are needed. Do not run deployment commands.

```sh
git clone -b codex/local-review-20261214 ./studio.bundle patrascumario_web
git clone -b codex/local-review-20261214 ./demos.bundle web_studio_demos
cd patrascumario_web
npm ci --offline --no-audit --no-fund
node scripts/local_review.mjs
```

Offline install requires the locked npm packages cached for your OS. If the cache is empty, a normal dependency install with `npm ci --no-audit --no-fund` requires network access before rehearsal. If the pinned dependencies are already installed, skip installation. Only the studio checkout runs. The demos checkout is for review, with no automation service running.

Wait for Wrangler’s ready line. Open [Studio](http://127.0.0.1:8787/) and [Admin](http://127.0.0.1:8787/admin) in the same browser. Admin opens directly through the local-only test configuration. Use a private window on your own machine. Never expose this port. Keep the terminal open. Ctrl+C stops the server and removes the temporary database. Restart to reset. Use fictional inputs only. Stay on loopback, leave external links and automation controls untouched.

## 1 • Inquiry, 10 minutes

Choose UK and Email. Enter **Copper Test Studio**, listing `https://copper.example.test/`, email `hello@copper.example.test`, notes **Saturday preview**. Submit once. This review server deliberately hides the first successful confirmation. Expect a receipt warning with the form intact. Submit again in the same tab without changing anything. Expect success and a cleared form. Open or refresh Admin → Inquiries. Expect exactly one row. A refresh of the public page, a changed request, or a new submission after success is a separate request. The retry token lives only in this open form.

## 2 • Admin and CSV, 15 minutes

1. In the Copper row, save **Check Saturday hours** in Admin notes. Reload and check it persisted.
2. In Suppressions, add `quiet@example.test` with Email and `opt_out`. Do this before import. A status label alone is insufficient for contact-wide suppression.
3. Leads → Import CSV → upload `review/leads.csv` from the studio checkout → Preview import. Expect 3 total, 2 valid, 1 duplicate, 0 invalid, 1 suppressed. The suppressed row is retained for history. Confirm once. Expect two records and zero eligible.
4. Check Quiet Test Cuts is Opted Out and unchecked. Leave it alone. Review Lantern Test Barbers, Bristol, GB. Its score of 55 and Qualified status do not grant permission.
5. Only on Lantern, choose `inbound_request`, enter **Fictional fixture A requested an email preview** as evidence, check Outreach eligible and Save. Reload and reopen Leads. Expect one eligible, with Quiet still excluded. Never apply fixture evidence to real contacts.

## 3 • Manual handoff, 10 minutes

Choose Lantern only. Verify its email, fictional request, eligibility and absence of prior contact or suppression. Explicitly hand off that one record by opening `review/handoff.md` as the simulated agent response. Check the recipient and two facts against CSV row A. Copy just the draft to a temporary local text editor. Do not open a mailbox, send, mark sent or activate any provider. Delete the editor copy after review.

## 4 • Triage, 10 minutes

Record screen, action, expected, actual and optional screenshot. Treat duplicates, lost notes, suppression failures, unexpected sends or credential prompts as blockers. Record wording, spacing and future design ideas separately. Stop with Ctrl+C.

### Release gates outside this rehearsal

- Verify Cloudflare Workers Builds branch filters for the site, automation Worker and demo hub before publishing anything. Disabled preview URLs alone do not prove safe branch builds.
- Rehearse against an isolated authorized staging restore with owner approval. Check migration history, old Worker compatibility, data reconciliation, Access, rate-limit secret, rollback and external flags before any production decision.
- Local tests do not verify deployed behavior, external messaging or live agent generation. The simulated lost response exists only in the review entry point. No schema change is needed for retry handling.
