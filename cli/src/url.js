/**
 * URL building helpers for HTTP endpoints and WebSocket connections.
 */

/**
 * Constructs an API endpoint URL with query parameters and optional network selection.
 *
 * @param {string} baseUrl
 * @param {string} endpoint
 * @param {Record<string, any>} queryParams
 * @param {string} [network]
 * @returns {URL}
 */
export function buildApiUrl(baseUrl, endpoint, queryParams = {}, network = undefined) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const urlObj = new URL(`${cleanBase}${cleanEndpoint}`);

  Object.entries(queryParams).forEach(([key, val]) => {
    if (val !== undefined && val !== null && val !== '') {
      urlObj.searchParams.append(key, String(val));
    }
  });

  if (network) {
    urlObj.searchParams.set('network', network);
  }

  return urlObj;
}

/**
 * Constructs a WebSocket subscribe URL for live event streaming.
 * Replaces http(s) with ws(s) and appends optional network parameter.
 *
 * @param {string} baseUrl
 * @param {string} address
 * @param {string} [network]
 * @returns {string}
 */
export function buildWsUrl(baseUrl, address, network = undefined) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const wsBase = cleanBase.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  const wsUrl = new URL(`${wsBase}/subscribe/${address}`);

  if (network) {
    wsUrl.searchParams.set('network', network);
  }

  return wsUrl.toString();
}
