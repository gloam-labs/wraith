import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProgram } from '../src/cli.js';

describe('CLI end-to-end integration', () => {
  it('exits with code 1 when no URL is provided via flag or env', async () => {
    let exitCode = null;
    const errors = [];

    const program = createProgram({
      fetchFn: async () => {},
      exitFn: (code) => {
        exitCode = code;
      },
      errFn: (msg) => errors.push(msg),
      env: {}
    });

    await program.parseAsync(['node', 'wraith', 'transfers', '-a', 'GAAA']);

    assert.equal(exitCode, 1);
    const combinedErrors = errors.join('\n');
    assert.match(combinedErrors, /No Wraith API URL configured/);
    assert.match(combinedErrors, /--url/);
    assert.match(combinedErrors, /WRAITH_URL/);
  });

  it('exits with code 1 when an invalid network is supplied', async () => {
    let exitCode = null;
    const errors = [];

    const program = createProgram({
      fetchFn: async () => {},
      exitFn: (code) => {
        exitCode = code;
      },
      errFn: (msg) => errors.push(msg),
      env: { WRAITH_URL: 'https://api.wraith.example' }
    });

    await program.parseAsync([
      'node',
      'wraith',
      '-n',
      'fakenet',
      'transfers',
      '-a',
      'GAAA'
    ]);

    assert.equal(exitCode, 1);
    const combinedErrors = errors.join('\n');
    assert.match(combinedErrors, /Unsupported network: fakenet/);
  });

  it('queries transfers and outputs full untruncated addresses and hashes with --json', async () => {
    let requestedUrl = null;
    let requestedHeaders = null;
    const logs = [];

    const fullSender = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
    const fullReceiver = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWWHF';
    const fullHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

    const mockFetch = async (url, options) => {
      requestedUrl = url;
      requestedHeaders = options.headers;
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          transfers: [
            {
              id: 'tx-1',
              transactionHash: fullHash,
              contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
              from: fullSender,
              to: fullReceiver,
              amount: '10000000',
              displayAmount: '1.0000000',
              tokenSymbol: 'USDC',
              ledgerSequence: 123456,
              ledgerTimestamp: '2026-03-22T12:00:00Z',
              eventType: 'transfer'
            }
          ],
          pagination: { limit: 50, offset: 0, totalCount: 1 }
        })
      };
    };

    const program = createProgram({
      fetchFn: mockFetch,
      exitFn: () => {},
      logFn: (msg) => logs.push(msg),
      env: { WRAITH_URL: 'https://api.wraith.example', WRAITH_NETWORK: 'mainnet' }
    });

    await program.parseAsync([
      'node',
      'wraith',
      'transfers',
      '-a',
      fullReceiver,
      '--json'
    ]);

    assert.match(requestedUrl, /network=mainnet/);
    assert.equal(requestedHeaders['X-Network'], 'mainnet');

    const outputJson = JSON.parse(logs.join(''));
    assert.equal(outputJson.transfers[0].from, fullSender);
    assert.equal(outputJson.transfers[0].to, fullReceiver);
    assert.equal(outputJson.transfers[0].transactionHash, fullHash);
    assert.equal(outputJson.transfers[0].from.includes('...'), false);
    assert.equal(outputJson.transfers[0].to.includes('...'), false);
    assert.equal(outputJson.transfers[0].transactionHash.includes('...'), false);
  });

  it('exposes API error details and status when API returns non-2xx', async () => {
    let exitCode = null;
    const errors = [];

    const mockFetch = async () => ({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      json: async () => ({ error: 'Address GAAA has no recorded transfers' })
    });

    const program = createProgram({
      fetchFn: mockFetch,
      exitFn: (code) => {
        exitCode = code;
      },
      errFn: (msg) => errors.push(msg),
      env: { WRAITH_URL: 'https://api.wraith.example' }
    });

    await program.parseAsync(['node', 'wraith', 'transfers', '-a', 'GAAA']);

    assert.equal(exitCode, 1);
    const combinedErrors = errors.join('\n');
    assert.match(combinedErrors, /HTTP 404/);
    assert.match(combinedErrors, /Address GAAA has no recorded transfers/);
  });

  it('exposes rate limit message when API returns 429', async () => {
    let exitCode = null;
    const errors = [];

    const mockFetch = async () => ({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      json: async () => ({ message: 'Rate limit exceeded' })
    });

    const program = createProgram({
      fetchFn: mockFetch,
      exitFn: (code) => {
        exitCode = code;
      },
      errFn: (msg) => errors.push(msg),
      env: { WRAITH_URL: 'https://api.wraith.example' }
    });

    await program.parseAsync(['node', 'wraith', 'transfers', '-a', 'GAAA']);

    assert.equal(exitCode, 1);
    const combinedErrors = errors.join('\n');
    assert.match(combinedErrors, /Rate limit exceeded/);
    assert.match(combinedErrors, /Please wait before sending more requests/);
  });
});
