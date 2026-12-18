/**
 * Reconnect and backoff helpers for WebSocket streams.
 */

/**
 * Calculates exponential backoff delay with a maximum cap.
 *
 * @param {number} attempt - Zero-based attempt count
 * @param {number} [baseDelayMs=1000] - Initial delay in ms
 * @param {number} [maxDelayMs=30000] - Cap in ms
 * @returns {number}
 */
export function getReconnectDelay(attempt, baseDelayMs = 1000, maxDelayMs = 30000) {
  const delay = baseDelayMs * Math.pow(2, attempt);
  return Math.min(delay, maxDelayMs);
}
