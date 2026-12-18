/**
 * Presentation formatters for table display.
 */

/**
 * Truncates long hashes or addresses for terminal table display.
 * Note: Raw JSON output must NOT use this function.
 *
 * @param {string} str
 * @param {number} [startLength=6]
 * @param {number} [endLength=6]
 * @returns {string}
 */
export function truncate(str, startLength = 6, endLength = 6) {
  if (!str) return '';
  const s = String(str);
  if (s.length <= startLength + endLength + 3) return s;
  return `${s.substring(0, startLength)}...${s.substring(s.length - endLength)}`;
}

/**
 * Formats an ISO date string for display.
 *
 * @param {string|number|Date} dateStr
 * @returns {string}
 */
export function formatDate(dateStr) {
  try {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) {
      return 'N/A';
    }
    return d.toISOString().replace('T', ' ').substring(0, 19);
  } catch {
    return 'N/A';
  }
}
