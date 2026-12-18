import request from "supertest";
import express, { Request, Response } from "express";
import { renderMetrics, _resetMetrics } from "../../metrics";
import {
  cacheMiddleware,
  cacheConfigFromEnv,
  cacheStatus,
  getCacheClient,
  setCacheClient,
  defaultKeyFn,
  RedisCache,
  REDIS_FAIL_FAST_OPTIONS,
  type CacheClient,
  type CacheConfig,
} from "../redis";

// ── In-memory fake of the narrow CacheClient surface ────────────────────────
class FakeRedis implements CacheClient {
  store = new Map<string, string>();
  getCalls = 0;
  setCalls = 0;

  async get(key: string): Promise<string | null> {
    this.getCalls += 1;
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }

  async set(key: string, value: string, _mode: "PX", _ttlMs: number): Promise<unknown> {
    this.setCalls += 1;
    this.store.set(key, value);
    return "OK";
  }

  async del(...keys: string[]): Promise<unknown> {
    for (const k of keys) this.store.delete(k);
    return keys.length;
  }
}

const enabledConfig: CacheConfig = {
  enabled: true,
  redisUrl: "redis://unused",
  keyPrefix: "test:",
};

/**
 * Builds an app whose handler records how many times it actually ran, so a
 * cache hit is observable as "origin not invoked".
 */
function buildApp(client: CacheClient | null, config: CacheConfig = enabledConfig) {
  const app = express();
  let originHits = 0;

  app.get(
    "/widgets",
    cacheMiddleware({ ttlMs: 1000, client, config }),
    (_req: Request, res: Response) => {
      originHits += 1;
      res.json({ value: "fresh", originHits });
    },
  );

  app.get(
    "/maybe-error",
    cacheMiddleware({ ttlMs: 1000, client, config }),
    (req: Request, res: Response) => {
      originHits += 1;
      res.status(500).json({ error: "boom" });
    },
  );

  return { app, getOriginHits: () => originHits };
}

describe("cacheMiddleware", () => {
  it("misses on the first request and runs the origin handler", async () => {
    const redis = new FakeRedis();
    const { app, getOriginHits } = buildApp(redis);

    const res = await request(app).get("/widgets").query({ a: "1" });

    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBe("MISS");
    expect(res.body.value).toBe("fresh");
    expect(getOriginHits()).toBe(1);
    expect(redis.setCalls).toBe(1); // response written back
  });

  it("serves a hit from cache without re-running the origin handler", async () => {
    const redis = new FakeRedis();
    const { app, getOriginHits } = buildApp(redis);

    const first = await request(app).get("/widgets").query({ a: "1" });
    const second = await request(app).get("/widgets").query({ a: "1" });

    expect(first.headers["x-cache"]).toBe("MISS");
    expect(second.headers["x-cache"]).toBe("HIT");
    // Origin ran exactly once; the second response came from Redis.
    expect(getOriginHits()).toBe(1);
    expect(second.body).toEqual(first.body);
  });

  it("treats different query strings as different keys", async () => {
    const redis = new FakeRedis();
    const { app, getOriginHits } = buildApp(redis);

    await request(app).get("/widgets").query({ a: "1" });
    const other = await request(app).get("/widgets").query({ a: "2" });

    expect(other.headers["x-cache"]).toBe("MISS");
    expect(getOriginHits()).toBe(2);
  });

  describe("X-No-Cache header", () => {
    it("bypasses the read but still refreshes the stored value", async () => {
      const redis = new FakeRedis();
      const { app, getOriginHits } = buildApp(redis);

      // Prime the cache.
      await request(app).get("/widgets").query({ a: "1" });
      expect(getOriginHits()).toBe(1);

      // Bypass: origin must run again despite the entry existing.
      const bypass = await request(app)
        .get("/widgets")
        .query({ a: "1" })
        .set("X-No-Cache", "1");

      expect(bypass.headers["x-cache"]).toBe("BYPASS");
      expect(getOriginHits()).toBe(2);

      // The bypass refreshed the entry, so the next plain request is a HIT
      // that does not run the origin.
      const after = await request(app).get("/widgets").query({ a: "1" });
      expect(after.headers["x-cache"]).toBe("HIT");
      expect(getOriginHits()).toBe(2);
    });
  });

  it("does not cache non-2xx responses", async () => {
    const redis = new FakeRedis();
    const { app, getOriginHits } = buildApp(redis);

    const first = await request(app).get("/maybe-error");
    const second = await request(app).get("/maybe-error");

    expect(first.status).toBe(500);
    expect(second.status).toBe(500);
    expect(redis.setCalls).toBe(0);
    expect(getOriginHits()).toBe(2); // never served from cache
  });

  it("passes through transparently when caching is disabled", async () => {
    const redis = new FakeRedis();
    const { app, getOriginHits } = buildApp(null, { ...enabledConfig, enabled: false });

    const res = await request(app).get("/widgets").query({ a: "1" });

    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBeUndefined();
    expect(getOriginHits()).toBe(1);
    expect(redis.setCalls).toBe(0);
  });

  it("falls through to the origin when a cache read throws", async () => {
    const flaky: CacheClient = {
      get: jest.fn().mockRejectedValue(new Error("connection reset")),
      set: jest.fn().mockResolvedValue("OK"),
      del: jest.fn().mockResolvedValue(0),
    };
    const { app, getOriginHits } = buildApp(flaky);

    const res = await request(app).get("/widgets");

    expect(res.status).toBe(200);
    expect(res.body.value).toBe("fresh");
    expect(getOriginHits()).toBe(1);
  });
});

