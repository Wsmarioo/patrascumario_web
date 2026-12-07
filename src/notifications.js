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
    return !url.port && DEFAULT_APPROVED_WEBHOOK_HOSTS.has(host);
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
  return row?.value === "true";
}

function requireAccepted(response, channel) {
  if (response.ok) return;
  const error = new Error(channel + " HTTP " + response.status);
  if (response.status === 429) error.deliveryStatus = "failed";
  else if (response.status >= 400 && response.status < 500 && response.status !== 408)
    error.deliveryStatus = "rejected";
  throw error;
}

async function deliverExternal(env, eventType, summary) {
  if (env.LOCAL_DEV === "true" || env.RUNTIME_ENV !== "production" || env.ENABLE_PROVIDER_DELIVERY !== "true") return "dry_run";
  if (env.NOTIFY_WEBHOOK_URL) {
    if (!isApprovedWebhookUrl(env.NOTIFY_WEBHOOK_URL, env)) {
      const err = new Error("Unapproved webhook host");
      err.deliveryStatus = "rejected";
      throw err;
    }
    const res = await fetch(env.NOTIFY_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: summary, content: summary }),
      redirect: "error",
      signal: AbortSignal.timeout(5000)
    });
    requireAccepted(res, "Webhook");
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
    requireAccepted(res, "Web3Forms");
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
       AND status IN ('pending', 'failed')
       AND (SELECT value FROM automation_state WHERE key='owner_notifications_enabled')='true'
       AND retry_at<=?
       AND attempts < 3
       AND (lease_expires_at = '' OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
  ).bind(leaseToken, leaseExpires, nowIso, dedupeKey, nowIso, nowIso).run();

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
    const nextStatus = err.deliveryStatus || "ambiguous";
    const retryAt = new Date(Date.now() + 60_000 * row.attempts).toISOString();
    await env.DB.prepare(
      "UPDATE notifications SET status = ?, retry_at = ?, lease_token = '', lease_expires_at = '', last_error = ?, updated_at = ? WHERE dedupe_key = ? AND lease_token = ?"
    ).bind(nextStatus, retryAt, msg, new Date().toISOString(), dedupeKey, leaseToken).run();
    return { status: nextStatus, error: msg };
  }
}

export async function recordTestNotification(db, eventType, label) {
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO notifications (created_at,updated_at,dedupe_key,event_type,channel,summary,status,attempts)
     VALUES (?,?,?,?, 'dry_run', ?, 'dry_run', 0)`
  ).bind(now,now,"manual:"+crypto.randomUUID(),eventType,buildNotificationSummary(eventType,label)).run();
  return {status:"dry_run",channel:"dry_run"};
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
     WHERE status IN ('pending', 'failed') AND attempts < 3 AND retry_at<=?
     ORDER BY id ASC LIMIT ?`
  ).bind(nowIso, limit).all();

  let succeeded = 0;
  for (const row of results) {
    const res = await dispatchNotificationByKey(env, row.dedupe_key);
    if (res.status === "sent" || res.status === "dry_run") succeeded++;
  }
  return { retried: results.length, succeeded };
}
