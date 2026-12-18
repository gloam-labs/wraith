import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveBaseUrl,
  getMissingUrlMessage,
  resolveNetwork,
  resolveTimeout,
  DEFAULT_TIMEOUT_SECONDS
} from '../src/config.js';

describe('config', () => {
  describe('resolveBaseUrl', () => {
    it('returns CLI option if provided', () => {
      const url = resolveBaseUrl({ url: 'https://wraith.example.com' }, {});
      assert.equal(url, 'https://wraith.example.com');
    });

    it('returns WRAITH_URL env var when CLI option is omitted', () => {
      const url = resolveBaseUrl({}, { WRAITH_URL: 'https://env.wraith.example.com' });
      assert.equal(url, 'https://env.wraith.example.com');
    });

    it('prioritizes CLI option over WRAITH_URL env var', () => {
      const url = resolveBaseUrl(
        { url: 'https://cli.wraith.example.com' },
        { WRAITH_URL: 'https://env.wraith.example.com' }
      );
      assert.equal(url, 'https://cli.wraith.example.com');
    });

    it('strips trailing slashes from base url', () => {
      const url = resolveBaseUrl({ url: 'https://wraith.example.com///' }, {});
      assert.equal(url, 'https://wraith.example.com');
    });

    it('returns null if neither is provided', () => {
      const url = resolveBaseUrl({}, {});
      assert.equal(url, null);
    });
  });

  describe('getMissingUrlMessage', () => {
    it('includes guidance on flag and environment variable', () => {
      const msg = getMissingUrlMessage();
      assert.match(msg, /--url/);
      assert.match(msg, /WRAITH_URL/);
    });
  });

  describe('resolveNetwork', () => {
    it('defaults to testnet when unspecified', () => {
      assert.equal(resolveNetwork({}, {}), 'testnet');
    });

    it('resolves CLI option if provided', () => {
      assert.equal(resolveNetwork({ network: 'mainnet' }, {}), 'mainnet');
    });

    it('resolves WRAITH_NETWORK env var if CLI option is omitted', () => {
      assert.equal(resolveNetwork({}, { WRAITH_NETWORK: 'mainnet' }), 'mainnet');
    });

    it('prioritizes CLI option over env var', () => {
      assert.equal(
        resolveNetwork({ network: 'testnet' }, { WRAITH_NETWORK: 'mainnet' }),
        'testnet'
      );
    });

    it('normalizes case', () => {
      assert.equal(resolveNetwork({ network: 'MAINNET' }, {}), 'mainnet');
    });

    it('throws on unsupported network', () => {
      assert.throws(
        () => resolveNetwork({ network: 'invalidnet' }, {}),
        /Unsupported network: invalidnet/
      );
    });
  });

  describe('resolveTimeout', () => {
    it('defaults to 15 seconds', () => {
      assert.equal(resolveTimeout({}, {}), DEFAULT_TIMEOUT_SECONDS);
    });

    it('parses numeric string from option', () => {
      assert.equal(resolveTimeout({ timeout: '5' }, {}), 5);
    });

    it('parses numeric string from WRAITH_TIMEOUT env var', () => {
      assert.equal(resolveTimeout({}, { WRAITH_TIMEOUT: '8' }), 8);
    });

    it('throws on invalid timeout value', () => {
      assert.throws(
        () => resolveTimeout({ timeout: '-1' }, {}),
        /Invalid timeout/
      );
      assert.throws(
        () => resolveTimeout({ timeout: 'abc' }, {}),
        /Invalid timeout/
      );
    });
  });
});
