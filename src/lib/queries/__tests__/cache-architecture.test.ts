import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "@/lib/api/client";
import { createQueryClient, shouldRetryQuery, queryRetryDelay } from "@/lib/queries/query-client";
import {
  canonicalCartKey,
  isCanonicalCartKey,
  isUserQueryKey,
  productQueryArea,
  queryKeys,
} from "@/lib/queries/keys";
import { clearPrivateCache, applyCartSnapshot, applyOrderReceipt } from "@/lib/queries/mutations";
import { cachePolicy } from "@/lib/queries/policies";
import type { OrderReceiptDto, PricedCart, ProductPage } from "@/lib/types";

const emptyProductPage: ProductPage = { items: [], products: [], total: 0, page: 1, pageSize: 20, limit: 20, offset: 0 } as ProductPage;

const cart = (id: string, total = 100): PricedCart =>
  ({ items: [], groups: [], totals: { subtotal: total, shippingTotal: 0, voucherDiscount: 0, grandTotal: total }, total } as unknown as PricedCart);

describe("query keys", () => {
  it("separates catalogue keys by area, filters, search and pagination", () => {
    const a = queryKeys.catalog.products({ area: "dhanmondi", page: 1 });
    const b = queryKeys.catalog.products({ area: "uttara", page: 1 });
    const c = queryKeys.catalog.products({ area: "dhanmondi", page: 2 });
    const d = queryKeys.catalog.products({ area: "dhanmondi", page: 1, search: "lamp" });
    const e = queryKeys.catalog.products({ area: "dhanmondi", page: 1, categoryId: "cat-1" });
    expect(a).not.toEqual(b);
    expect(a).not.toEqual(c);
    expect(a).not.toEqual(d);
    expect(a).not.toEqual(e);
    // Equivalent filters normalise to the same key (dedupe).
    expect(queryKeys.catalog.products({ area: " dhanmondi ", page: 1, pageSize: 20 })).toEqual(a);
    expect(productQueryArea(a)).toBe("dhanmondi");
    expect(productQueryArea(b)).toBe("uttara");
    expect(productQueryArea(queryKeys.catalog.product("p1"))).toBeNull();
  });

  it("scopes every private key under the authenticated user", () => {
    const u1 = queryKeys.user("user-1");
    const u2 = queryKeys.user("user-2");
    expect(u1.cart()).not.toEqual(u2.cart());
    expect(u1.wishlist()).not.toEqual(u2.wishlist());
    expect(u1.orders()).not.toEqual(u2.orders());
    expect(isUserQueryKey(u1.cart())).toBe(true);
    expect(isUserQueryKey(queryKeys.catalog.products())).toBe(false);
    // Private keys never start with a public prefix.
    expect(u1.notificationsRoot()[0]).toBe("user");
  });

  it("normalises voucher codes and identifies the canonical cart key", () => {
    const key = queryKeys.user("u1").cart({ voucher: " save10 " });
    expect(key[3]).toEqual({ deliveryMethod: "standard", voucher: "SAVE10" });
    expect(isCanonicalCartKey(canonicalCartKey("u1"), "u1")).toBe(true);
    expect(isCanonicalCartKey(queryKeys.user("u1").cart({ voucher: "SAVE10" }), "u1")).toBe(false);
    expect(isCanonicalCartKey(queryKeys.user("u1").cart({ deliveryMethod: "express" }), "u1")).toBe(false);
    expect(isCanonicalCartKey(canonicalCartKey("u2"), "u1")).toBe(false);
  });
});

