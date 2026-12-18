import type { RawEvent } from "../../rpc";
import type { EventSource } from "./rpc";
import { xdr } from "@stellar/stellar-sdk";

export type FetchLike = (input: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type HorizonSourceConfig = {
  baseUrl: string;
  eventPath: string;
  fetchImpl: FetchLike;
};

type HorizonEventPayload = {
  id?: string;
  paging_token?: string;
  ledger?: number;
  ledger_sequence?: number;
  ledgerClosedAt?: string;
  ledger_close_time?: string;
  ledgerCloseTime?: string;
  contractId?: string;
  contract_id?: string;
  txHash?: string;
  tx_hash?: string;
  topic?: unknown[];
  topics?: unknown[];
  value?: unknown;
};

function isScVal(val: unknown): val is xdr.ScVal {
  return (
    val instanceof xdr.ScVal ||
    (typeof val === "object" &&
      val !== null &&
      typeof (val as xdr.ScVal).switch === "function")
  );
}

function toScVal(val: unknown): xdr.ScVal | null {
  if (isScVal(val)) {
    return val;
  }
  if (typeof val === "string" && val.length > 0) {
    try {
      return xdr.ScVal.fromXDR(val, "base64");
    } catch {
      return null;
    }
  }
  if (Buffer.isBuffer(val)) {
    try {
      return xdr.ScVal.fromXDR(val);
    } catch {
      return null;
    }
  }
  if (val instanceof Uint8Array) {
    try {
      return xdr.ScVal.fromXDR(Buffer.from(val));
    } catch {
      return null;
    }
  }
  return null;
}

function buildUrl(baseUrl: string, path: string, params: Record<string, string>): string {
  const query = Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${baseUrl}${path}${query ? `?${query}` : ""}`;
}

function normalizeEvent(raw: HorizonEventPayload): RawEvent | null {
  const id = raw.id ?? raw.paging_token;
  if (!id || typeof id !== "string" || id.trim() === "") {
    return null;
  }

  const contractId = raw.contractId ?? raw.contract_id;
  if (!contractId || typeof contractId !== "string" || contractId.trim() === "") {
    return null;
  }

  const ledger = raw.ledger ?? raw.ledger_sequence;
  if (typeof ledger !== "number" || !Number.isInteger(ledger) || ledger <= 0) {
    return null;
  }

  const ledgerClosedAt = raw.ledgerClosedAt ?? raw.ledger_close_time ?? raw.ledgerCloseTime;
  if (!ledgerClosedAt || typeof ledgerClosedAt !== "string" || ledgerClosedAt.trim() === "") {
    return null;
  }

  const rawTopics = raw.topic ?? raw.topics;
  if (!Array.isArray(rawTopics)) {
    return null;
  }

  const topic: xdr.ScVal[] = [];
  for (const t of rawTopics) {
    const scVal = toScVal(t);
    if (!scVal) {
      return null;
    }
    topic.push(scVal);
  }

  const value = toScVal(raw.value);
  if (!value) {
    return null;
  }

  return {
    id,
    type: "contract",
    ledger,
    ledgerClosedAt,
    contractId,
    txHash: raw.txHash ?? raw.tx_hash ?? "",
    topic,
    value,
  };
}

async function fetchJson<T>(url: string, fetchImpl: FetchLike): Promise<T> {
  if (!fetchImpl) {
    throw new Error("[indexer] Global fetch is unavailable.");
  }

  const response = await fetchImpl(url, {
    headers: { Accept: "application/json" },
  });

  if (!response.ok) {
    throw new Error(`[indexer] Horizon request failed with ${response.status}`);
  }

  return response.json() as Promise<T>;
}

export function createHorizonSource(config: HorizonSourceConfig): EventSource {
  const { baseUrl, eventPath, fetchImpl } = config;

  return {
    name: "horizon",
    async isHealthy() {
      try {
        await this.getLatestLedger();
        return true;
      } catch {
        return false;
      }
    },
    async getLatestLedger() {
      const url = buildUrl(baseUrl, "/ledgers", { order: "desc", limit: "1" });

      const payload = await fetchJson<{ _embedded?: { records?: Array<{ sequence?: number }> } }>(url, fetchImpl);
      const latest = payload._embedded?.records?.[0]?.sequence;
      if (typeof latest !== "number") {
        throw new Error("[indexer] Horizon ledger tip unavailable.");
      }
      return latest;
    },
    async fetchEvents(startLedger, endLedger, contractIds, limit = 10_000) {
      const url = buildUrl(baseUrl, eventPath, {
        start_ledger: String(startLedger),
        end_ledger: String(endLedger),
        limit: String(limit),
      });

      const targetUrl =
        contractIds.length > 0
          ? `${url}${url.includes("?") ? "&" : "?"}contract_ids=${encodeURIComponent(contractIds.join(","))}`
          : url;

      const payload = await fetchJson<{
        records?: HorizonEventPayload[];
        _embedded?: { records?: HorizonEventPayload[] };
      }>(targetUrl, fetchImpl);

      const records = payload.records ?? payload._embedded?.records ?? [];
      let droppedCount = 0;
      let maxAllowedLedger = Infinity;
      const events: RawEvent[] = [];

      for (const record of records) {
        const normalized = normalizeEvent(record);
        if (!normalized) {
          droppedCount++;
          const rawLedger = record.ledger ?? record.ledger_sequence;
          const droppedLedger =
            typeof rawLedger === "number" && Number.isInteger(rawLedger) && rawLedger > 0
              ? rawLedger
              : startLedger;
          maxAllowedLedger = Math.min(maxAllowedLedger, droppedLedger);
          continue;
        }

        events.push(normalized);
      }

      if (droppedCount > 0) {
        console.warn(`[indexer/horizon] Dropped ${droppedCount} invalid or unreadable record(s).`);
      }

      const normalHighest = events.reduce((max, event) => Math.max(max, event.ledger), startLedger);
      const highestLedger = Math.min(maxAllowedLedger, normalHighest);

      return { events, highestLedger };
    },
  };
}
