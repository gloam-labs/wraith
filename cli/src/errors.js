/**
 * Custom error types and formatting for CLI network and HTTP errors.
 */

export class ApiHttpError extends Error {
  /**
   * @param {number} status - HTTP status code (e.g. 400, 404, 429, 500)
   * @param {string} statusText - HTTP status text (e.g. "Not Found")
   * @param {any} serverMessage - Extracted server error message or response body
   */
  constructor(status, statusText, serverMessage) {
    const detail =
      typeof serverMessage === 'object' && serverMessage !== null
        ? serverMessage.error || serverMessage.message || JSON.stringify(serverMessage)
        : serverMessage;
    super(`HTTP ${status} ${statusText}${detail ? `: ${detail}` : ''}`);
    this.name = 'ApiHttpError';
    this.status = status;
    this.statusText = statusText;
    this.serverMessage = detail;
    this.body = serverMessage;
  }
}

/**
 * Formats an error into a user-friendly CLI message based on whether it is
 * an HTTP error from the server, a timeout, or a connection failure.
 *
 * @param {Error} err
 * @param {string} [baseUrl]
 * @returns {string}
 */
export function formatErrorMessage(err, baseUrl) {
  const target = baseUrl ? ` at ${baseUrl}` : '';

  if (err instanceof ApiHttpError || (err && typeof err.status === 'number')) {
    const status = err.status;
    const detail =
      err.serverMessage ||
      (typeof err.body === 'object' && err.body !== null
        ? err.body.error || err.body.message || JSON.stringify(err.body)
        : err.body) ||
      err.statusText ||
      err.message;

    if (status === 429) {
      return `API Error (429): Rate limit exceeded (${detail}). Please wait before sending more requests.`;
    }
    return `API Error (${status}): HTTP ${status} — ${detail}`;
  }

  // Handle request abort/timeout
  if (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    (err.message && err.message.toLowerCase().includes('aborted')) ||
    (err.message && err.message.toLowerCase().includes('timed out'))
  ) {
    return `Connection to Wraith API failed${target}: Request timed out.`;
  }

  if (err.code === 'ECONNREFUSED' || (err.message && err.message.includes('ECONNREFUSED'))) {
    return `Connection to Wraith API failed${target}: Connection refused. Verify that the server is running at ${baseUrl || 'the target host'}.`;
  }

  if (err.code === 'ENOTFOUND' || (err.message && err.message.includes('ENOTFOUND'))) {
    return `Connection to Wraith API failed${target}: Could not resolve host (${err.message}).`;
  }

  return `Connection to Wraith API failed${target}.\nDetails: ${err.message || err}`;
}
