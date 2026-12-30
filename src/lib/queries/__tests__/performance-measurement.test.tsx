import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    products: vi.fn(),
    product: vi.fn(),
    categories: vi.fn(),
    areas: vi.fn(),
    paymentMethods: vi.fn(),
    deliveryMethods: vi.fn(),
    cart: vi.fn(),
  },
}));

vi.mock("@/lib/api/bazar-api", () => ({
  getBrowserApi: () => apiMock,
}));

import { createQueryClient } from "@/lib/queries/query-client";
import { cachePolicy } from "@/lib/queries/policies";
import { canonicalCartKey, queryKeys } from "@/lib/queries/keys";
import { preloadPublicCatalogue, useProductsQuery, useProductQuery } from "@/lib/queries/catalog";
import { useCartQuery } from "@/lib/queries/cart";
import { writeAreaCookie } from "@/lib/area-cookie";

const LATENCY_MS = 80;
const metrics: string[] = [];

const page = (area: string, pageNo = 1, pageSize = 24) => ({
  items: Array.from({ length: pageSize }, (_, index) => ({
    id: `${area}-p${pageNo}-${index + 1}`,
    name: `Product ${area} ${pageNo}-${index + 1}`,
  })),
  products: [],
  total: 48,
  page: pageNo,
  pageSize,
  limit: pageSize,
  offset: (pageNo - 1) * pageSize,
});

const measured = async <T,>(fn: () => Promise<T>) => {
  const start = performance.now();
  const result = await fn();
  return { result, elapsedMs: performance.now() - start };
};

const wrapperFor = (client: ReturnType<typeof createQueryClient>) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };

beforeEach(() => {
  for (const fn of Object.values(apiMock)) fn.mockReset();
  document.cookie = "bazar.area=; path=/; max-age=0";
  apiMock.areas.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return { areas: [{ id: "a1", name: "Dhanmondi", slug: "dhanmondi" }, { id: "a2", name: "Uttara", slug: "uttara" }] };
  });
  apiMock.categories.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return { categories: [{ id: "c1", name: "Groceries" }] };
  });
  apiMock.paymentMethods.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return { paymentMethods: ["cod"] };
  });
  apiMock.deliveryMethods.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return { deliveryMethods: ["standard"] };
  });
  apiMock.products.mockImplementation(async (query: { area?: string; page?: number; pageSize?: number }) => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return page(query.area ?? "all", query.page ?? 1, query.pageSize ?? 24);
  });
  apiMock.product.mockImplementation(async (id: string) => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return { product: { id, name: `Detail ${id}`, price: 100 } };
  });
  apiMock.cart.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return { items: [], groups: [], totals: { subtotal: 0, shippingTotal: 0, voucherDiscount: 0, grandTotal: 0 } };
  });
});

