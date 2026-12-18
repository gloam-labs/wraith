import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ApiHttpError, formatErrorMessage } from '../src/errors.js';

describe('errors', () => {
  describe('ApiHttpError', () => {
    it('stores status, statusText, and body', () => {
      const err = new ApiHttpError(404, 'Not Found', { error: 'Address not found' });
      assert.equal(err.status, 404);
      assert.equal(err.statusText, 'Not Found');
      assert.deepEqual(err.body, { error: 'Address not found' });
      assert.match(err.message, /HTTP 404 Not Found/);
    });
  });

  describe('formatErrorMessage', () => {
    it('formats 429 rate limit with waiting advice', () => {
      const err = new ApiHttpError(429, 'Too Many Requests', { message: 'Rate limit exceeded' });
      const formatted = formatErrorMessage(err);
      assert.match(formatted, /Rate limit exceeded/);
      assert.match(formatted, /Please wait before sending more requests/);
    });

    it('formats 404 error with server detail', () => {
      const err = new ApiHttpError(404, 'Not Found', { error: 'Transfer not found' });
      const formatted = formatErrorMessage(err);
      assert.match(formatted, /HTTP 404/);
      assert.match(formatted, /Transfer not found/);
    });

    it('formats 400 bad request error with detail', () => {
      const err = new ApiHttpError(400, 'Bad Request', { message: 'Invalid address parameter' });
      const formatted = formatErrorMessage(err);
      assert.match(formatted, /HTTP 400/);
      assert.match(formatted, /Invalid address parameter/);
    });

    it('formats 500 internal server error with status code', () => {
      const err = new ApiHttpError(500, 'Internal Server Error', 'Database connection failed');
      const formatted = formatErrorMessage(err);
      assert.match(formatted, /HTTP 500/);
      assert.match(formatted, /Database connection failed/);
    });

    it('formats timeout error clearly', () => {
      const timeoutErr = new Error('The operation was aborted');
      timeoutErr.name = 'TimeoutError';
      const formatted = formatErrorMessage(timeoutErr);
      assert.match(formatted, /Request timed out/);
    });

    it('formats AbortError as timeout', () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      const formatted = formatErrorMessage(abortErr);
      assert.match(formatted, /Request timed out/);
    });

    it('formats connection refused / ECONNREFUSED error', () => {
      const connErr = new Error('connect ECONNREFUSED 127.0.0.1:8080');
      connErr.code = 'ECONNREFUSED';
      const formatted = formatErrorMessage(connErr);
      assert.match(formatted, /Connection refused/);
    });

    it('formats ENOTFOUND DNS error', () => {
      const dnsErr = new Error('getaddrinfo ENOTFOUND api.invalid');
      dnsErr.code = 'ENOTFOUND';
      const formatted = formatErrorMessage(dnsErr);
      assert.match(formatted, /Could not resolve host/);
    });

    it('formats generic Error with its message', () => {
      const genericErr = new Error('Something unexpected happened');
      const formatted = formatErrorMessage(genericErr);
      assert.match(formatted, /Something unexpected happened/);
    });
  });
});
