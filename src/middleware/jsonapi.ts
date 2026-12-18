import { Request, Response, NextFunction } from "express";

const JSON_API_MEDIA_TYPE = "application/vnd.api+json";

function isJsonApiRequest(req: Request): boolean {
  const accept = req.headers.accept;
  if (!accept) return false;
  const types = Array.isArray(accept)
    ? accept
    : accept.split(",").map((t) => t.trim().split(";")[0].trim());
  return types.includes(JSON_API_MEDIA_TYPE);
}

type JsonApiResource = {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, JsonApiResourceIdentifier | JsonApiResourceIdentifier[]>;
};

type JsonApiResourceIdentifier = {
  id: string;
  type: string;
};

type JsonApiResponse = {
  data?: JsonApiResource | JsonApiResource[] | null;
  meta?: Record<string, unknown>;
  links?: Record<string, string>;
  errors?: JsonApiError[];
};

type JsonApiError = {
  status?: string;
  code?: string;
  title: string;
  detail?: string;
};

function toIsoString(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "string") return val;
  return String(val);
}

function determineResourceType(endpoint: string, body?: unknown): string | null {
  if (endpoint.includes("/transfers/address/")) return "transfer";
  if (endpoint.includes("/transfers/incoming/")) return "transfer";
  if (endpoint.includes("/transfers/outgoing/")) return "transfer";
  if (endpoint.includes("/transfers/tx/")) return "transfer";
  if (endpoint.includes("/transfers/")) return "transfer";
  if (endpoint.includes("/summary/")) return "token-summary";
  if (endpoint.includes("/accounts/") && endpoint.includes("/transfers")) return "transfer";
  if (endpoint.includes("/accounts/") && endpoint.includes("/balance")) return "account-balance";
  if (endpoint.includes("/accounts/") && endpoint.includes("/summary")) return "account-summary";
  if (endpoint.includes("/assets/popular")) return "popular-asset";
  if (endpoint.includes("/nfts/transfers")) return "nft-transfer";
  if (endpoint.includes("/nfts/owners/")) return "nft-owner";
  if (endpoint.includes("/status")) return "status";
  if (endpoint.includes("/healthz")) return "health";
  if (endpoint.includes("/readyz")) return "readiness";
  if (endpoint.includes("/accounts/")) return "account-summary";

  if (body && typeof body === "object" && !Array.isArray(body)) {
    const r = body as Record<string, unknown>;
    if (r.transfers && Array.isArray(r.transfers)) return "transfer";
    if (r.tokens && Array.isArray(r.tokens)) return "token-summary";
    if (r.balances && Array.isArray(r.balances)) return "account-balance";
    if (r.assets && Array.isArray(r.assets)) {
      if ("window" in r || "by" in r) return "popular-asset";
      if ("address" in r) return "account-summary";
      return "popular-asset";
    }
    if (r.contract && r.token_id) return "nft-owner";
  }

  return null;
}

function toResourceId(record: Record<string, unknown>, type: string): string {
  switch (type) {
    case "transfer":
      return String((record as { eventId?: unknown }).eventId ?? record.id ?? "");
    case "token-summary":
    case "account-summary":
    case "account-balance":
    case "popular-asset":
      return String((record as { contractId?: unknown }).contractId ?? record.id ?? "");
    case "nft-transfer":
      return String((record as { eventId?: unknown }).eventId ?? record.id ?? "");
    case "nft-owner":
      return `${String((record as { contract?: unknown }).contract ?? "")}-${String((record as { token_id?: unknown }).token_id ?? record.tokenId ?? "")}`;
    default:
      return String(record.id ?? record.contractId ?? "");
  }
}

function recordToResource(record: Record<string, unknown>, type: string): JsonApiResource {
  const { id, ...attributes } = record;
  const resourceId = toResourceId(record, type);

  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value instanceof Date) {
      normalized[key] = value.toISOString();
    } else if (typeof value === "bigint") {
      normalized[key] = value.toString();
    } else {
      normalized[key] = value;
    }
  }

  const resource: JsonApiResource = {
    id: resourceId,
    type,
    attributes: normalized,
  };

  return resource;
}

function transformTransfersResponse(body: { transfers: Record<string, unknown>[]; total?: number; hasMore?: boolean; limit?: number; offset?: number; nextCursor?: string | null }, endpoint: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const type = determineResourceType(endpoint, body) ?? "transfer";
  const data = body.transfers.map((t) => recordToResource(t as Record<string, unknown>, type));
  const meta: Record<string, unknown> = {};
  if (typeof body.total === "number") meta.total = body.total;
  if (typeof body.hasMore === "boolean") meta.hasMore = body.hasMore;
  if (typeof body.limit === "number") meta.limit = body.limit;
  if (typeof body.offset === "number") meta.offset = body.offset;
  if (body.nextCursor) meta.nextCursor = body.nextCursor;
  return { data, meta };
}

