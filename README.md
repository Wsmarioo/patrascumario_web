# Patrascu Mario - Web design

A zero-build Cloudflare Worker with four edge-rendered regions, D1 inquiry storage and a private lead dashboard. The Worker uses the region cookie first, then the visitor's Cloudflare country. Other countries default to US. The region prompt remembers a confirmed choice. A browser-storage fallback is available when the preference cookie cannot be saved.

## Local development and tests

1. From `_Studio_Site/`, install pinned dependencies with `npm ci`.
2. Apply local D1 migrations (`0001_init.sql` through `0004_automation.sql`): `npm run db:migrate:local`.
3. Start the local Worker: `npm run dev` (runs `wrangler dev --ip 127.0.0.1 --var LOCAL_DEV:true --var REQUIRE_CF_ACCESS:false`). Open the printed URL; `/admin` is the dashboard (Inquiries, Leads CRM, Suppressions, Automation).
4. Run unit checks: `npm test`.
5. Run syntax checks and full isolated local Worker + D1 integration tests (uses a temporary `--persist-to` directory and ephemeral port): `npm run check && npm run test:integration`.

## Migrations and deployment safety

1. Database migrations in `migrations/` (apply in order):
   - `0001_init.sql`: `inquiries` table
   - `0002_rate_limits.sql`: `rate_limits` table for IP-hashed inquiry rate limiting
   - `0003_crm.sql`: `leads` and `suppressions` tables
   - `0004_automation.sql`: `notifications`, `automation_state`, and `automation_actions` tables
   - `0005_remediation.sql`: lead versioning, legacy CSV fields, DB dedupe indexes, notification attempt leases, `automation_locks`, `daily_quotas`, and separate `owner_notifications_enabled` policy
2. **Pre-migration verification & backup (required before `--remote`):**
   - Verify `wrangler.jsonc` binds `DB` to `patrascumario_leads` (`b2760aed-a584-4fb9-9f70-0370008445c2`) and verify EU jurisdiction in Cloudflare Dashboard (`npx wrangler d1 info patrascumario_leads`).
   - Export an independent backup before migrating: `npx wrangler d1 export patrascumario_leads --remote --output=backup-$(date -u +%Y%m%dT%H%M%SZ).sql` (store encrypted off-repo; never commit).
   - Record row counts (`SELECT COUNT(*) FROM inquiries;` and `leads`) before and after migration.
3. **Apply remote migrations before deploying compatible Worker code:**
   - Run `npx wrangler d1 migrations apply DB --remote` manually (never auto-migrate on ordinary Git pushes).
   - Merge to `main` to trigger Cloudflare Workers Builds (`npx wrangler deploy`, root directory `/`).
4. **Rollback procedure:**
   - Worker code rollback: `npx wrangler rollback` (or revert commit on `main`).
   - Database rollback: rolling back Worker code does not revert D1 schema. Migrations are additive (`ALTER TABLE ... ADD COLUMN` / `CREATE TABLE IF NOT EXISTS`) so the previous Worker continues working. If a data restore is ever required, restore to a separate/staging D1 first, reconcile newer inquiries/opt-outs, and use D1 Time Travel (`npx wrangler d1 time-travel info patrascumario_leads`) or verified backup restore without overwriting fresh customer records.

## Production D1 and Worker

1. Run `npx wrangler login`, then `npx wrangler d1 create patrascumario_leads` in the Cloudflare account that owns the Worker.
2. Copy the returned UUID into `wrangler.jsonc` in place of `REPLACE_WITH_D1_DATABASE_ID`. Commit and push that configuration to `main` when using Git integration. The placeholder works for local D1, while production requires the actual ID.
3. Run `npx wrangler d1 migrations apply DB --remote` to apply `migrations/0001_init.sql` before serving production traffic.
4. In Workers & Pages, connect `Wsmarioo/patrascumario_web`, select `main`, leave the build command empty, set the deploy command to `npx wrangler deploy`, and use `/` as the root directory. For a CLI deployment, run `npx wrangler deploy` from the repository root.
5. In the Worker settings, add the following as Secrets, or use `npx wrangler secret put NAME` for each one:
   - `ADMIN_EMAIL` for the email permitted to administer leads.
   - `WEB3FORMS_ACCESS_KEY` to enable email notifications. Use a replacement key if the previous one was exposed in V1 Git history.
   - `NOTIFY_WEBHOOK_URL` to enable optional alerts. Use a Discord webhook URL or a dedicated HTTPS `ntfy.sh` topic. The webhook message omits client contact details. All inquiries are stored in D1 before notifications run.

## Cloudflare Access with email OTP

1. Attach a Cloudflare-managed custom hostname to the Worker. Keep your public home page accessible. Worker preview URLs are disabled.
2. Open Cloudflare Zero Trust and enable **One-time PIN** under **Integrations → Identity providers** if it is unavailable.
3. Under **Access controls → Applications**, add a **Self-hosted** application. In the same application, add `/admin`, `/admin/*`, `/api/admin` and `/api/admin/*` on your custom hostname. List the base paths explicitly so the dashboard and API root share the same audience as their subpaths. Limit login methods to **One-time PIN**.
4. Add an **Allow** policy whose **Include** rule matches the exact email used for `ADMIN_EMAIL`.
5. Copy the application **AUD** tag and the Zero Trust team URL. Set `CF_ACCESS_AUD` to the tag and `CF_ACCESS_ISSUER` to `https://<team-name>.cloudflareaccess.com`. Use Worker secrets or add these two values under `vars` in `wrangler.jsonc`. Keep `REQUIRE_CF_ACCESS` set to `"true"` for production. The Worker verifies the signed application token from the assertion header or the CF_Authorization cookie. It uses the signed email claim for the admin allowlist and checks that any Access email header agrees with it.
6. Visit `https://<hostname>/admin` in a private window, complete the email PIN challenge and verify the dashboard loads. Verify `/api/admin/inquiries` also requires Access. Submit a test inquiry on the public homepage, confirm it appears in the dashboard and check configured notification channels.

References: [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/), [Access email OTP](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/), [Access token validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