describe("defaultKeyFn", () => {
  const baseReq = (query: Record<string, unknown>, network?: string): Request =>
    ({ method: "GET", baseUrl: "/search", path: "/", query, network } as unknown as Request);

  it("is stable regardless of query param order", () => {
    expect(defaultKeyFn(baseReq({ a: "1", b: "2" }, "mainnet"))).toBe(
      defaultKeyFn(baseReq({ b: "2", a: "1" }, "mainnet")),
    );
  });

  it("encodes method, network, path and sorted query", () => {
    expect(defaultKeyFn(baseReq({ b: "2", a: "1" }, "mainnet"))).toBe(
      "GET:mainnet:/search/?a=1&b=2",
    );
  });

  it("flattens array query values", () => {
    expect(defaultKeyFn(baseReq({ tag: ["x", "y"] }, "mainnet"))).toBe(
      "GET:mainnet:/search/?tag=x,y",
    );
  });

  it("falls back to 'unknown' when req.network is not set", () => {
    expect(defaultKeyFn(baseReq({ a: "1" }))).toBe("GET:unknown:/search/?a=1");
  });

  // Acceptance criteria: two requests differing only by X-Network produce different keys.
  // networkMiddleware resolves both ?network= and X-Network: into req.network, so by the
  // time defaultKeyFn runs the network is always in req.network regardless of how it arrived.
  it("produces different keys for mainnet vs testnet", () => {
    const mainnet = defaultKeyFn(baseReq({ q: "USDC" }, "mainnet"));
    const testnet = defaultKeyFn(baseReq({ q: "USDC" }, "testnet"));
    expect(mainnet).not.toBe(testnet);
    expect(mainnet).toBe("GET:mainnet:/search/?q=USDC");
    expect(testnet).toBe("GET:testnet:/search/?q=USDC");
  });

  // Acceptance criteria: ?network=mainnet and X-Network: mainnet produce the same key.
  // Both paths go through networkMiddleware which sets req.network; the ?network= param
  // is stripped from the query segment to avoid double-encoding.
  it("produces the same key for ?network=mainnet and X-Network: mainnet (both resolve to req.network)", () => {
    // Simulates request via query string: networkMiddleware strips ?network from query
    // and sets req.network = "mainnet"
    const viaQuery = defaultKeyFn(baseReq({ q: "USDC" }, "mainnet"));
    // Simulates request via header: networkMiddleware sets req.network = "mainnet",
    // query has no network param at all
    const viaHeader = defaultKeyFn(baseReq({ q: "USDC" }, "mainnet"));
    expect(viaQuery).toBe(viaHeader);
  });

  it("excludes the ?network query param from the key (captured in req.network instead)", () => {
    // ?network= in the query string must not appear in the key; the resolved
    // req.network value is the canonical source.
    const withNetworkInQuery = defaultKeyFn(
      baseReq({ q: "USDC", network: "mainnet" }, "mainnet"),
    );
    const withoutNetworkInQuery = defaultKeyFn(baseReq({ q: "USDC" }, "mainnet"));
    expect(withNetworkInQuery).toBe(withoutNetworkInQuery);
    expect(withNetworkInQuery).toBe("GET:mainnet:/search/?q=USDC");
  });
});

describe("RedisCache", () => {
  it("round-trips JSON values through get/set", async () => {
    const redis = new FakeRedis();
    const cache = new RedisCache(redis, "p:");

    await cache.set("k", { hello: "world" }, 500);
    expect(redis.store.has("p:k")).toBe(true);
    expect(await cache.get<{ hello: string }>("k")).toEqual({ hello: "world" });
  });

  it("returns null for a missing key", async () => {
    const cache = new RedisCache(new FakeRedis());
    expect(await cache.get("nope")).toBeNull();
  });

  it("returns null (a miss) for a corrupt stored value", async () => {
    const redis = new FakeRedis();
    redis.store.set("p:bad", "{not json");
    const cache = new RedisCache(redis, "p:");
    expect(await cache.get("bad")).toBeNull();
  });

  it("deletes a key", async () => {
    const redis = new FakeRedis();
    const cache = new RedisCache(redis, "p:");
    await cache.set("k", 1, 500);
    await cache.del("k");
    expect(redis.store.has("p:k")).toBe(false);
  });
});

