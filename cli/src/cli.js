/**
 * CLI Program definition and command routing using Commander.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import Table from 'cli-table3';
import { WebSocket } from 'ws';

import {
  resolveBaseUrl,
  getMissingUrlMessage,
  resolveNetwork,
  resolveTimeout
} from './config.js';
import { formatErrorMessage } from './errors.js';
import { buildWsUrl } from './url.js';
import { truncate, formatDate } from './formatters.js';
import { apiRequest } from './client.js';
import { getReconnectDelay } from './reconnect.js';

/**
 * Factory creating the Commander CLI application.
 * Injectable dependencies allow isolated unit and integration testing.
 */
export function createProgram({
  fetchFn = globalThis.fetch,
  wsFactory = null,
  exitFn = process.exit,
  logFn = console.log,
  errFn = console.error,
  env = process.env
} = {}) {
  const program = new Command();

  program
    .name('wraith')
    .description('👻 CLI for Wraith — Stellar Soroban incoming token transfer indexer')
    .version('1.0.0')
    .option('-u, --url <url>', 'Wraith API base URL (overrides WRAITH_URL env variable)')
    .option('-n, --network <testnet|mainnet>', 'Stellar network (testnet or mainnet, overrides WRAITH_NETWORK)')
    .option('--timeout <seconds>', 'Request timeout in seconds (default: 15, overrides WRAITH_TIMEOUT)');

  function resolveContext(cmd) {
    const globalOpts = program.opts();
    const cmdOpts = cmd.opts ? cmd.opts() : {};

    const rawUrl = cmdOpts.url || globalOpts.url;
    const baseUrl = resolveBaseUrl(rawUrl, env.WRAITH_URL);
    if (!baseUrl) {
      errFn(chalk.red(getMissingUrlMessage()));
      exitFn(1);
      return null;
    }

    let network;
    try {
      const rawNetwork = cmdOpts.network || globalOpts.network;
      network = resolveNetwork(rawNetwork, env.WRAITH_NETWORK);
    } catch (err) {
      errFn(chalk.red(`Error: ${err.message}`));
      exitFn(1);
      return null;
    }

    let timeoutSeconds;
    try {
      const rawTimeout = cmdOpts.timeout || globalOpts.timeout;
      timeoutSeconds = resolveTimeout(rawTimeout, env.WRAITH_TIMEOUT);
    } catch (err) {
      errFn(chalk.red(`Error: ${err.message}`));
      exitFn(1);
      return null;
    }

    return { baseUrl, network, timeoutSeconds };
  }

  // ── Command: transfers ────────────────────────────────────────────────────────

  program
    .command('transfers')
    .description('Query token transfers for a given Stellar address')
    .requiredOption('-a, --account <address>', 'Stellar G... address to query')
    .option('-c, --contract <id>', 'Filter by token contract ID (C...)')
    .option('-d, --direction <type>', 'Transfer direction: incoming, outgoing, or all', 'all')
    .option('--from-ledger <num>', 'Filter from a specific ledger sequence')
    .option('--to-ledger <num>', 'Filter to a specific ledger sequence')
    .option('--from-date <date>', 'Filter from a specific ISO 8601 date')
    .option('--to-date <date>', 'Filter to a specific ISO 8601 date')
    .option('--event-type <types>', 'Comma-separated event types (transfer,mint,burn,clawback)')
    .option('--limit <limit>', 'Page size limit (default: 50, max: 200)')
    .option('--offset <offset>', 'Pagination offset (default: 0)')
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (options, cmd) => {
      const ctx = resolveContext(cmd);
      if (!ctx) return;

      try {
        const address = options.account;
        const direction = options.direction.toLowerCase();

        let endpoint = `/transfers/address/${address}`;
        if (direction === 'incoming') {
          endpoint = `/transfers/incoming/${address}`;
        } else if (direction === 'outgoing') {
          endpoint = `/transfers/outgoing/${address}`;
        } else if (direction !== 'all') {
          errFn(chalk.red(`Error: Invalid direction "${direction}". Use 'incoming', 'outgoing', or 'all'.`));
          exitFn(1);
          return;
        }

        const params = {
          contractId: options.contract,
          fromLedger: options.fromLedger,
          toLedger: options.toLedger,
          fromDate: options.fromDate,
          toDate: options.toDate,
          eventType: options.eventType,
          limit: options.limit,
          offset: options.offset,
        };

        const result = await apiRequest({
          baseUrl: ctx.baseUrl,
          endpoint,
          queryParams: params,
          network: ctx.network,
          timeoutSeconds: ctx.timeoutSeconds,
          fetchFn
        });

        if (options.json) {
          logFn(JSON.stringify(result, null, 2));
          return;
        }

        if (!result.transfers || result.transfers.length === 0) {
          logFn(chalk.yellow('No transfers found matching the criteria.'));
          return;
        }

        logFn(chalk.bold(`\n👻 Transfers for ${chalk.cyan(address)}`));
        logFn(chalk.gray(`Showing ${result.transfers.length} of ${result.total} total transfers\n`));

        const table = new Table({
          head: [
            chalk.blue('Date (UTC)'),
            chalk.blue('Type'),
            direction === 'all' ? chalk.blue('Dir') : null,
            chalk.blue('From Address'),
            chalk.blue('To Address'),
            chalk.blue('Amount'),
            chalk.blue('Token / Contract'),
            chalk.blue('Ledger'),
            chalk.blue('Tx Hash'),
          ].filter(Boolean),
          colWidths: [21, 10, direction === 'all' ? 10 : null, 18, 18, 16, 18, 10, 14].filter(Boolean),
          wordWrap: true,
        });

        result.transfers.forEach((t) => {
          const typeColor = t.eventType === 'mint' ? chalk.green
                          : t.eventType === 'burn' ? chalk.red
                          : t.eventType === 'clawback' ? chalk.red
                          : chalk.white;

          const dirColor = t.direction === 'incoming' ? chalk.green : chalk.red;

          const row = [
            formatDate(t.ledgerClosedAt),
            typeColor(t.eventType),
            direction === 'all' ? dirColor(t.direction || '') : null,
            truncate(t.fromAddress),
            truncate(t.toAddress),
            chalk.bold(t.displayAmount),
            chalk.cyan(truncate(t.contractId)),
            t.ledger.toString(),
            truncate(t.txHash, 6, 4),
          ].filter(Boolean);

          table.push(row);
        });

        logFn(table.toString());
      } catch (err) {
        errFn(chalk.red(formatErrorMessage(err, ctx.baseUrl)));
        exitFn(1);
      }
    });

  // ── Command: summary ──────────────────────────────────────────────────────────

  program
    .command('summary <address>')
    .description('Get token balance and transaction activity summaries')
    .option('-c, --contract <id>', 'Filter summary by token contract ID (C...)')
    .option('--from-date <date>', 'Filter from a specific ISO 8601 date')
    .option('--to-date <date>', 'Filter to a specific ISO 8601 date')
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (address, options, cmd) => {
      const ctx = resolveContext(cmd);
      if (!ctx) return;

      try {
        const params = {
          contractId: options.contract,
          fromDate: options.fromDate,
          toDate: options.toDate,
        };

        const result = await apiRequest({
          baseUrl: ctx.baseUrl,
          endpoint: `/summary/${address}`,
          queryParams: params,
          network: ctx.network,
          timeoutSeconds: ctx.timeoutSeconds,
          fetchFn
        });

        if (options.json) {
          logFn(JSON.stringify(result, null, 2));
          return;
        }

        if (!result.tokens || result.tokens.length === 0) {
          logFn(chalk.yellow('No token summary records found for this account.'));
          return;
        }

        logFn(chalk.bold(`\n📊 Token Summary for ${chalk.cyan(address)}`));
        if (result.window?.fromDate || result.window?.toDate) {
          const start = result.window.fromDate ? formatDate(result.window.fromDate) : 'Beginning';
          const end = result.window.toDate ? formatDate(result.window.toDate) : 'Present';
          logFn(chalk.gray(`Timeframe: ${start} to ${end}`));
        }
        logFn();

        const table = new Table({
          head: [
            chalk.blue('Token / Contract'),
            chalk.blue('Total Received'),
            chalk.blue('Total Sent'),
            chalk.blue('Net Flow'),
            chalk.blue('Tx Count'),
          ],
          colWidths: [22, 18, 18, 18, 10],
        });

        result.tokens.forEach((t) => {
          const netFlowBig = BigInt(t.netFlow);
          const netFlowColor = netFlowBig > 0n ? chalk.green : netFlowBig < 0n ? chalk.red : chalk.white;

          table.push([
            chalk.cyan(truncate(t.contractId)),
            t.displayTotalReceived,
            t.displayTotalSent,
            netFlowColor(t.displayNetFlow),
            t.txCount.toString(),
          ]);
        });

        logFn(table.toString());
      } catch (err) {
        errFn(chalk.red(formatErrorMessage(err, ctx.baseUrl)));
        exitFn(1);
      }
    });

  // ── Command: watch ────────────────────────────────────────────────────────────

  program
    .command('watch <address>')
    .description('Stream live incoming/outgoing transfers for an address via WebSockets')
    .option('-c, --contract <id>', 'Filter events by token contract ID (C...)')
    .option('--json', 'Output live events as raw JSON lines')
    .action((address, options, cmd) => {
      const ctx = resolveContext(cmd);
      if (!ctx) return;

      const wsUrl = buildWsUrl(ctx.baseUrl, address, ctx.network);

      if (!options.json) {
        logFn(chalk.bold(`\n👀 Watching transfers for ${chalk.cyan(address)}`));
        logFn(chalk.gray(`Connecting to stream at: ${wsUrl}`));
        if (options.contract) {
          logFn(chalk.gray(`Filter: showing only contract ${chalk.cyan(options.contract)}`));
        }
        logFn(chalk.gray('Press Ctrl+C to stop.\n'));
      }

      let attempt = 0;
      let stopped = false;
      let activeWs = null;
      let reconnectTimer = null;

      const stopWatching = () => {
        stopped = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (activeWs) {
          try {
            activeWs.close();
          } catch {}
          activeWs = null;
        }
        if (!options.json) {
          logFn(chalk.gray('\nStopped watching. Goodbye!'));
        }
        exitFn(0);
      };

      process.once('SIGINT', stopWatching);

      function connect() {
        if (stopped) return;

        const ws = wsFactory ? wsFactory(wsUrl) : new WebSocket(wsUrl);
        activeWs = ws;

        ws.on('open', () => {
          attempt = 0; // Reset backoff upon successful connection
          if (!options.json) {
            logFn(chalk.green('⚡ Connection established! Listening for new events...\n'));
          }
        });

        ws.on('message', (data) => {
          try {
            const transfer = JSON.parse(data.toString());

            // Apply contract filter locally if requested
            if (options.contract && transfer.contractId !== options.contract) {
              return;
            }

            if (options.json) {
              logFn(JSON.stringify(transfer));
              return;
            }

            const dateStr = formatDate(transfer.ledgerClosedAt).split(' ')[1] || transfer.ledgerClosedAt;
            const amt = chalk.bold(transfer.displayAmount);
            const token = chalk.cyan(truncate(transfer.contractId, 6, 6));

            let action = '';
            if (transfer.eventType === 'mint') {
              action = `${chalk.green('MINT')} ${amt} ${token} to ${chalk.yellow(truncate(transfer.toAddress))}`;
            } else if (transfer.eventType === 'burn') {
              action = `${chalk.red('BURN')} ${amt} ${token} from ${chalk.yellow(transfer.fromAddress ? truncate(transfer.fromAddress) : 'null')}`;
            } else if (transfer.eventType === 'clawback') {
              action = `${chalk.red('CLAWBACK')} ${amt} ${token} from ${chalk.yellow(transfer.fromAddress ? truncate(transfer.fromAddress) : 'null')}`;
            } else {
              // Standard transfer
              if (transfer.fromAddress === address) {
                action = `${chalk.red('SENT')} ${amt} ${token} -> ${chalk.yellow(truncate(transfer.toAddress))}`;
              } else {
                action = `${chalk.green('RECV')} ${amt} ${token} <- ${chalk.yellow(truncate(transfer.fromAddress))}`;
              }
            }

            logFn(`[${chalk.gray(dateStr)}] Ledger ${chalk.blue(transfer.ledger)} | ${action}`);
          } catch (err) {
            if (!options.json) {
              errFn(chalk.red(`Error processing live event: ${err.message}`));
            }
          }
        });

        ws.on('error', (err) => {
          if (!options.json) {
            errFn(chalk.yellow(`WebSocket Error: ${err.message}`));
          }
        });

        ws.on('close', (code, reason) => {
          if (stopped) return;
          const delay = getReconnectDelay(attempt++);
          if (!options.json) {
            logFn(
              chalk.yellow(
                `\n🔌 Connection closed by server (code ${code}): ${reason ? reason.toString() : 'Socket closed'}. Reconnecting in ${delay / 1000}s...`
              )
            );
          }
          reconnectTimer = setTimeout(() => {
            if (!stopped) {
              connect();
            }
          }, delay);
        });
      }

      connect();
    });

  // ── Command: webhooks ─────────────────────────────────────────────────────────

  const webhooks = program
    .command('webhooks')
    .description('Manage webhook subscriptions (subcommand)');

  webhooks
    .command('list')
    .description('List all registered webhooks')
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (options, cmd) => {
      const ctx = resolveContext(cmd);
      if (!ctx) return;

      try {
        const result = await apiRequest({
          baseUrl: ctx.baseUrl,
          endpoint: '/webhooks',
          network: ctx.network,
          timeoutSeconds: ctx.timeoutSeconds,
          fetchFn
        });

        if (options.json) {
          logFn(JSON.stringify(result, null, 2));
          return;
        }

        if (!result || result.length === 0) {
          logFn(chalk.yellow('No webhooks registered.'));
          return;
        }

        logFn(chalk.bold('\n🪝  Active Webhooks\n'));
        const table = new Table({
          head: [chalk.blue('ID'), chalk.blue('URL'), chalk.blue('Events'), chalk.blue('Created At')],
          colWidths: [8, 40, 30, 22],
        });

        result.forEach((w) => {
          table.push([
            w.id.toString(),
            w.url,
            w.events ? w.events.join(', ') : 'all',
            formatDate(w.createdAt),
          ]);
        });

        logFn(table.toString());
      } catch (err) {
        if (err.status === 404 || err.message.includes('404')) {
          logFn(chalk.yellow('\n⚠️  Webhook management is not supported by the current Wraith API server (returned 404).'));
          logFn(chalk.gray('The webhooks command is fully prepared and will function once the REST API endpoints are online.'));
        } else {
          errFn(chalk.red(formatErrorMessage(err, ctx.baseUrl)));
          exitFn(1);
        }
      }
    });

  webhooks
    .command('create <url>')
    .description('Register a new webhook subscription')
    .option('-e, --events <list>', 'Comma-separated event types to subscribe to (e.g. transfer,mint)')
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (url, options, cmd) => {
      const ctx = resolveContext(cmd);
      if (!ctx) return;

      try {
        const params = {
          url,
          events: options.events ? options.events.split(',').map((e) => e.trim()) : undefined,
        };

        const result = await apiRequest({
          baseUrl: ctx.baseUrl,
          endpoint: '/webhooks',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
          network: ctx.network,
          timeoutSeconds: ctx.timeoutSeconds,
          fetchFn
        });

        if (options.json) {
          logFn(JSON.stringify(result, null, 2));
          return;
        }

        logFn(chalk.green(`\n✅ Webhook successfully created with ID ${chalk.bold(result.id)}!`));
        logFn(chalk.gray(`Subscribed URL: ${chalk.cyan(url)}`));
      } catch (err) {
        if (err.status === 404 || err.message.includes('404')) {
          logFn(chalk.yellow('\n⚠️  Webhook management is not supported by the current Wraith API server (returned 404).'));
          logFn(chalk.gray('The webhooks command is fully prepared and will function once the REST API endpoints are online.'));
        } else {
          errFn(chalk.red(formatErrorMessage(err, ctx.baseUrl)));
          exitFn(1);
        }
      }
    });

  webhooks
    .command('delete <id>')
    .description('Delete a webhook subscription')
    .option('--json', 'Output raw machine-readable JSON')
    .action(async (id, options, cmd) => {
      const ctx = resolveContext(cmd);
      if (!ctx) return;

      try {
        const result = await apiRequest({
          baseUrl: ctx.baseUrl,
          endpoint: `/webhooks/${id}`,
          method: 'DELETE',
          network: ctx.network,
          timeoutSeconds: ctx.timeoutSeconds,
          fetchFn
        });

        if (options.json) {
          logFn(JSON.stringify(result, null, 2));
          return;
        }

        logFn(chalk.green(`\n✅ Webhook ID ${chalk.bold(id)} successfully deleted.`));
      } catch (err) {
        if (err.status === 404 || err.message.includes('404')) {
          logFn(chalk.yellow('\n⚠️  Webhook management is not supported by the current Wraith API server (returned 404).'));
          logFn(chalk.gray('The webhooks command is fully prepared and will function once the REST API endpoints are online.'));
        } else {
          errFn(chalk.red(formatErrorMessage(err, ctx.baseUrl)));
          exitFn(1);
        }
      }
    });

  return program;
}