function transformSummaryResponse(body: { address: string; window?: { fromDate?: Date | string | null; toDate?: Date | string | null }; tokens: Record<string, unknown>[] }, endpoint: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const type = determineResourceType(endpoint, body) ?? "token-summary";
  const data = body.tokens.map((t) => recordToResource(t as Record<string, unknown>, type));
  const meta: Record<string, unknown> = {
    address: body.address,
    window: {
      fromDate: toIsoString(body.window?.fromDate),
      toDate: toIsoString(body.window?.toDate),
    },
  };
  return { data, meta };
}

function transformAccountSummaryResponse(body: { address?: string; assets: Record<string, unknown>[] }, endpoint: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const type = determineResourceType(endpoint, body) ?? "account-summary";
  const data = body.assets.map((a) => recordToResource(a as Record<string, unknown>, type));
  const meta: Record<string, unknown> = {};
  if (body.address !== undefined) meta.address = body.address;
  return { data, meta };
}

function transformBalancesResponse(body: { address?: string; network?: string; balances: Record<string, unknown>[]; derivedFromLedger?: boolean; note?: string }, endpoint: string): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const type = determineResourceType(endpoint, body) ?? "account-balance";
  const data = body.balances.map((b) => recordToResource(b as Record<string, unknown>, type));
  const meta: Record<string, unknown> = {};
  if (body.address !== undefined) meta.address = body.address;
  if (body.network !== undefined) meta.network = body.network;
  if (body.derivedFromLedger !== undefined) meta.derivedFromLedger = body.derivedFromLedger;
  if (body.note !== undefined) meta.note = body.note;
  return { data, meta };
}

function transformAssetsResponse(body: { window: string; by: string; limit: number; offset: number; total: number; assets: Record<string, unknown>[] }): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const data = body.assets.map((a) => recordToResource(a as Record<string, unknown>, "popular-asset"));
  const meta = {
    window: body.window,
    by: body.by,
    limit: body.limit,
    offset: body.offset,
    total: body.total,
  };
  return { data, meta };
}

function transformNftTransfersResponse(body: { transfers: Record<string, unknown>[]; total?: number; hasMore?: boolean; limit?: number; offset?: number; nextCursor?: string | null }): { data: JsonApiResource[]; meta: Record<string, unknown> } {
  const data = body.transfers.map((t) => recordToResource(t as Record<string, unknown>, "nft-transfer"));
  const meta: Record<string, unknown> = {};
  if (typeof body.total === "number") meta.total = body.total;
  if (typeof body.hasMore === "boolean") meta.hasMore = body.hasMore;
  if (typeof body.limit === "number") meta.limit = body.limit;
  if (typeof body.offset === "number") meta.offset = body.offset;
  if (body.nextCursor) meta.nextCursor = body.nextCursor;
  return { data, meta };
}

function transformNftOwnerResponse(body: { contract: string; token_id: string; owner?: string; metadata?: { name: string | null; tokenUri: string | null } | null }): { data: JsonApiResource | null; meta: Record<string, unknown> } {
  const data = body.owner
    ? recordToResource({ ...body, id: `${body.contract}-${body.token_id}` } as Record<string, unknown>, "nft-owner")
    : null;
  const meta = {
    contract: body.contract,
    token_id: body.token_id,
  };
  return { data, meta };
}

function transformSimpleResponse(body: Record<string, unknown>, endpoint: string): { data: JsonApiResource; meta: Record<string, unknown> } {
  const type = determineResourceType(endpoint, body);
  if (type) {
    return { data: recordToResource(body, type), meta: {} };
  }
  return { data: { id: "1", type: "generic", attributes: body }, meta: {} };
}

export function jsonApiMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method === "GET" && isJsonApiRequest(req)) {
    const originalJson = res.json.bind(res);

    res.json = (function (this: Response, body: unknown): Response {
      const statusCode = res.statusCode || 200;
      const jsonApiBody = transformToJsonApi(body, req.path, statusCode);
      this.setHeader("Content-Type", JSON_API_MEDIA_TYPE);
      return originalJson(jsonApiBody);
    }).bind(res) as typeof res.json;
  }
  next();
}

/**
 * Fields the stale-read middleware in `api.ts` writes onto a body.
 *
 * That middleware is mounted after this one, so its `res.json` wrapper runs
 * first and hands us a body that already carries them. Left alone they were
 * dropped from every collection (the transforms below only read the list) and
 * filed as resource attributes everywhere else, so a JSON:API client could not
 * tell it was reading data from an outage. They describe the response, not a
 * resource, which in JSON:API is what `meta` is for.
 */
