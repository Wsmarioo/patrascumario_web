const DEFAULT_APPROVED_WEBHOOK_HOSTS = new Set([
  "discord.com",
  "discordapp.com",
  "ntfy.sh",
  "hooks.slack.com"
]);

export function sanitizeError(err) {
  return String(err?.message || "Notification error")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/[?&](?:key|token|secret|access_key)=[^&\s]+/gi, "[redacted]")
    .slice(0, 180);
}

export function isApprovedWebhookUrl(raw, env = {}) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    const extraHosts = String(env.ALLOWED_WEBHOOK_HOSTS || "")
      .split(",")
      .map(h => h.trim().toLowerCase())
      .filter(Boolean);
    const allowed = new Set([...DEFAULT_APPROVED_WEBHOOK_HOSTS, ...extraHosts]);
    return allowed.has(host) || Array.from(allowed).some(h => host.endsWith("." + h));
  } catch {
    return false;
  }
}

export function buildNotificationSummary(eventType, label) {
  const safeLabel = String(label || "Studio item").replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  return `[Patrascu Mario] ${eventType}: ${safeLabel} — review in /admin`;
}

export function buildInquiryOutboxStatement(db, { dedupeKey, label }) {
  const now = new Date().toISOString();
  const summary = buildNotificationSummary("inquiry_created", label);
  return db.prepare(
    `INSERT OR IGNORE INTO notifications (created_at, updated_at, dedupe_key, event_type, channel, summary, status, attempts)
     VALUES (?, ?, ?, 'inquiry_created', 'pending', ?, 'pending', 0)`
  ).bind(now, now, dedupeKey, summary);
}

async function isOwnerNotificationsEnabled(db) {
  const row = await db.prepare(
    "SELECT value FROM automation_state WHERE key = 'owner_notifications_enabled'"
  ).first();
  return row ? row.value !== "false" : true;
}

async function deliverExternal(env, eventType, summary) {
  if (env.NOTIFY_WEBHOOK_URL) {
    if (!isApprovedWebhookUrl(env.NOTIFY_WEBHOOK_URL, env)) {
      const err = new Error("Unapproved webhook host");
      err.definiteFailure = true;
      throw err;
    }
    const res = await fetch(env.NOTIFY_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: summary, content: summary }),
      redirect: "error",
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      const err = new Error(`Webhook HTTP ${res.status}`);
      err.definiteFailure = res.status >= 400 && res.status < 500 && res.status !== 429;
      throw err;
    }
    return "webhook";
  }

  if (env.WEB3FORMS_ACCESS_KEY) {
    const res = await fetch("https://api.web3forms.com/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access_key: env.WEB3FORMS_ACCESS_KEY,
        subject: `[Studio] ${eventType}`,
        message: summary
      }),
      redirect: "error",
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      const err = new Error(`Web3Forms HTTP ${res.status}`);
      err.definiteFailure = res.status >= 400 && res.status < 500 && res.status !== 429;
      throw err;
    }
    return "web3forms";
  }

  return "dry_run";
}

export async function dispatchNotificationByKey(env, dedupeKey) {
  if (!env.DB || !dedupeKey) return { status: "skipped" };
  if (!await isOwnerNotificationsEnabled(env.DB)) {
    return { status: "disabled" };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const leaseExpires = new Date(now.getTime() + 30_000).toISOString();
  const leaseToken = crypto.randomUUID();

  // H3: Atomic reservation increments attempts BEFORE external call, preventing concurrent duplicate sends
  const claimed = await env.DB.prepare(
    `UPDATE notifications
     SET status = 'sending', lease_token = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ?
     WHERE dedupe_key = ?
       AND status IN ('pending', 'failed', 'sending')
       AND attempts < 3
       AND (lease_expires_at = '' OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
  ).bind(leaseToken, leaseExpires, nowIso, dedupeKey, nowIso).run();

  if (!claimed.meta?.changes) {
    return { status: "already_claimed_or_done" };
  }

  const row = await env.DB.prepare(
    "SELECT id, event_type, summary, attempts FROM notifications WHERE dedupe_key = ?"
  ).bind(dedupeKey).first();
  if (!row) return { status: "not_found" };

  try {
    const channel = await deliverExternal(env, row.event_type, row.summary);
    const finalStatus = channel === "dry_run" ? "dry_run" : "sent";
    await env.DB.prepare(
      "UPDATE notifications SET channel = ?, status = ?, lease_token = '', lease_expires_at = '', last_error = '', updated_at = ? WHERE dedupe_key = ? AND lease_token = ?"
    ).bind(channel, finalStatus, new Date().toISOString(), dedupeKey, leaseToken).run();
    return { status: finalStatus, channel };
  } catch (err) {
    const msg = sanitizeError(err);
    // H3: Ambiguous network/timeout outcomes go to 'ambiguous' (no blind retry); definite HTTP rejections go to 'failed'
    const isAmbiguous = !err?.definiteFailure && !/^Webhook HTTP|^Web3Forms HTTP/.test(String(err?.message || ""));
    const nextStatus = isAmbiguous ? "ambiguous" : "failed";
    await env.DB.prepare(
      "UPDATE notifications SET status = ?, lease_token = '', lease_expires_at = '', last_error = ?, updated_at = ? WHERE dedupe_key = ? AND lease_token = ?"
    ).bind(nextStatus, msg, new Date().toISOString(), dedupeKey, leaseToken).run();
    return { status: nextStatus, error: msg };
  }
}

export async function notifyEvent(env, { dedupeKey, eventType, label }) {
  if (!env.DB || !dedupeKey || !eventType) return { status: "skipped" };
  const now = new Date().toISOString();
  const summary = buildNotificationSummary(eventType, label);

  const inserted = await env.DB.prepare(
    `INSERT OR IGNORE INTO notifications (created_at, updated_at, dedupe_key, event_type, channel, summary, status, attempts)
     VALUES (?, ?, ?, ?, 'pending', ?, 'pending', 0)`
  ).bind(now, now, dedupeKey, eventType, summary).run();

  if (!inserted.meta?.changes) {
    return { status: "deduplicated" };
  }
  return dispatchNotificationByKey(env, dedupeKey);
}

export async function retryPendingAndFailedNotifications(env, { limit = 5 } = {}) {
  if (!env.DB) return { retried: 0, succeeded: 0 };
  if (!await isOwnerNotificationsEnabled(env.DB)) return { retried: 0, succeeded: 0 };
  const nowIso = new Date().toISOString();

  // Recover expired 'sending' leases as 'ambiguous' so crash recovery never blindly resends an unknown external call
  await env.DB.prepare(
    `UPDATE notifications
     SET status = 'ambiguous', lease_token = '', lease_expires_at = '', last_error = 'Worker lease expired during delivery', updated_at = ?
     WHERE status = 'sending' AND lease_expires_at != '' AND lease_expires_at <= ?`
  ).bind(nowIso, nowIso).run();

  const { results } = await env.DB.prepare(
    `SELECT dedupe_key FROM notifications
     WHERE status IN ('pending', 'failed') AND attempts < 3
     ORDER BY id ASC LIMIT ?`
  ).bind(limit).all();

  let succeeded = 0;
  for (const row of results) {
    const res = await dispatchNotificationByKey(env, row.dedupe_key);
    if (res.status === "sent" || res.status === "dry_run") succeeded++;
  }
  return { retried: results.length, succeeded };
}
