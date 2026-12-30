import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { BazarApi } from "@/lib/api/bazar-api";
import type { ApiClient } from "@/lib/api/client";
import { queryKeys } from "@/lib/queries/keys";
import {
  CACHE_BUSTER,
  CACHE_DB_NAME,
  CACHE_DB_VERSION,
  CACHE_RECORD_KEY,
  CACHE_STORE_NAME,
  buildPersistableState,
  clearPersistedPublicCache,
  isPublicCacheKey,
  maxAgeForQueryKey,
  restorePublicCache,
  startPublicCachePersistence,
} from "@/lib/queries/persistence";
import { MINUTE } from "@/lib/queries/policies";

const openDb = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) db.createObjectStore(CACHE_STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const writeRawRecord = async (record: unknown) => {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
    tx.objectStore(CACHE_STORE_NAME).put(record, CACHE_RECORD_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
};

const readRawRecord = async () => {
  const db = await openDb();
  const record = await new Promise<unknown>((resolve, reject) => {
    const tx = db.transaction(CACHE_STORE_NAME, "readonly");
    const request = tx.objectStore(CACHE_STORE_NAME).get(CACHE_RECORD_KEY);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return record as { state?: { queries?: { queryKey: unknown[] }[] }; buster?: string } | null;
};

afterEach(async () => {
  await clearPersistedPublicCache();
});

describe("public persistence allowlist", () => {
  it("allows only public catalogue/meta prefixes and rejects every private key", () => {
    expect(isPublicCacheKey(queryKeys.catalog.products({ area: "dhanmondi", page: 1 }))).toBe(true);
    expect(isPublicCacheKey(queryKeys.catalog.product("p1"))).toBe(true);
    expect(isPublicCacheKey(queryKeys.catalog.categories())).toBe(true);
    expect(isPublicCacheKey(queryKeys.catalog.areas())).toBe(true);
    expect(isPublicCacheKey(queryKeys.meta.paymentMethods())).toBe(true);
    expect(isPublicCacheKey(queryKeys.catalog.store("s1"))).toBe(true);

    expect(isPublicCacheKey(queryKeys.user("u1").cart())).toBe(false);
    expect(isPublicCacheKey(queryKeys.user("u1").wishlist())).toBe(false);
    expect(isPublicCacheKey(queryKeys.user("u1").orders())).toBe(false);
    expect(isPublicCacheKey(queryKeys.user("u1").order("o1"))).toBe(false);
    expect(isPublicCacheKey(queryKeys.user("u1").addresses())).toBe(false);
    expect(isPublicCacheKey(queryKeys.user("u1").notifications())).toBe(false);
    expect(isPublicCacheKey(queryKeys.user("u1").unreadCount())).toBe(false);
    expect(isPublicCacheKey(queryKeys.user("u1").checkoutPreview({ cartStamp: "x" }))).toBe(false);
    expect(isPublicCacheKey(["user", "u1", "anything"])).toBe(false);
    expect(isPublicCacheKey(["admin", "stats"])).toBe(false);
    expect(isPublicCacheKey([])).toBe(false);
    expect(maxAgeForQueryKey(queryKeys.user("u1").wishlist())).toBe(0);
  });

  it("dehydrates only fresh successful public queries", () => {
    const now = 1_000_000_000_000;
    const client = new QueryClient();
    client.setQueryData(queryKeys.catalog.product("fresh"), { product: { id: "fresh" } }, { updatedAt: now - 5 * MINUTE });
    client.setQueryData(queryKeys.catalog.product("stale"), { product: { id: "stale" } }, { updatedAt: now - 31 * MINUTE });
    client.setQueryData(queryKeys.catalog.categories(), { categories: [] }, { updatedAt: now - 60 * MINUTE });
    client.setQueryData(queryKeys.user("u1").wishlist(), { items: [] }, { updatedAt: now });
    client.setQueryData(queryKeys.user("u1").cart(), { items: [] }, { updatedAt: now });

    const record = buildPersistableState(client, now);
    const keys = record.state.queries.map((query) => query.queryKey);
    expect(keys).toContainEqual(queryKeys.catalog.product("fresh"));
    expect(keys).toContainEqual(queryKeys.catalog.categories());
    expect(keys).not.toContainEqual(queryKeys.catalog.product("stale"));
    expect(keys.some((key) => key[0] === "user")).toBe(false);
    expect(record.buster).toBe(CACHE_BUSTER);
  });

  it("restores fresh public entries and marks them stale for background revalidation", async () => {
    const now = Date.now();
    await writeRawRecord({
      buster: CACHE_BUSTER,
      savedAt: now,
      state: {
        queries: [
          {
            queryKey: queryKeys.catalog.product("p1"),
            queryHash: JSON.stringify(queryKeys.catalog.product("p1")),
            state: { data: { product: { id: "p1", name: "Cached" } }, dataUpdatedAt: now - MINUTE, status: "success" },
          },
          {
            queryKey: queryKeys.catalog.product("expired"),
            queryHash: JSON.stringify(queryKeys.catalog.product("expired")),
            state: { data: { product: { id: "expired" } }, dataUpdatedAt: now - 60 * MINUTE, status: "success" },
          },
          {
            // A forged/legacy private entry must never be restored.
            queryKey: queryKeys.user("victim").wishlist(),
            queryHash: JSON.stringify(queryKeys.user("victim").wishlist()),
            state: { data: { items: [{ productId: "secret" }] }, dataUpdatedAt: now, status: "success" },
          },
        ],
        mutations: [],
      },
    });

    const client = new QueryClient();
    const restored = await restorePublicCache(client, now);
    expect(restored).toBe(1);
    expect(client.getQueryData(queryKeys.catalog.product("p1"))).toEqual({ product: { id: "p1", name: "Cached" } });
    expect(client.getQueryState(queryKeys.catalog.product("p1"))?.isInvalidated).toBe(true);
    expect(client.getQueryData(queryKeys.catalog.product("expired"))).toBeUndefined();
    expect(client.getQueryData(queryKeys.user("victim").wishlist())).toBeUndefined();
  });

  it("ignores records written with a different cache buster", async () => {
    const now = Date.now();
    await writeRawRecord({
      buster: "older-schema",
      savedAt: now,
      state: {
        queries: [
          {
            queryKey: queryKeys.catalog.product("p1"),
            queryHash: JSON.stringify(queryKeys.catalog.product("p1")),
            state: { data: { product: { id: "p1" } }, dataUpdatedAt: now, status: "success" },
          },
        ],
        mutations: [],
      },
    });
    const client = new QueryClient();
    expect(await restorePublicCache(client, now)).toBe(0);
    expect(client.getQueryData(queryKeys.catalog.product("p1"))).toBeUndefined();
  });

  it("persists public successes to IndexedDB and never writes private queries", async () => {
    const client = new QueryClient();
    const stop = startPublicCachePersistence(client, 10);
    client.setQueryData(queryKeys.catalog.areas(), { areas: [{ slug: "dhanmondi", name: "Dhanmondi" }] });
    client.setQueryData(queryKeys.user("u1").addresses(), { addresses: [{ id: "a1", phone: "017" }] });
    await new Promise((resolve) => setTimeout(resolve, 60));
    stop();

    const record = await readRawRecord();
    expect(record).not.toBeNull();
    const keys = record?.state?.queries?.map((query) => query.queryKey) ?? [];
    expect(keys).toContainEqual(queryKeys.catalog.areas());
    expect(keys.some((key) => key[0] === "user")).toBe(false);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("017");
    expect(serialized).not.toContain("bazar.auth.token");
  });
});

describe("API cache-mode boundaries", () => {
  const makeClient = () => {
    const fake = {
      get: vi.fn().mockResolvedValue({}),
      post: vi.fn().mockResolvedValue({}),
      patch: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    };
    return { fake, api: new BazarApi(fake as unknown as ApiClient) };
  };

  it("marks public catalogue/meta reads as server-cacheable with cache tags and forwards AbortSignal", async () => {
    const { fake, api } = makeClient();
    const controller = new AbortController();

    await api.categories({ signal: controller.signal });
    expect(fake.get).toHaveBeenCalledWith(
      "/api/v1/catalog/categories",
      expect.objectContaining({ cache: "force-cache", signal: controller.signal }),
    );
    const categoriesCall = fake.get.mock.calls[0][1];
    expect(categoriesCall.tags).toEqual(expect.arrayContaining(["catalog"]));

    await api.products({ area: "dhanmondi", page: 2 }, { signal: controller.signal });
    expect(fake.get).toHaveBeenCalledWith(
      "/api/v1/catalog/products",
      expect.objectContaining({
        cache: "force-cache",
        query: expect.objectContaining({ area: "dhanmondi", page: 2 }),
        signal: controller.signal,
      }),
    );

    await api.store("s1", { includeProducts: false });
    expect(fake.get).toHaveBeenCalledWith(
      "/api/v1/catalog/stores/s1",
      expect.objectContaining({ query: expect.objectContaining({ includeProducts: "false" }) }),
    );
  });

  it("marks every private read no-store", async () => {
    const { fake, api } = makeClient();
    const privateCalls: Array<[string, () => Promise<unknown>]> = [
      ["/api/v1/auth/me", () => api.me()],
      ["/api/v1/cart", () => api.cart()],
      ["/api/v1/wishlist", () => api.wishlist()],
      ["/api/v1/notifications", () => api.notifications()],
      ["/api/v1/orders", () => api.orders()],
      ["/api/v1/orders/o1", () => api.order("o1")],
      ["/api/v1/addresses", () => api.addresses()],
      ["/api/v1/me/follows", () => api.followedStores()],
      ["/api/v1/reviews/mine", () => api.myReviews()],
      ["/api/v1/recently-viewed", () => api.recentlyViewed()],
    ];
    for (const [path, call] of privateCalls) {
      fake.get.mockClear();
      await call();
      const entry = fake.get.mock.calls.find(([calledPath]) => calledPath === path);
      expect(entry, `expected GET ${path}`).toBeDefined();
      expect(entry?.[1]).toEqual(expect.objectContaining({ cache: "no-store" }));
    }
  });
});
