/**
 * Exported CLI library functions for programmatic use and testing.
 */

export {
  SUPPORTED_NETWORKS,
  DEFAULT_TIMEOUT_SECONDS,
  resolveBaseUrl,
  getMissingUrlMessage,
  resolveNetwork,
  resolveTimeout
} from './config.js';

export {
  ApiHttpError,
  formatErrorMessage
} from './errors.js';

export {
  buildApiUrl,
  buildWsUrl
} from './url.js';

export {
  truncate,
  formatDate
} from './formatters.js';

export {
  apiRequest
} from './client.js';

export {
  getReconnectDelay
} from './reconnect.js';

export {
  createProgram
} from './cli.js';
