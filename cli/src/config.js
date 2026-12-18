/**
 * CLI configuration and environment resolution.
 */

export const SUPPORTED_NETWORKS = ['testnet', 'mainnet'];
export const DEFAULT_TIMEOUT_SECONDS = 15;

/**
 * Resolves the base API URL from CLI options or environment variables.
 * Returns null if not configured.
 *
 * Accepts either primitive strings or { url } / { WRAITH_URL } objects.
 */
export function resolveBaseUrl(optionUrl, envUrl = process.env.WRAITH_URL) {
  const opt = typeof optionUrl === 'object' && optionUrl !== null ? optionUrl.url : optionUrl;
  const env = typeof envUrl === 'object' && envUrl !== null ? envUrl.WRAITH_URL : envUrl;
  const url = (opt || env || '').trim();
  if (!url) {
    return null;
  }
  // Strip trailing slashes
  return url.replace(/\/+$/, '');
}

/**
 * Returns the error message displayed when no API URL is configured.
 */
export function getMissingUrlMessage() {
  return [
    'Error: No Wraith API URL configured.',
    'Set the WRAITH_URL environment variable or pass --url <url>.',
    'Example: export WRAITH_URL=http://localhost:3000',
    'For local development, use http://localhost:3000.'
  ].join('\n');
}

/**
 * Validates and resolves the network (testnet or mainnet).
 * Defaults to 'testnet' if neither option nor environment variable is set.
 * Throws an Error if an unsupported network value is provided.
 */
export function resolveNetwork(optionNetwork, envNetwork = process.env.WRAITH_NETWORK) {
  const opt = typeof optionNetwork === 'object' && optionNetwork !== null ? optionNetwork.network : optionNetwork;
  const env = typeof envNetwork === 'object' && envNetwork !== null ? envNetwork.WRAITH_NETWORK : envNetwork;
  const raw = (opt || env || 'testnet').trim();
  const net = raw.toLowerCase();
  if (!SUPPORTED_NETWORKS.includes(net)) {
    throw new Error(`Unsupported network: ${raw}. Supported networks: ${SUPPORTED_NETWORKS.join(', ')}`);
  }
  return net;
}

/**
 * Validates and resolves request timeout in seconds.
 * Defaults to 15 seconds.
 */
export function resolveTimeout(optionTimeout, envTimeout = process.env.WRAITH_TIMEOUT) {
  const opt = typeof optionTimeout === 'object' && optionTimeout !== null ? optionTimeout.timeout : optionTimeout;
  const env = typeof envTimeout === 'object' && envTimeout !== null ? envTimeout.WRAITH_TIMEOUT : envTimeout;
  const raw = opt !== undefined ? opt : env;
  if (raw === undefined || raw === null || raw === '') {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid timeout: "${raw}". Timeout must be a positive number of seconds.`);
  }
  return parsed;
}
