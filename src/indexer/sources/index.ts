import type { RawEvent } from "../../rpc";
import { createHorizonSource, type FetchLike, type HorizonSourceConfig } from "./horizon";
import { createRpcSource, type EventSource } from "./rpc";
import { currentNetwork, type Network } from "../../network";
import { indexerActiveSource } from "../../metrics";

export const FAILURE_THRESHOLD = 3;
export const PRIMARY_COOLDOWN_MS = 60_000;

export type SourceSwitcherConfig = {
  horizonUrl?: string;
  horizonEventsPath?: string;
  fetchImpl: FetchLike;
  /** Which chain this switcher reads. Defaults to the configured network. */
  network?: Network;
  failureThreshold?: number;
  primaryCooldownMs?: number;
};

export interface SourceSwitcher {
  getLatestLedger(): Promise<number>;
  fetchEvents(
    startLedger: number,
    endLedger: number,
    contractIds: string[],
    limit?: number
  ): Promise<{ events: RawEvent[]; highestLedger: number }>;
  getActiveSourceName(): Promise<string>;
}

function isTruthySource(source: EventSource | null): source is EventSource {
  return source !== null;
}

export function createSourceSwitcherWithConfig(config: SourceSwitcherConfig): SourceSwitcher {
  const network = config.network ?? currentNetwork();
  const failureThreshold = config.failureThreshold ?? FAILURE_THRESHOLD;
  const primaryCooldownMs = config.primaryCooldownMs ?? PRIMARY_COOLDOWN_MS;

  const sources = [
    createRpcSource(config.network),
    config.horizonUrl
      ? createHorizonSource({
          baseUrl: config.horizonUrl.replace(/\/$/, ""),
          eventPath: config.horizonEventsPath ?? "/events",
          fetchImpl: config.fetchImpl,
        } satisfies HorizonSourceConfig)
      : null,
  ].filter(isTruthySource);

  if (sources.length === 0) {
    throw new Error("[indexer] No event sources configured.");
  }

  const primary = sources[0];
  const fallback = sources.length > 1 ? sources[1] : undefined;

  let activeSource = primary;
  let consecutiveFailures = 0;
  let fallbackStartedAt = 0;

  function recordActive(sourceName: string): void {
    if (sourceName === "rpc") {
      indexerActiveSource.set({ network, source: "rpc" }, 1);
      indexerActiveSource.set({ network, source: "horizon" }, 0);
    } else if (sourceName === "horizon") {
      indexerActiveSource.set({ network, source: "rpc" }, 0);
      indexerActiveSource.set({ network, source: "horizon" }, 1);
    }
  }

  // Record initial metric state on creation
  recordActive(activeSource.name);

  async function execute<T>(op: (source: EventSource) => Promise<T>): Promise<T> {
    // After cooldown, try primary source again and switch back when it answers
    if (activeSource !== primary && Date.now() - fallbackStartedAt >= primaryCooldownMs) {
      try {
        const result = await op(primary);
        consecutiveFailures = 0;
        activeSource = primary;
        recordActive(primary.name);
        return result;
      } catch {
        fallbackStartedAt = Date.now();
        return await op(activeSource);
      }
    }

    try {
      const result = await op(activeSource);
      if (activeSource === primary) {
        consecutiveFailures = 0;
      }
      return result;
    } catch (error) {
      if (activeSource === primary) {
        consecutiveFailures++;
        if (consecutiveFailures >= failureThreshold && fallback) {
          activeSource = fallback;
          fallbackStartedAt = Date.now();
          recordActive(fallback.name);
          return await op(fallback);
        }
      }
      throw error;
    }
  }

  return {
    async getLatestLedger() {
      return execute((source) => source.getLatestLedger());
    },
    async fetchEvents(startLedger, endLedger, contractIds, limit) {
      return execute((source) => source.fetchEvents(startLedger, endLedger, contractIds, limit));
    },
    async getActiveSourceName() {
      return activeSource.name;
    },
  };
}

export function createSourceSwitcher(config: SourceSwitcherConfig): SourceSwitcher {
  return createSourceSwitcherWithConfig(config);
}