const STALE_READ_KEYS = ["stale", "as_of_ledger", "indexer_running"] as const;

const TOP_LEVEL_KEYS = new Set(["data", "errors", "meta", "links", "jsonapi", "included"]);

/** A body that is already a JSON:API document is passed on as it is. */
function isJsonApiDocument(body: Record<string, unknown>): boolean {
  const keys = Object.keys(body);
  if (keys.length === 0) return false;
  if (!keys.every((k) => TOP_LEVEL_KEYS.has(k))) return false;
  return "data" in body || Array.isArray(body.errors);
}

export function transformToJsonApi(body: unknown, endpoint: string, statusCode: number = 200): JsonApiResponse {
  if (!body || typeof body !== "object") {
    return { data: null };
  }

  if (Array.isArray(body)) {
    const type = determineResourceType(endpoint, body) ?? "generic";
    return {
      data: body
        .filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item))
        .map((item) => recordToResource(item, type)),
    };
  }

  const record = body as Record<string, unknown>;
  if (isJsonApiDocument(record)) return record as JsonApiResponse;

  const staleMeta: Record<string, unknown> = {};
  const bodyRecord: Record<string, unknown> = { ...record };
  for (const key of STALE_READ_KEYS) {
    if (key in bodyRecord) {
      staleMeta[key] = bodyRecord[key];
      delete bodyRecord[key];
    }
  }

  const doc = transformBody(bodyRecord, endpoint, statusCode);
  if (Object.keys(staleMeta).length > 0 && !doc.errors) {
    doc.meta = { ...(doc.meta ?? {}), ...staleMeta };
  }
  return doc;
}

function transformBody(bodyRecord: Record<string, unknown>, endpoint: string, statusCode: number): JsonApiResponse {
  if (bodyRecord.error) {
    const errorObj: JsonApiError = {
      status: String(statusCode),
      title: typeof bodyRecord.title === "string" ? bodyRecord.title : "Error",
      detail: String(bodyRecord.detail ?? bodyRecord.error),
    };
    const code =
      bodyRecord.code ??
      (typeof bodyRecord.error === "object" && bodyRecord.error !== null
        ? (bodyRecord.error as Record<string, unknown>).code
        : undefined);
    if (code !== undefined) {
      errorObj.code = String(code);
    }
    return {
      errors: [errorObj],
    };
  }

  const routeType = determineResourceType(endpoint, bodyRecord);

  if (routeType === "account-balance" && bodyRecord.balances && Array.isArray(bodyRecord.balances)) {
    return transformBalancesResponse(bodyRecord as any, endpoint) as unknown as JsonApiResponse;
  }

  if (routeType === "account-summary" && bodyRecord.assets && Array.isArray(bodyRecord.assets)) {
    return transformAccountSummaryResponse(bodyRecord as any, endpoint) as unknown as JsonApiResponse;
  }

  if (routeType === "popular-asset" && bodyRecord.assets && Array.isArray(bodyRecord.assets)) {
    return transformAssetsResponse(bodyRecord as any) as unknown as JsonApiResponse;
  }

  if (bodyRecord.transfers && Array.isArray(bodyRecord.transfers)) {
    return transformTransfersResponse(bodyRecord as { transfers: Record<string, unknown>[]; total?: number; hasMore?: boolean; limit?: number; offset?: number; nextCursor?: string | null }, endpoint) as unknown as JsonApiResponse;
  }

  if (bodyRecord.tokens && Array.isArray(bodyRecord.tokens)) {
    return transformSummaryResponse(bodyRecord as { address: string; window?: { fromDate?: Date | string | null; toDate?: Date | string | null }; tokens: Record<string, unknown>[] }, endpoint) as unknown as JsonApiResponse;
  }

  if (bodyRecord.balances && Array.isArray(bodyRecord.balances)) {
    return transformBalancesResponse(bodyRecord as any, endpoint) as unknown as JsonApiResponse;
  }

  if (bodyRecord.assets && Array.isArray(bodyRecord.assets)) {
    if ("address" in bodyRecord) {
      return transformAccountSummaryResponse(bodyRecord as any, endpoint) as unknown as JsonApiResponse;
    }
    return transformAssetsResponse(bodyRecord as { window: string; by: string; limit: number; offset: number; total: number; assets: Record<string, unknown>[] }) as unknown as JsonApiResponse;
  }

  if (bodyRecord.contract && bodyRecord.token_id) {
    return transformNftOwnerResponse(bodyRecord as { contract: string; token_id: string; owner?: string; metadata?: { name: string | null; tokenUri: string | null } | null }) as unknown as JsonApiResponse;
  }

  return transformSimpleResponse(bodyRecord, endpoint) as unknown as JsonApiResponse;
}