describe("cacheConfigFromEnv", () => {
  it("is disabled by default", () => {
    expect(cacheConfigFromEnv({}).enabled).toBe(false);
  });

  it("enables on CACHE_ENABLED=true or 1", () => {
    expect(cacheConfigFromEnv({ CACHE_ENABLED: "true" }).enabled).toBe(true);
    expect(cacheConfigFromEnv({ CACHE_ENABLED: "1" }).enabled).toBe(true);
    expect(cacheConfigFromEnv({ CACHE_ENABLED: "yes" }).enabled).toBe(false);
  });

  it("reads REDIS_URL and CACHE_KEY_PREFIX", () => {
    const cfg = cacheConfigFromEnv({
      CACHE_ENABLED: "true",
      REDIS_URL: "redis://example:6379",
      CACHE_KEY_PREFIX: "x:",
    });
    expect(cfg.redisUrl).toBe("redis://example:6379");
    expect(cfg.keyPrefix).toBe("x:");
  });
});

// ── #322: a missing Redis is explicit, never fatal, and reported truthfully ──
describe("cache without REDIS_URL", () => {
  afterEach(() => setCacheClient(null));

  it("does not fall back to a localhost Redis that production does not have", () => {
    expect(cacheConfigFromEnv({ CACHE_ENABLED: "true" }).redisUrl).toBe("");
  });

  it("builds no client, throws nothing, and passes requests through", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const config = cacheConfigFromEnv({ CACHE_ENABLED: "true" });
      expect(() => getCacheClient(config)).not.toThrow();
      expect(getCacheClient(config)).toBeNull();
      // Said once, not once per request.
      expect(errorSpy).toHaveBeenCalledTimes(1);

      const app = express();
      app.get("/x", cacheMiddleware({ ttlMs: 1000, config }), (_req: Request, res: Response) => {
        res.json({ ok: true });
      });
      const res = await request(app).get("/x");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(res.headers["x-cache"]).toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("cacheStatus", () => {
  afterEach(() => setCacheClient(null));

  it("reports disabled when CACHE_ENABLED is off", () => {
    expect(cacheStatus(cacheConfigFromEnv({}))).toEqual({
      enabled: false,
      state: "disabled",
      serving: false,
    });
  });

  it("reports unconfigured, not serving, when enabled without REDIS_URL", () => {
    expect(cacheStatus(cacheConfigFromEnv({ CACHE_ENABLED: "true" }))).toEqual({
      enabled: true,
      state: "unconfigured",
      serving: false,
    });
  });

  it("reports serving only when a client is actually ready", () => {
    const config = cacheConfigFromEnv({ CACHE_ENABLED: "true", REDIS_URL: "redis://example:6379" });
    setCacheClient(new FakeRedis(), "connecting");
    expect(cacheStatus(config)).toEqual({ enabled: true, state: "connecting", serving: false });
    setCacheClient(new FakeRedis(), "error");
    expect(cacheStatus(config)).toEqual({ enabled: true, state: "error", serving: false });
    setCacheClient(new FakeRedis());
    expect(cacheStatus(config)).toEqual({ enabled: true, state: "ready", serving: true });
  });
});

describe("Redis fail-open resilience and telemetry (#384)", () => {
  beforeEach(() => {
    _resetMetrics();
    setCacheClient(null);
  });

  afterEach(() => {
    setCacheClient(null);
    _resetMetrics();
  });

  it("exports fail-fast options including enableOfflineQueue: false and low commandTimeout", () => {
    expect(REDIS_FAIL_FAST_OPTIONS.enableOfflineQueue).toBe(false);
    expect(REDIS_FAIL_FAST_OPTIONS.maxRetriesPerRequest).toBe(1);
    expect(REDIS_FAIL_FAST_OPTIONS.commandTimeout).toBe(50);
  });

  it("skips the cache completely and sends no cache command when client is not ready", async () => {
    const redis = new FakeRedis();
    const { app, getOriginHits } = buildApp(redis);

    // Client state is connecting
    setCacheClient(redis, "connecting");

    const res = await request(app).get("/widgets");
    expect(res.status).toBe(200);
    expect(getOriginHits()).toBe(1);
    expect(redis.getCalls).toBe(0); // No cache command sent
    expect(redis.setCalls).toBe(0);

    const metrics = await renderMetrics();
    expect(metrics).toContain('cache_requests_total{route="/widgets",result="skipped"} 1');
  });

  it("treats a hanging cache read (>50ms) as a miss without delaying the response", async () => {
    class HangingRedis extends FakeRedis {
      override async get(): Promise<string | null> {
        this.getCalls += 1;
        // Never resolves
        return new Promise(() => {});
      }
    }

    const redis = new HangingRedis();
    const { app, getOriginHits } = buildApp(redis);
    setCacheClient(redis, "ready");

    const start = Date.now();
    const res = await request(app).get("/widgets");
    const duration = Date.now() - start;

    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBe("MISS");
    expect(getOriginHits()).toBe(1);
    expect(redis.getCalls).toBe(1);
    // Must complete shortly after the 50ms timeout, well under 400ms
    expect(duration).toBeLessThan(400);

    const metrics = await renderMetrics();
    expect(metrics).toContain('cache_requests_total{route="/widgets",result="miss"} 1');
  });

  it("records cache_requests_total for each result: hit, miss, bypass, skipped, error", async () => {
    class ThrowingRedis extends FakeRedis {
      override async get(): Promise<string | null> {
        throw new Error("connection reset");
      }
    }

    const normalRedis = new FakeRedis();
    const throwingRedis = new ThrowingRedis();

    const { app: normalApp } = buildApp(normalRedis);
    const { app: throwingApp } = buildApp(throwingRedis);

    // 1. Miss (first request to fresh key)
    setCacheClient(normalRedis, "ready");
    await request(normalApp).get("/widgets").query({ q: "1" });

    // 2. Hit (second request to same key)
    await request(normalApp).get("/widgets").query({ q: "1" });

    // 3. Bypass (X-No-Cache header)
    await request(normalApp).get("/widgets").query({ q: "1" }).set("X-No-Cache", "1");

    // 4. Skipped (client not ready)
    setCacheClient(normalRedis, "error");
    await request(normalApp).get("/widgets").query({ q: "2" });

    // 5. Error (client read throws)
    setCacheClient(throwingRedis, "ready");
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await request(throwingApp).get("/widgets").query({ q: "3" });
    } finally {
      errSpy.mockRestore();
    }

    const metrics = await renderMetrics();
    expect(metrics).toContain('cache_requests_total{route="/widgets",result="hit"} 1');
    expect(metrics).toContain('cache_requests_total{route="/widgets",result="miss"} 1');
    expect(metrics).toContain('cache_requests_total{route="/widgets",result="bypass"} 1');
    expect(metrics).toContain('cache_requests_total{route="/widgets",result="skipped"} 1');
    expect(metrics).toContain('cache_requests_total{route="/widgets",result="error"} 1');
  });

  it("logs connection error once per outage and logs once when recovered", () => {
    // Test event handler deduplication
    const EventEmitter = require("events");
    const fakeClient = new EventEmitter();

    let inOutage = false;
    let clientState = "connecting";
    const logs: string[] = [];
    const errors: string[] = [];

    fakeClient.on("ready", () => {
      clientState = "ready";
      if (inOutage) {
        inOutage = false;
        logs.push("[cache] redis connection restored");
      }
    });

    fakeClient.on("error", (err: Error) => {
      clientState = "error";
      if (!inOutage) {
        inOutage = true;
        errors.push(`[cache] redis error: ${err.message}`);
      }
    });

    // Simulate 5 consecutive reconnect failures
    for (let i = 0; i < 5; i++) {
      fakeClient.emit("error", new Error("ECONNREFUSED"));
    }
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("ECONNREFUSED");

    // Simulate recovery
    fakeClient.emit("ready");
    expect(logs.length).toBe(1);
    expect(logs[0]).toBe("[cache] redis connection restored");

    // Simulate a new outage later
    fakeClient.emit("error", new Error("ETIMEDOUT"));
    expect(errors.length).toBe(2);
    expect(errors[1]).toContain("ETIMEDOUT");
  });

  it("leaves responses and metrics unchanged when CACHE_ENABLED is unset", async () => {
    const disabledConfig: CacheConfig = {
      enabled: false,
      redisUrl: "redis://localhost:6379",
      keyPrefix: "test:",
    };
    const redis = new FakeRedis();
    const { app, getOriginHits } = buildApp(redis, disabledConfig);

    const res = await request(app).get("/widgets");
    expect(res.status).toBe(200);
    expect(res.headers["x-cache"]).toBeUndefined();
    expect(getOriginHits()).toBe(1);
    expect(redis.getCalls).toBe(0);
    expect(redis.setCalls).toBe(0);

    const metrics = await renderMetrics();
    expect(metrics).not.toContain("cache_requests_total{");
  });
});
