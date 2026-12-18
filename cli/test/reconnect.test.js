import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getReconnectDelay } from '../src/reconnect.js';

describe('reconnect', () => {
  describe('getReconnectDelay', () => {
    it('returns base delay for attempt 0', () => {
      assert.equal(getReconnectDelay(0, 1000, 30000), 1000);
    });

    it('multiplies by power of 2 for subsequent attempts', () => {
      assert.equal(getReconnectDelay(1, 1000, 30000), 2000);
      assert.equal(getReconnectDelay(2, 1000, 30000), 4000);
      assert.equal(getReconnectDelay(3, 1000, 30000), 8000);
      assert.equal(getReconnectDelay(4, 1000, 30000), 16000);
    });

    it('caps delay at maxDelayMs', () => {
      assert.equal(getReconnectDelay(5, 1000, 30000), 30000);
      assert.equal(getReconnectDelay(10, 1000, 30000), 30000);
    });
  });
});