describe("query client behaviour", () => {
  it("deduplicates concurrent requests with the same query key", async () => {
    const client = new QueryClient();
    let calls = 0;
    const queryFn = vi.fn(async () => {
      calls += 1;
      return { value: 1 };
    });
    const key = queryKeys.catalog.product("p1");
    const [a, b] = await Promise.all([
      client.fetchQuery({ queryKey: key, queryFn, staleTime: 60_000 }),
      client.fetchQuery({ queryKey: key, queryFn, staleTime: 60_000 }),
    ]);
    expect(a).toEqual(b);
    expect(calls).toBe(1);
  });

  it("revalidates stale entries in the background and replaces data with fresh results", async () => {
    const client = new QueryClient();
    let version = 1;
    const queryFn = vi.fn(async () => ({ version: version }));
    const key = queryKeys.catalog.product("p1");
    const first = await client.fetchQuery({ queryKey: key, queryFn, staleTime: 0 });
    expect(first.version).toBe(1);
    version = 2;
    const second = await client.fetchQuery({ queryKey: key, queryFn, staleTime: 0 });
    expect(second.version).toBe(2);
    expect(client.getQueryData<{ version: number }>(key)?.version).toBe(2);
  });

  it("keeps valid cached data when a background refresh fails", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let shouldFail = false;
    const queryFn = vi.fn(async () => {
      if (shouldFail) throw new ApiError("boom", { status: 503, code: "internal_error" });
      return { version: 1 };
    });
    const key = queryKeys.catalog.product("p1");
    await client.fetchQuery({ queryKey: key, queryFn, staleTime: 0 });
    shouldFail = true;
    await expect(client.fetchQuery({ queryKey: key, queryFn, staleTime: 0 })).rejects.toBeInstanceOf(ApiError);
    expect(client.getQueryData(key)).toEqual({ version: 1 });
  });

  it("cancels obsolete area queries while leaving the new area untouched", async () => {
    const client = new QueryClient();
    let oldSignal: AbortSignal | undefined;
    let newSignal: AbortSignal | undefined;
    const oldKey = queryKeys.catalog.products({ area: "old-area", page: 1 });
    const newKey = queryKeys.catalog.products({ area: "new-area", page: 1 });

    const oldPromise = client
      .fetchQuery({
        queryKey: oldKey,
        queryFn: ({ signal }) =>
          new Promise((_resolve, reject) => {
            oldSignal = signal;
            signal?.addEventListener("abort", () => reject(new ApiError("cancelled", { code: "aborted" })));
          }),
      })
      .catch(() => undefined);
    const newPromise = client.fetchQuery({
      queryKey: newKey,
      queryFn: ({ signal }) => {
        newSignal = signal;
        return new Promise((resolve) => setTimeout(() => resolve(emptyProductPage), 5));
      },
    });

    await client.cancelQueries({
      predicate: (query) => {
        const area = productQueryArea(query.queryKey);
        return area !== null && area !== "new-area";
      },
    });
    await oldPromise;
    await newPromise;
    expect(oldSignal?.aborted).toBe(true);
    expect(newSignal?.aborted).toBe(false);
    expect(client.getQueryData(oldKey)).toBeUndefined();
    expect(client.getQueryData(newKey)).toBeDefined();
  });

  it("expires unused queries after gcTime", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: 25, staleTime: 0 } } });
    const key = queryKeys.catalog.categories();
    await client.fetchQuery({ queryKey: key, queryFn: async () => ({ categories: [] }) });
    expect(client.getQueryData(key)).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(client.getQueryData(key)).toBeUndefined();
  });

  it("retries only transient read failures, with bounded exponential backoff", () => {
    expect(shouldRetryQuery(0, new ApiError("net", { code: "network_error" }))).toBe(true);
    expect(shouldRetryQuery(0, new ApiError("slow", { code: "timeout" }))).toBe(true);
    expect(shouldRetryQuery(0, new ApiError("busy", { status: 503, code: "internal_error" }))).toBe(true);
    expect(shouldRetryQuery(0, new ApiError("limited", { status: 429, code: "rate_limited" }))).toBe(true);
    expect(shouldRetryQuery(2, new ApiError("net", { code: "network_error" }))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("auth", { status: 401, code: "unauthorized" }))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("forbidden", { status: 403, code: "forbidden" }))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("invalid", { status: 422, code: "validation_failed" }))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("conflict", { status: 409, code: "conflict" }))).toBe(false);
    expect(shouldRetryQuery(0, new ApiError("cancelled", { code: "aborted" }))).toBe(false);
    expect(shouldRetryQuery(0, new Error("plain"))).toBe(false);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const delay = queryRetryDelay(attempt);
      expect(delay).toBeGreaterThanOrEqual(Math.min(1000 * 2 ** attempt, 8000));
      expect(delay).toBeLessThan(Math.min(1000 * 2 ** attempt, 8000) + 250);
    }
  });

  it("never retries mutations automatically", () => {
    const client = createQueryClient();
    expect(client.getDefaultOptions().mutations?.retry).toBe(false);
    expect(client.getDefaultOptions().mutations?.networkMode).toBe("always");
    expect(client.getDefaultOptions().queries?.refetchOnWindowFocus).toBe(true);
    expect(client.getDefaultOptions().queries?.refetchOnReconnect).toBe(true);
  });
});