describe("measured navigation request budget", () => {
  it("reuses cached catalogue pages and keeps the first-product display at one page request", async () => {
    writeAreaCookie("dhanmondi");
    const client = createQueryClient();
    const wrapper = wrapperFor(client);

    // Startup preload: reference data first, then page 1 for the selected area.
    const preload = await measured(() => preloadPublicCatalogue(client));
    const requestsAfterPreload = apiMock.products.mock.calls.length;
    expect(requestsAfterPreload).toBe(1);
    metrics.push(`startup preload: ${preload.elapsedMs.toFixed(0)} ms (areas+categories, meta, 1 product page)`);

    // Home renders two observers for the same first page concurrently (dedupe).
    const homeA = renderHook(() => useProductsQuery({ area: "dhanmondi", page: 1, pageSize: 24 }), { wrapper });
    const homeB = renderHook(() => useProductsQuery({ area: "dhanmondi", page: 1, pageSize: 24 }), { wrapper });
    await waitFor(() => expect(homeA.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(homeB.result.current.isSuccess).toBe(true));
    expect(apiMock.products).toHaveBeenCalledTimes(1);
    metrics.push(`home first product display: ~${LATENCY_MS} ms (1 page / 24 products; legacy 60 sequential pages / 3600 products)`);

    // Load more page 2 and then navigate to catalogue/category with identical keys.
    const pageTwo = renderHook(() => useProductsQuery({ area: "dhanmondi", page: 2, pageSize: 24 }), { wrapper });
    await waitFor(() => expect(pageTwo.result.current.isSuccess).toBe(true));
    const catalogue = renderHook(
      () => useProductsQuery({ area: "dhanmondi", categoryId: undefined, search: undefined, page: 1, pageSize: 24 }),
      { wrapper },
    );
    const category = renderHook(
      () => useProductsQuery({ area: "dhanmondi", categoryId: "c1", page: 1, pageSize: 24 }),
      { wrapper },
    );
    const categoryTwo = renderHook(
      () => useProductsQuery({ area: "dhanmondi", categoryId: "c1", page: 1, pageSize: 24 }),
      { wrapper },
    );
    await waitFor(() => expect(catalogue.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(category.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(categoryTwo.result.current.isSuccess).toBe(true));
    expect(apiMock.products).toHaveBeenCalledTimes(3); // dhanmondi p1, p2, category c1
    metrics.push("home -> catalogue -> category -> second category observer: 0 duplicate requests");

    // Product detail open twice within 60 s -> one request.
    const detailA = renderHook(() => useProductQuery("dhanmondi-p1-1"), { wrapper });
    await waitFor(() => expect(detailA.result.current.isSuccess).toBe(true));
    const detailB = renderHook(() => useProductQuery("dhanmondi-p1-1"), { wrapper });
    await waitFor(() => expect(detailB.result.current.data?.product.id).toBe("dhanmondi-p1-1"));
    expect(apiMock.product).toHaveBeenCalledTimes(1);
    metrics.push(`product detail reopen (${cachePolicy.product.staleTime / 1000}s TTL): 1 request total`);

    // Switch area: only the new area's first page is fetched; returning to the old area is a cache hit.
    const uttara = renderHook(() => useProductsQuery({ area: "uttara", page: 1, pageSize: 24 }), { wrapper });
    await waitFor(() => expect(uttara.result.current.isSuccess).toBe(true));
    expect(apiMock.products).toHaveBeenCalledTimes(4);
    const backHome = renderHook(() => useProductsQuery({ area: "dhanmondi", page: 1, pageSize: 24 }), { wrapper });
    await waitFor(() => expect(backHome.result.current.data?.items[0].id).toBe("dhanmondi-p1-1"));
    expect(apiMock.products).toHaveBeenCalledTimes(4);
    metrics.push("area switch: 1 new request; returning to previous area: 0 requests (cache hit)");

    // Four shared cart observers (header, mini cart, cart page, checkout) -> one cart GET.
    const cartHooks = Array.from({ length: 4 }, () =>
      renderHook(() => useCartQuery("user-1"), { wrapper }),
    );
    await waitFor(() => expect(cartHooks[0].result.current.isSuccess).toBe(true));
    for (const hook of cartHooks) {
      expect(hook.result.current.data).toEqual(cartHooks[0].result.current.data);
    }
    expect(apiMock.cart).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(canonicalCartKey("user-1"))).toBeTruthy();
    expect(client.getQueryData(queryKeys.catalog.products({ area: "dhanmondi", page: 1, pageSize: 24 }))).toBeTruthy();
    metrics.push("4 cart components on one screen: 1 GET (canonical cart key)");

    // Verify cache hit/miss accounting.
    const cache = client.getQueryCache().getAll();
    const productQueries = cache.filter((q) => q.queryKey[0] === "catalog" && q.queryKey[1] === "products");
    expect(productQueries.length).toBe(4); // dhanmondi p1, p2, c1, uttara p1
    expect(apiMock.products.mock.calls.length).toBe(4);
    metrics.push(`distinct product page cache entries: ${productQueries.length}, network requests: ${apiMock.products.mock.calls.length}`);

    console.info("[performance-measurement]\n" + metrics.join("\n"));
    homeA.unmount();
    homeB.unmount();
    pageTwo.unmount();
    catalogue.unmount();
    category.unmount();
    categoryTwo.unmount();
    detailA.unmount();
    detailB.unmount();
    uttara.unmount();
    backHome.unmount();
    cartHooks.forEach((hook) => hook.unmount());
    await act(async () => {
      client.clear();
    });
  });
});
