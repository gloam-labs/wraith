/**
 * Send-only Telegram alert for durable money failures.
 *
 * Fired from `recordMoneyFailure` in `src/linq/moneyFailures.ts`. That function
 * is the single writer for every money failure across all rails (offramp,
 * onramp, bills, webhook reconciliation give-up), so one hook covers every
 * rail.
 *
 * Operational rules (NDPA & reliability):
 *   - One recipient: admin private chat (TELEGRAM_ADMIN_CHAT_ID), positive integer.
 *   - Send-only: reads no messages, handles no commands.
 *   - Once per incident: only on first occurrence of (network, kind, order).
 *   - Best effort: never throws, never delays caller, 10s request timeout.
 *   - NDPA rule: same fields as the row (network, rail, kind, orderId, publicId,
 *     providerCode, message, firstSeen). Never NIN, bank details, or amount.
 *   - User-supplied text HTML-escaped; capped at Telegram's 4096-char limit.
 *   - Bounded metric: telegram_alerts_total{outcome="sent"|"failed"|"disabled"}.
 *   - Off when unset: if either TELEGRAM_BOT_TOKEN or TELEGRAM_ADMIN_CHAT_ID
 *     is missing, alert is a no-op logging once at startup.
 */

import { logger } from "../logger";
import { telegramAlertsTotal } from "../metrics";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const TIMEOUT_MS = 10_000;
const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;

export interface TelegramMoneyFailurePayload {
  network: string;
  rail: string;
  kind: string;
  orderId: string | null;
  publicId?: string | null;
  providerCode?: string | null;
  message: string;
  firstSeen?: Date;
}

export interface TelegramAlertConfig {
  botToken: string;
  adminChatId: string;
}

/**
 * Escape HTML special characters so provider error messages or user text
 * cannot break parse_mode: "HTML".
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Validate and read configuration from environment.
 * Requires both TELEGRAM_BOT_TOKEN and a positive numeric TELEGRAM_ADMIN_CHAT_ID.
 */
export function telegramAlertConfig(env: NodeJS.ProcessEnv = process.env): TelegramAlertConfig | null {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const adminChatId = env.TELEGRAM_ADMIN_CHAT_ID?.trim();

  if (!botToken || !adminChatId) {
    return null;
  }

  // Must be a positive integer chat id for @Web3Sultan private chat
  if (!/^\d+$/.test(adminChatId)) {
    return null;
  }

  return { botToken, adminChatId };
}

let startupLogged = false;

/**
 * Log startup configuration state once on boot.
 */
export function logTelegramAlertStartup(env: NodeJS.ProcessEnv = process.env): void {
  if (startupLogged) return;
  startupLogged = true;

  const config = telegramAlertConfig(env);
  if (!config) {
    logger.info("telegram.alert.disabled", {
      reason: "TELEGRAM_BOT_TOKEN or TELEGRAM_ADMIN_CHAT_ID unset or invalid",
    });
  } else {
    logger.info("telegram.alert.enabled", {
      adminChatId: config.adminChatId,
    });
  }
}

/** Reset startup logged flag (for unit tests). */
export function resetTelegramStartupLoggedForTests(): void {
  startupLogged = false;
}

/**
 * Format money failure payload into HTML message under 4096 characters.
 * NDPA compliance: no NIN, no bank details, no amount.
 */
export function formatMoneyFailureTelegramMessage(payload: TelegramMoneyFailurePayload): string {
  const {
    network,
    rail,
    kind,
    orderId,
    publicId,
    providerCode,
    message,
    firstSeen = new Date(),
  } = payload;

  const lines = [
    `<b>🚨 Money Failure Alert</b>`,
    ``,
    `<b>Network:</b> ${escapeHtml(network)}`,
    `<b>Rail:</b> ${escapeHtml(rail)}`,
    `<b>Kind:</b> ${escapeHtml(kind)}`,
    `<b>Order ID:</b> ${escapeHtml(orderId ?? "unknown")}`,
  ];

  if (publicId) {
    lines.push(`<b>Public ID:</b> ${escapeHtml(publicId)}`);
  }

  if (providerCode) {
    lines.push(`<b>Provider Code:</b> ${escapeHtml(providerCode)}`);
  }

  lines.push(`<b>First Seen:</b> ${firstSeen.toISOString()}`);

  // Prefix lines take a known small amount of space. Allocate remainder to message.
  const prefix = lines.join("\n") + `\n<b>Message:</b> `;
  const maxMessageLen = Math.max(100, MAX_TELEGRAM_MESSAGE_LENGTH - prefix.length - 20);

  const escapedMsg = escapeHtml(message);
  const truncatedMsg =
    escapedMsg.length > maxMessageLen
      ? escapedMsg.slice(0, maxMessageLen - 3) + "..."
      : escapedMsg;

  let result = `${prefix}${truncatedMsg}`;
  if (result.length > MAX_TELEGRAM_MESSAGE_LENGTH) {
    result = result.slice(0, MAX_TELEGRAM_MESSAGE_LENGTH);
  }

  return result;
}

export interface SendTelegramAlertOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
}

/**
 * Send an alert to TELEGRAM_ADMIN_CHAT_ID.
 *
 * Best-effort:
 *   - Never throws
 *   - 10s request timeout
 *   - Logs non-2xx response body without leaking bot token from URL
 *   - Records outcome in telegram_alerts_total metric
 */
export async function sendTelegramMoneyFailureAlert(
  payload: TelegramMoneyFailurePayload,
  options: SendTelegramAlertOptions = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchFn ?? globalThis.fetch;

  const config = telegramAlertConfig(env);
  if (!config) {
    telegramAlertsTotal.inc({ outcome: "disabled" });
    return;
  }

  const text = formatMoneyFailureTelegramMessage(payload);
  const endpoint = `${TELEGRAM_API_BASE}/bot${config.botToken}/sendMessage`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: config.adminChatId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      }),
      signal: controller.signal,
    });

    if (res.ok) {
      telegramAlertsTotal.inc({ outcome: "sent" });
      return;
    }

    // Non-2xx response: log status and body. Never log endpoint (it contains bot token).
    telegramAlertsTotal.inc({ outcome: "failed" });
    const responseBody = await res.text().catch(() => "");
    logger.warn("telegram.alert.failed", {
      status: res.status,
      body: responseBody.slice(0, 500),
    });
  } catch (err) {
    // Network failure, timeout, or abort
    telegramAlertsTotal.inc({ outcome: "failed" });
    logger.warn("telegram.alert.failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
  } finally {
    clearTimeout(timeoutId);
  }
}
