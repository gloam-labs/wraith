import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildApiUrl, buildWsUrl } from '../src/url.js';

describe('url', () => {
  describe('buildApiUrl', () => {
    it('appends path to base url', () => {
      const url = buildApiUrl('https://api.wraith.example', '/api/v1/transfers', {}, 'testnet');
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'https://api.wraith.example');
      assert.equal(parsed.pathname, '/api/v1/transfers');
      assert.equal(parsed.searchParams.get('network'), 'testnet');
    });

    it('handles base url with trailing slashes', () => {
      const url = buildApiUrl('https://api.wraith.example///', '/api/v1/transfers', {}, 'mainnet');
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'https://api.wraith.example');
      assert.equal(parsed.pathname, '/api/v1/transfers');
      assert.equal(parsed.searchParams.get('network'), 'mainnet');
    });

    it('attaches additional query params', () => {
      const url = buildApiUrl(
        'https://api.wraith.example',
        '/api/v1/transfers',
        { limit: 25, address: 'GAAA' },
        'testnet'
      );
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('limit'), '25');
      assert.equal(parsed.searchParams.get('address'), 'GAAA');
      assert.equal(parsed.searchParams.get('network'), 'testnet');
    });

    it('ignores undefined or null query params', () => {
      const url = buildApiUrl(
        'https://api.wraith.example',
        '/api/v1/transfers',
        { limit: 10, cursor: undefined, token: null },
        'testnet'
      );
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('limit'), '10');
      assert.equal(parsed.searchParams.has('cursor'), false);
      assert.equal(parsed.searchParams.has('token'), false);
    });
  });

  describe('buildWsUrl', () => {
    it('converts https to wss and sets subscribe path with address', () => {
      const wsUrl = buildWsUrl(
        'https://api.wraith.example',
        'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        'testnet'
      );
      const parsed = new URL(wsUrl);
      assert.equal(parsed.protocol, 'wss:');
      assert.equal(parsed.host, 'api.wraith.example');
      assert.equal(parsed.pathname, '/subscribe/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');
      assert.equal(parsed.searchParams.get('network'), 'testnet');
    });

    it('converts http to ws and sets subscribe path with address', () => {
      const wsUrl = buildWsUrl(
        'http://localhost:8080',
        'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWWHF',
        'mainnet'
      );
      const parsed = new URL(wsUrl);
      assert.equal(parsed.protocol, 'ws:');
      assert.equal(parsed.host, 'localhost:8080');
      assert.equal(parsed.pathname, '/subscribe/GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWWHF');
      assert.equal(parsed.searchParams.get('network'), 'mainnet');
    });
  });
});
