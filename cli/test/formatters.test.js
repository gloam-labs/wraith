import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { truncate, formatDate } from '../src/formatters.js';

describe('formatters', () => {
  describe('truncate', () => {
    it('returns empty string for empty inputs', () => {
      assert.equal(truncate(''), '');
      assert.equal(truncate(null), '');
      assert.equal(truncate(undefined), '');
    });

    it('leaves short strings unchanged', () => {
      assert.equal(truncate('hello', 10, 10), 'hello');
    });

    it('truncates long strings with ellipsis in the middle', () => {
      const longAddr = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
      const result = truncate(longAddr, 4, 4);
      assert.equal(result, 'GAAA...AWHF');
      assert.equal(result.length, 11);
    });
  });

  describe('formatDate', () => {
    it('formats ISO string', () => {
      const formatted = formatDate('2026-03-22T14:30:00Z');
      assert.ok(formatted && typeof formatted === 'string');
      assert.match(formatted, /^2026-03-22 14:30:00/);
    });

    it('handles epoch milliseconds or seconds', () => {
      const formatted = formatDate(1774190000000);
      assert.ok(formatted && typeof formatted === 'string');
    });

    it('returns fallback string on invalid date', () => {
      assert.equal(formatDate('invalid-date'), 'N/A');
    });
  });
});