describe("private cache lifecycle", () => {
  it("clears all private entries on logout while keeping public catalogue data", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.catalog.product("p1"), { product: { id: "p1" } });
    client.setQueryData(queryKeys.user("u1").cart(), cart("u1"));
    client.setQueryData(queryKeys.user("u1").wishlist(), { items: [] });
    client.setQueryData(queryKeys.user("u2").orders(), { orders: [] });

    clearPrivateCache(client);
    expect(client.getQueryData(queryKeys.catalog.product("p1"))).toBeDefined();
    expect(client.getQueryData(queryKeys.user("u1").cart())).toBeUndefined();
    expect(client.getQueryData(queryKeys.user("u1").wishlist())).toBeUndefined();
    expect(client.getQueryData(queryKeys.user("u2").orders())).toBeUndefined();
  });

  it("keeps one customer's entries and drops another's when switching accounts", () => {
    const client = new QueryClient();
    client.setQueryData(queryKeys.user("u1").wishlist(), { items: [] });
    client.setQueryData(queryKeys.user("u2").wishlist(), { items: [] });
    clearPrivateCache(client, "u1");
    expect(client.getQueryData(queryKeys.user("u1").wishlist())).toBeDefined();
    expect(client.getQueryData(queryKeys.user("u2").wishlist())).toBeUndefined();
  });
});

describe("cart and order cache synchronisation", () => {
  it("updates the canonical cart and invalidates differently-priced variants and checkout previews", () => {
    const client = new QueryClient();
    const keys = queryKeys.user("u1");
    const canonical = canonicalCartKey("u1");
    const expressKey = keys.cart({ deliveryMethod: "express" });
    const voucherKey = keys.cart({ voucher: "SAVE10" });
    const previewKey = keys.checkoutPreview({ cartStamp: "1:a:1:true" });

    client.setQueryData(canonical, cart("old"));
    client.setQueryData(expressKey, cart("express-old"));
    client.setQueryData(voucherKey, cart("voucher-old"));
    client.setQueryData(previewKey, { totals: { grandTotal: 1 } });
    const invalidated: string[][] = [];
    const original = client.invalidateQueries.bind(client);
    vi.spyOn(client, "invalidateQueries").mockImplementation((filters, options) => {
      if (filters && "queryKey" in filters) invalidated.push(filters.queryKey as string[]);
      return original(filters, options);
    });

    applyCartSnapshot(client, "u1", cart("new", 250));
    expect(client.getQueryData(canonical)).toEqual(cart("new", 250));
    // Differently-priced variants are never overwritten with the default snapshot.
    expect(client.getQueryData(expressKey)).toEqual(cart("express-old"));
    expect(client.getQueryData(voucherKey)).toEqual(cart("voucher-old"));
    expect(client.getQueryState(expressKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(voucherKey)?.isInvalidated).toBe(true);
    expect(client.getQueryState(canonical)?.isInvalidated).toBe(false);
    expect(client.getQueryState(previewKey)?.isInvalidated).toBe(true);
    expect(invalidated).toContainEqual(keys.checkoutRoot());
    expect(invalidated).toContainEqual(keys.vouchers());
  });

  it("seeds the order detail from the receipt, syncs the cart and invalidates orders and notifications", () => {
    const client = new QueryClient();
    const keys = queryKeys.user("u1");
    client.setQueryData(keys.orders(), { orders: [] });
    client.setQueryData(keys.notifications({}), { notifications: [], unreadCount: 0 });
    const receipt = {
      order: { id: "order-1", status: "placed" },
      sellerOrders: [],
      payment: { id: "pay-1" },
      cart: cart("after", 0),
      created: true,
    } as unknown as OrderReceiptDto;
    applyOrderReceipt(client, "u1", receipt);

    expect(client.getQueryData(canonicalCartKey("u1"))).toEqual(cart("after", 0));
    expect(client.getQueryData(keys.order("order-1"))).toEqual({
      order: receipt.order,
      sellerOrders: [],
      payment: [receipt.payment],
    });
    expect(client.getQueryState(keys.orders())?.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.notifications({}))?.isInvalidated).toBe(true);
  });

  it("exposes strict policies for transactional data and generous ones for reference data", () => {
    expect(cachePolicy.cart.staleTime).toBe(0);
    expect(cachePolicy.checkoutPreview.staleTime).toBe(0);
    expect(cachePolicy.products.staleTime).toBeGreaterThanOrEqual(30_000);
    expect(cachePolicy.products.staleTime).toBeLessThanOrEqual(60_000);
    expect(cachePolicy.categories.staleTime).toBe(10 * 60_000);
    expect(cachePolicy.areas.staleTime).toBe(10 * 60_000);
    expect(cachePolicy.meta.staleTime).toBe(60 * 60_000);
    expect(cachePolicy.product.staleTime).toBe(60_000);
    expect(cachePolicy.orders.staleTime).toBeGreaterThanOrEqual(30_000);
    expect(cachePolicy.orders.staleTime).toBeLessThanOrEqual(60_000);
  });
});
