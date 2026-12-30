import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    products: vi.fn(),
    product: vi.fn(),
    categories: vi.fn(),
    areas: vi.fn(),
    paymentMethods: vi.fn(),
    deliveryMethods: vi.fn(),
    notifications: vi.fn(),
    unreadNotificationCount: vi.fn(),
    markNotificationRead: vi.fn(),
    markAllNotificationsRead: vi.fn(),
    deleteNotification: vi.fn(),
    wishlist: vi.fn(),
    removeWishlistItem: vi.fn(),
    addWishlistItem: vi.fn(),
    checkoutPreview: vi.fn(),
    eligibleVouchers: vi.fn(),
    cart: vi.fn(),
    patchCartItem: vi.fn(),
    orders: vi.fn(),
    order: vi.fn(),
  },
}));

vi.mock("@/lib/api/bazar-api", () => ({
  getBrowserApi: () => apiMock,
}));

import { useProductsQuery, useProductQuery, preloadPublicCatalogue } from "@/lib/queries/catalog";
import { useNotificationsQuery, useNotificationMutations } from "@/lib/queries/notifications";
import { useWishlistMutations, useWishlistQuery } from "@/lib/queries/account";
import { useCheckoutPreviewQuery } from "@/lib/queries/checkout";
import { useCartMutations, useCartQuery } from "@/lib/queries/cart";
import { canonicalCartKey, queryKeys } from "@/lib/queries/keys";
import { writeAreaCookie } from "@/lib/area-cookie";
import type { PricedCart, ProductDetail } from "@/lib/types";

const makeWrapper = (client: QueryClient) => {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
};

const page = (id: string, total = 1) => ({
  items: [{ id }],
  products: [{ id }],
  total,
  page: 1,
  pageSize: 20,
  limit: 20,
  offset: 0,
});

const cartWith = (quantity: number, stamp = "server"): PricedCart =>
  ({
    items: [{ id: "line-1", productId: "p1", quantity, selected: true }],
    groups: [],
    totals: { subtotal: quantity * 100, shippingTotal: 0, voucherDiscount: 0, grandTotal: quantity * 100 },
    stamp,
  }) as unknown as PricedCart;

beforeEach(() => {
  for (const fn of Object.values(apiMock)) fn.mockReset();
  document.cookie = "bazar.area=; path=/; max-age=0";
});

