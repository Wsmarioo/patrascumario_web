function isSafeWebhookUrl(raw, allowLocal) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (!allowLocal && (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "[::1]" ||
      /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(host)
    )) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function buildNotificationSummary(eventType, label) {
  const safeLabel = String(label || "Studio item").replace(/[\r\n]+/g, " ").trim().slice(0, 80);
  return `[Patrascu Mario] ${eventType}: ${safeLabel} — review in /admin`;
}

async function deliverNotification(env, eventType, summary) {
  if (env.NOTIFY_WEBHOOK_URL && isSafeWebhookUrl(env.NOTIFY_WEBHOOK_URL, env.LOCAL_DEV === "true")) {
    const res = await fetch(env.NOTIFY_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: summary, content: summary }),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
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
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`Web3Forms HTTP ${res.status}`);
    return "web3forms";
  }

  return "dry_run";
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

  try {
    const channel = await deliverNotification(env, eventType, summary);
    const status = channel === "dry_run" ? "dry_run" : "sent";
    await env.DB.prepare(
      "UPDATE notifications SET channel = ?, status = ?, attempts = attempts + 1, updated_at = ? WHERE dedupe_key = ?"
    ).bind(channel, status, new Date().toISOString(), dedupeKey).run();
    return { status, channel };
  } catch (err) {
    const msg = String(err?.message || "Notification error").slice(0, 200);
    await env.DB.prepare(
      "UPDATE notifications SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE dedupe_key = ?"
    ).bind(msg, new Date().toISOString(), dedupeKey).run();
    return { status: "failed", error: msg };
  }
}

export async function retryFailedNotifications(env, { limit = 5 } = {}) {
  if (!env.DB) return { retried: 0, succeeded: 0 };
  const { results } = await env.DB.prepare(
    "SELECT id, event_type, summary FROM notifications WHERE status = 'failed' AND attempts < 3 ORDER BY id ASC LIMIT ?"
  ).bind(limit).all();

  let succeeded = 0;
  for (const row of results) {
    try {
      const channel = await deliverNotification(env, row.event_type, row.summary);
      const status = channel === "dry_run" ? "dry_run" : "sent";
      await env.DB.prepare(
        "UPDATE notifications SET channel = ?, status = ?, attempts = attempts + 1, last_error = '', updated_at = ? WHERE id = ?"
      ).bind(channel, status, new Date().toISOString(), row.id).run();
      succeeded++;
    } catch (err) {
      const msg = String(err?.message || "Retry error").slice(0, 200);
      await env.DB.prepare(
        "UPDATE notifications SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?"
      ).bind(msg, new Date().toISOString(), row.id).run();
    }
  }
  return { retried: results.length, succeeded };
}
