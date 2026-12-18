import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { apiRequest } from '../src/client.js';
import { ApiHttpError } from '../src/errors.js';

describe('client', () => {
  describe('apiRequest', () => {
    it('successfully fetches and parses JSON response', async () => {
      let requestedUrl = null;
      let requestedHeaders = null;

      const mockFetch = async (url, options) => {
        requestedUrl = url;
        requestedHeaders = options.headers;
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ data: [1, 2, 3] })
        };
      };

      const result = await apiRequest({
        baseUrl: 'https://api.wraith.example',
        endpoint: '/api/v1/summary/GAAA',
        network: 'testnet',
        fetchFn: mockFetch
      });

      assert.deepEqual(result, { data: [1, 2, 3] });
      assert.match(requestedUrl, /https:\/\/api\.wraith\.example\/api\/v1\/summary\/GAAA\?network=testnet/);
      assert.equal(requestedHeaders['Accept'], 'application/json');
      assert.equal(requestedHeaders['X-Network'], 'testnet');
    });

    it('throws ApiHttpError on non-2xx status with parsed JSON error', async () => {
      const mockFetch = async () => ({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        json: async () => ({ error: 'Account has no indexed transfers' })
      });

      await assert.rejects(
        async () => {
          await apiRequest({
            baseUrl: 'https://api.wraith.example',
            endpoint: '/api/v1/summary/GAAA',
            fetchFn: mockFetch
          });
        },
        (err) => {
          assert.ok(err instanceof ApiHttpError);
          assert.equal(err.status, 404);
          assert.deepEqual(err.body, { error: 'Account has no indexed transfers' });
          return true;
        }
      );
    });

    it('throws ApiHttpError on 429 Rate Limit', async () => {
      const mockFetch = async () => ({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        json: async () => ({ message: 'Rate limit exceeded for IP' })
      });

      await assert.rejects(
        async () => {
          await apiRequest({
            baseUrl: 'https://api.wraith.example',
            endpoint: '/api/v1/transfers',
            fetchFn: mockFetch
          });
        },
        (err) => {
          assert.ok(err instanceof ApiHttpError);
          assert.equal(err.status, 429);
          assert.deepEqual(err.body, { message: 'Rate limit exceeded for IP' });
          return true;
        }
      );
    });

    it('propagates network or timeout error thrown by fetch', async () => {
      const mockFetch = async () => {
        const err = new Error('fetch failed');
        err.code = 'ECONNREFUSED';
        throw err;
      };

      await assert.rejects(
        async () => {
          await apiRequest({
            baseUrl: 'http://127.0.0.1:9999',
            endpoint: '/api/v1/transfers',
            fetchFn: mockFetch
          });
        },
        (err) => {
          assert.equal(err.code, 'ECONNREFUSED');
          return true;
        }
      );
    });
  });
});
