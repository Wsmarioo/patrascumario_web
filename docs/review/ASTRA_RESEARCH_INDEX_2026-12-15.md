# Web Studio research index · 15 December 2026

> **Publication update, 15 December.** This document records the earlier handoff. Both repositories now include the full sandbox history on `codex/local-review-20261214`. The branch tips include history and documentation updates. The tested application revisions remain Studio `00618ab4` and demos `2ad6379`. See [local setup](../../review/START.md).

Read the [session report](ASTRA_SESSION_REPORT_2026-12-15.md) first. These are historical results from sandbox rehearsals. The documentation handoff did not rerun the suites. Archive names identify private artifacts and do not imply GitHub availability.

## Revision ledger

| Artifact | patrascumario_web | web_studio_demos |
| --- | --- | --- |
| Web-Studio-Review-20261214.zip · original Studio baseline | `ffb3abf5ae49664e6adbf13f779936c97917f99e` | `5ab9e2ada723d7c2fda735fea088b122c614544a` |
| Web-Studio-RC-20261215.zip · frozen | `ba9ddb06ae34b6de9a6fcfa25bbceda6f32e3e69` | `7ac8e8bfbf908c4573ec8c522d80346b32e533c8` |
| Web-Studio-Review-0716.zip | `801bcf6d6243a5d34d81111f3588ee6a8252fb83` | `28dcf6b328511726009a1c8829c2f6cdf429bfb9` |
| Web-Studio-Review-0916.zip | `1be8f82fc9c8b088ff81bab17957492dc280f71e` | `79f44b9a35d860dec4acf8cbe7c175e409165156` |
| Web-Studio-Review-1116.zip | `5489bf83cd277dbcebeedfadd630410b3371f353` | `a6726a0ad308dbf37e872a8954d9d607929285bf` |
| **Web-Studio-Review-1316.zip** | `00618ab484f98901f9e419c79ffafd0affc1658a` | `2ad637999f6f088b11f10eb02f773e4ca6e54d3e` |

- `validation-1215.bundle` isolates the demo validation change at `ba2ce9df4516fba55a7a1504756cf09f3be7a6af`.
- Earlier combined design `f9601026a765c535ec5cf6034dc3b2e02e031e7e` preceded the owner-feedback revision `658505bffde164d54f233fb9cdb91881ea1a921b`. The final design source is `phone-1216.bundle` at the 13:16 demos SHA. `Phone-Review-1216.zip` contains restricted static output.
- The 13:16 archive contains `START.md` (timed walkthrough), `EVIDENCE.md` (results and gates), `SHA256SUMS` and both Git bundles. Earlier branch guidance lives in [review/START.md](../../review/START.md) and [review/handoff.md](../../review/handoff.md). Read [project invariants](../../CORE_INVARIANTS.md) before future changes.

## Clean local restart for an authorized review

Use a fresh empty directory, Git, Linux, Node 24, Python 3 and a populated offline npm cache. Start with the verified ZIP in this directory. Stop on checksum or revision mismatch, missing cache or occupied ports. Do not substitute a remote configuration.

```sh
set -e
unzip Web-Studio-Review-1316.zip
sha256sum -c SHA256SUMS
git clone -b codex/inquiry-delete-1316 ./patrascumario_web.bundle patrascumario_web
git clone -b codex/error-focus-1216 ./web_studio_demos.bundle web_studio_demos
test "$(git -C patrascumario_web rev-parse HEAD)" = 00618ab484f98901f9e419c79ffafd0affc1658a
test "$(git -C web_studio_demos rev-parse HEAD)" = 2ad637999f6f088b11f10eb02f773e4ca6e54d3e
cd patrascumario_web
export WRANGLER_SEND_METRICS=false npm_config_offline=true
npm ci --offline --no-audit --no-fund
node scripts/local_review.mjs
```

In another terminal from the extraction directory run the following.

```sh
python3 -m http.server 8892 --bind 127.0.0.1 --directory web_studio_demos/templates
```

Use a fresh private browser window. Studio runs at `http://127.0.0.1:8787/`, local test admin at `/admin` on that origin without credentials, and demos at `http://127.0.0.1:8892/`. Stop if prompted for a real account. Follow the kit's synthetic walkthrough. Allow 5 minutes for setup, 10 for retry, 8 for notes, 12 for CSV, 5 for manual review, 15 for demos and 5 for the decision. Stop both servers with Ctrl+C. The Studio runner discards disposable data.

## Evidence map

Run only under new authorization, serially with local fixtures and outbound traffic disabled. Use a compatible Chromium executable for the browser checks. Keep the two repositories side by side.

| Scope | Commands or evidence | Last recorded result |
| --- | --- | --- |
| Studio root | `npm run check`, `npm test`, `npm run test:browser`, `npm run test:integration` | 19 syntax checks, 28 standalone passes, 6 fixture-dependent skips, dashboard Chromium passed, 17 integration passes. An earlier concurrent browser timeout cleared in serial runs. |
| Studio intake and admin | `src/inquiries.js`, `public/dashboard_script.js`, `tests/studio.test.mjs` in the latest bundle | Eight localized corrections. Simulated lost confirmation, unchanged retry, one row, receipt cleared on edit, note reload and stale-delete protection passed. Three signed-out local checks returned 403. |
| CSV and manual approval | Dashboard fixtures and kit walkthrough | Three rows, one duplicate, two retained including one suppressed. One explicit eligible selection, one local text stub, zero delivery. Delayed and failed reads and paste replacement covered. |
| Demos | From `web_studio_demos` run `python3 scripts/check_demo_bookings.py`. In `_Automation_Worker` use `npm run check` and `npm test`. In `scripts` use `python3 -m unittest discover` under network isolation. | 13 booking checks, 11 automation syntax checks, 14 automation tests and 16 Python tests passed. |
| Browser and restore fixtures | Sandbox-only evidence in `review-1316/EVIDENCE.md`. Supporting scripts include `delrun1316.sh`, `rehearse1116.py`, `final1216.py`, `rc-restore.py` and `history0316.py`. | 20 regional routes, 20 keyboard paths, 12 booking/history cases across barber EN/RO, Auto/Moto and Clinic/Gym. Synthetic SQLite restores from 0004 and 0005 through 0008 preserved history. |

Restricted preview checks covered 28 local visits and five signed-out HTTPS denials (401). Owner-authenticated physical phone, other browser engines, Windows, cold-cache setup, actual staging bindings, live Access, remote restore and rollback remain unverified. No production or provider test was performed. See the session report for the release decision.