describe("catalogue hooks", () => {
  it("queries products per area/filter key and serves initial data immediately", async () => {
    apiMock.products.mockImplementation(async (query: { area?: string }) => page(query.area ?? "none"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = makeWrapper(client);

    const areaA = renderHook(() => useProductsQuery({ area: "dhanmondi", page: 1, pageSize: 20 }), { wrapper });
    const areaB = renderHook(() => useProductsQuery({ area: "uttara", page: 1, pageSize: 20 }), { wrapper });
    await waitFor(() => expect(areaA.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(areaB.result.current.isSuccess).toBe(true));
    expect(areaA.result.current.data?.items[0]).toEqual({ id: "dhanmondi" });
    expect(areaB.result.current.data?.items[0]).toEqual({ id: "uttara" });
    expect(apiMock.products).toHaveBeenCalledTimes(2);
    expect(apiMock.products).toHaveBeenCalledWith(
      expect.objectContaining({ area: "dhanmondi", page: 1 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("opens a cached product snapshot immediately, then revalidates it in the background", async () => {
    let resolveFresh: (value: ProductDetail) => void = () => undefined;
    apiMock.product.mockImplementation(
      () =>
        new Promise<ProductDetail>((resolve) => {
          resolveFresh = resolve;
        }),
    );
    const snapshot = { product: { id: "p1", name: "Snapshot price", regularPrice: 100 }, store: null } as unknown as ProductDetail;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result } = renderHook(
      () => useProductQuery("p1", { initialData: snapshot, initialDataUpdatedAt: 0 }),
      { wrapper: makeWrapper(client) },
    );

    // Snapshot is available on the very first render, while the request is still in flight.
    expect(result.current.data).toEqual(snapshot);
    expect(result.current.isFetching).toBe(true);
    expect(apiMock.product).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFresh({ product: { id: "p1", name: "Fresh price", regularPrice: 120 }, store: null } as unknown as ProductDetail);
    });
    await waitFor(() => expect(result.current.data?.product.name).toBe("Fresh price"));
    expect(result.current.isFetching).toBe(false);
  });

  it("preloads reference data first and then the first page for the saved area", async () => {
    const order: string[] = [];
    apiMock.areas.mockImplementation(async () => {
      order.push("areas");
      return { areas: [] };
    });
    apiMock.categories.mockImplementation(async () => {
      order.push("categories");
      return { categories: [] };
    });
    apiMock.paymentMethods.mockImplementation(async () => {
      order.push("paymentMethods");
      return { methods: [], note: "" };
    });
    apiMock.deliveryMethods.mockImplementation(async () => {
      order.push("deliveryMethods");
      return { methods: [] };
    });
    apiMock.products.mockImplementation(async () => {
      order.push("products");
      return page("p1", 24);
    });
    writeAreaCookie("dhanmondi");
    const client = new QueryClient();
    await preloadPublicCatalogue(client);

    expect(order.slice(0, 2).sort()).toEqual(["areas", "categories"]);
    expect(order.slice(2, 4).sort()).toEqual(["deliveryMethods", "paymentMethods"]);
    expect(order[4]).toBe("products");
    expect(apiMock.products).toHaveBeenCalledWith(
      expect.objectContaining({ area: "dhanmondi", page: 1, pageSize: 24 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(client.getQueryData(queryKeys.catalog.products({ area: "dhanmondi", page: 1, pageSize: 24 }))).toBeDefined();
  });
});

describe("notifications", () => {
  it("optimistically marks a notification read and keeps the unread count in sync", async () => {
    apiMock.notifications.mockResolvedValue({
      notifications: [
        { id: "n1", title: "Order update", body: "Shipped", read: false, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "n2", title: "Offer", body: "Sale", read: true, createdAt: "2026-01-01T00:00:00.000Z" },
      ],
      unreadCount: 1,
    });
    apiMock.unreadNotificationCount.mockResolvedValue({ unreadCount: 1 });
    apiMock.markNotificationRead.mockResolvedValue({ notification: { id: "n1", read: true } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = makeWrapper(client);

    const list = renderHook(() => useNotificationsQuery("u1"), { wrapper });
    const mutations = renderHook(() => useNotificationMutations("u1"), { wrapper });
    await waitFor(() => expect(list.result.current.isSuccess).toBe(true));
    client.setQueryData(queryKeys.user("u1").unreadCount(), { unreadCount: 1 });

    await act(async () => {
      await mutations.result.current.markRead.mutateAsync({ id: "n1", wasUnread: true });
    });

    expect(client.getQueryData<{ notifications: { id: string; read: boolean }[] }>(queryKeys.user("u1").notifications({}))?.notifications[0].read).toBe(true);
    expect(client.getQueryData<{ unreadCount: number }>(queryKeys.user("u1").unreadCount())?.unreadCount).toBe(0);
    expect(apiMock.unreadNotificationCount).not.toHaveBeenCalled();
  });

  it("rolls back the optimistic read when the server rejects it", async () => {
    apiMock.notifications.mockResolvedValue({
      notifications: [{ id: "n1", title: "Order update", body: "Shipped", read: false, createdAt: "2026-01-01T00:00:00.000Z" }],
      unreadCount: 1,
    });
    apiMock.markNotificationRead.mockRejectedValue(new Error("offline"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = makeWrapper(client);

    const list = renderHook(() => useNotificationsQuery("u1"), { wrapper });
    const mutations = renderHook(() => useNotificationMutations("u1"), { wrapper });
    await waitFor(() => expect(list.result.current.isSuccess).toBe(true));

    await act(async () => {
      await mutations.result.current.markRead.mutateAsync({ id: "n1", wasUnread: true }).catch(() => undefined);
    });

    const after = client.getQueryData<{ notifications: { id: string; read: boolean }[]; unreadCount: number }>(
      queryKeys.user("u1").notifications({}),
    );
    expect(after?.notifications[0].read).toBe(false);
    expect(after?.unreadCount).toBe(1);
  });
});

describe("wishlist sharing", () => {
  it("shares one wishlist entry between components and updates it from the mutation response", async () => {
    apiMock.wishlist.mockResolvedValue({ items: [{ productId: "p1", available: true }] });
    apiMock.removeWishlistItem.mockResolvedValue({ items: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Heart() {      const wishlist = useWishlistQuery("u1");
      return <span data-testid="heart">{wishlist.data ? wishlist.data.items.length : "loading"}</span>;
    }
    function WishlistPage() {
      const wishlist = useWishlistQuery("u1");
      const mutations = useWishlistMutations("u1");
      return (
        <div>
          <span data-testid="wishlist">{wishlist.data ? wishlist.data.items.length : "loading"}</span>
          <button type="button" onClick={() => void mutations.remove.mutateAsync("p1")}>
            remove
          </button>
        </div>
      );
    }
    render(
      <QueryClientProvider client={client}>
        <Heart />
        <WishlistPage />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("heart").textContent).toBe("1"));
    await waitFor(() => expect(screen.getByTestId("wishlist").textContent).toBe("1"));
    expect(apiMock.wishlist).toHaveBeenCalledTimes(1);

    await act(async () => {
      screen.getByText("remove").click();
    });

    await waitFor(() => expect(screen.getByTestId("heart").textContent).toBe("0"));
    expect(screen.getByTestId("wishlist").textContent).toBe("0");
    expect(apiMock.wishlist).toHaveBeenCalledTimes(1);
  });
});

describe("checkout preview and cart serialization", () => {
  it("keys previews by delivery, voucher and cart stamp and skips fetching without selected lines", async () => {
    apiMock.checkoutPreview.mockResolvedValue({ totals: { grandTotal: 100 } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = makeWrapper(client);

    const disabled = renderHook(
      () => useCheckoutPreviewQuery("u1", { deliveryMethod: "standard", voucherCode: "", cartStamp: "none" }),
      { wrapper },
    );
    expect(apiMock.checkoutPreview).not.toHaveBeenCalled();
    expect(disabled.result.current.fetchStatus).toBe("idle");

    const standard = renderHook(
      () => useCheckoutPreviewQuery("u1", { deliveryMethod: "standard", voucherCode: "save10", cartStamp: "stamp-1" }),
      { wrapper },
    );
    await waitFor(() => expect(standard.result.current.isSuccess).toBe(true));
    expect(apiMock.checkoutPreview).toHaveBeenCalledWith(
      { deliveryMethod: "standard", voucherCode: "save10" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const express = renderHook(
      () => useCheckoutPreviewQuery("u1", { deliveryMethod: "express", voucherCode: "save10", cartStamp: "stamp-1" }),
      { wrapper },
    );
    await waitFor(() => expect(express.result.current.isSuccess).toBe(true));
    expect(apiMock.checkoutPreview).toHaveBeenCalledTimes(2);

    const newerCart = renderHook(
      () => useCheckoutPreviewQuery("u1", { deliveryMethod: "standard", voucherCode: "save10", cartStamp: "stamp-2" }),
      { wrapper },
    );
    await waitFor(() => expect(newerCart.result.current.isSuccess).toBe(true));
    expect(apiMock.checkoutPreview).toHaveBeenCalledTimes(3);
  });

  it("serializes cart mutations so a slower earlier response cannot overwrite a newer one", async () => {
    const resolvers: Array<(cart: PricedCart) => void> = [];
    apiMock.patchCartItem.mockImplementation(
      () => new Promise<PricedCart>((resolve) => resolvers.push(resolve)),
    );
    apiMock.cart.mockResolvedValue(cartWith(1));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = makeWrapper(client);

    const cart = renderHook(() => useCartQuery("u1"), { wrapper });
    const mutations = renderHook(() => useCartMutations("u1"), { wrapper });
    await waitFor(() => expect(cart.result.current.isSuccess).toBe(true));

    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      first = mutations.result.current.updateItem.mutateAsync({ itemId: "line-1", quantity: 2 });
      second = mutations.result.current.updateItem.mutateAsync({ itemId: "line-1", quantity: 3 });
    });

    // Only the first mutation is in flight; the second waits for the same scope.
    await waitFor(() => expect(apiMock.patchCartItem).toHaveBeenCalledTimes(1));
    expect(apiMock.patchCartItem).toHaveBeenNthCalledWith(1, "line-1", { quantity: 2, selected: undefined });

    await act(async () => {
      resolvers[0](cartWith(2));
      await first;
    });
    await waitFor(() => expect(apiMock.patchCartItem).toHaveBeenCalledTimes(2));
    expect(apiMock.patchCartItem).toHaveBeenNthCalledWith(2, "line-1", { quantity: 3, selected: undefined });

    await act(async () => {
      resolvers[1](cartWith(3));
      await second;
    });

    const finalCart = client.getQueryData<PricedCart>(canonicalCartKey("u1"));
    expect(finalCart?.items[0].quantity).toBe(3);
  });
});
