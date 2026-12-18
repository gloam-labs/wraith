/**
 * Core HTTP client for interacting with the Wraith REST API.
 */

import { buildApiUrl } from './url.js';
import { ApiHttpError } from './errors.js';

/**
 * Performs an HTTP request to the Wraith API with timeout and network headers.
 *
 * @param {object} params
 * @param {string} params.baseUrl
 * @param {string} params.endpoint
 * @param {Record<string, any>} [params.queryParams]
 * @param {string} [params.network]
 * @param {number} [params.timeoutSeconds=15]
 * @param {typeof fetch} [params.fetchFn=globalThis.fetch]
 * @param {RequestInit} [params.options]
 * @returns {Promise<any>}
 */
export async function apiRequest({
  baseUrl,
  endpoint,
  queryParams = {},
  network = undefined,
  timeoutSeconds = 15,
  fetchFn = globalThis.fetch,
  ...options
}) {
  const urlObj = buildApiUrl(baseUrl, endpoint, queryParams, network);

  const headers = {
    Accept: 'application/json',
    ...(options.headers || {})
  };

  if (network) {
    headers['X-Network'] = network;
  }

  const timeoutMs = (timeoutSeconds || 15) * 1000;
  const signal = options.signal || (AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined);

  const response = await fetchFn(urlObj.toString(), {
    ...options,
    headers,
    signal
  });

  if (!response.ok) {
    let errBody = response.statusText;
    try {
      const errJson = await response.json();
      if (errJson !== undefined && errJson !== null) {
        errBody = errJson;
      }
    } catch {
      try {
        const rawText = await response.text();
        if (rawText && rawText.trim()) {
          errBody = rawText.trim();
        }
      } catch {}
    }
    throw new ApiHttpError(response.status, response.statusText, errBody);
  }

  return await response.json();
}
