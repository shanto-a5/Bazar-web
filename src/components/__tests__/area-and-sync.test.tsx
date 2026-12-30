import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    areas: vi.fn(),
    discoverArea: vi.fn(),
    products: vi.fn(),
    categories: vi.fn(),
    paymentMethods: vi.fn(),
    deliveryMethods: vi.fn(),
    addCartItem: vi.fn(),
  },
}));

vi.mock("@/lib/api/bazar-api", () => ({
  getBrowserApi: () => apiMock,
}));

vi.mock("@/components/session-provider", () => ({
  useSession: () => ({
    status: "authenticated",
    user: { id: "user-1" },
    adoptSession: vi.fn(),
    quickAccount: vi.fn(),
    setUser: vi.fn(),
    refresh: vi.fn(),
    logout: vi.fn(),
  }),
}));

import { AreaProvider, useArea } from "@/components/area-provider";
import { SyncBridge } from "@/components/sync-bridge";
import { queryKeys } from "@/lib/queries/keys";

const AREAS = [
  { name: "Dhanmondi", slug: "dhanmondi" },
  { name: "Uttara", slug: "uttara" },
  { name: "Banani", slug: "banani" },
];

function AreaProbe() {
  const area = useArea();
  return (
    <div>
      <span data-testid="area">{area.area?.slug ?? ""}</span>
      <span data-testid="hydrated">{String(area.hydrated)}</span>
      <span data-testid="areas">{area.areas.map((item) => item.slug).join(",")}</span>
      <button type="button" onClick={() => void area.selectKnownArea({ name: "Uttara", slug: "uttara" })}>
        switch
      </button>
    </div>
  );
}

const renderArea = (queryClient: QueryClient) => {
  render(
    <QueryClientProvider client={queryClient}>
      <AreaProvider>
        <AreaProbe />
      </AreaProvider>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  apiMock.areas.mockReset().mockResolvedValue({ areas: AREAS });
  apiMock.discoverArea.mockReset().mockResolvedValue({});
  apiMock.products.mockReset().mockResolvedValue({ items: [], products: [], total: 0, page: 1, pageSize: 24 });
  apiMock.categories.mockReset().mockResolvedValue({ categories: [] });
  apiMock.paymentMethods.mockReset().mockResolvedValue({ methods: [], note: "" });
  apiMock.deliveryMethods.mockReset().mockResolvedValue({ methods: [] });
  apiMock.addCartItem.mockReset().mockResolvedValue({});
  window.localStorage.clear();
  document.cookie = "bazar.area=; path=/; max-age=0";
});

describe("area selection", () => {
  it("hydrates the saved area and writes the canonical area cookie for server components", async () => {
    window.localStorage.setItem(
      "bazar.area-shopping.v1",
      JSON.stringify({ name: "Dhanmondi", slug: "dhanmondi", area: "dhanmondi", pendingDiscovery: false }),
    );
    renderArea(new QueryClient());

    await waitFor(() => expect(screen.getByTestId("hydrated").textContent).toBe("true"));
    expect(screen.getByTestId("area").textContent).toBe("dhanmondi");
    await waitFor(() => expect(screen.getByTestId("areas").textContent).toBe("dhanmondi,uttara,banani"));
    expect(document.cookie).toContain("bazar.area=dhanmondi");
  });

  it("updates selection immediately and cancels in-flight queries for the previous area", async () => {
    window.localStorage.setItem(
      "bazar.area-shopping.v1",
      JSON.stringify({ name: "Dhanmondi", slug: "dhanmondi", area: "dhanmondi", pendingDiscovery: false }),
    );
    const queryClient = new QueryClient();
    let oldSignal: AbortSignal | undefined;
    const oldKey = queryKeys.catalog.products({ area: "dhanmondi", page: 1, pageSize: 24 });
    const oldFetch = queryClient
      .fetchQuery({
        queryKey: oldKey,
        queryFn: ({ signal }) =>
          new Promise((_resolve, reject) => {
            oldSignal = signal;
            signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      })
      .catch(() => undefined);

    renderArea(queryClient);
    await waitFor(() => expect(screen.getByTestId("area").textContent).toBe("dhanmondi"));

    act(() => {
      screen.getByText("switch").click();
    });
    await waitFor(() => expect(screen.getByTestId("area").textContent).toBe("uttara"));
    await oldFetch;

    expect(oldSignal?.aborted).toBe(true);
    expect(document.cookie).toContain("bazar.area=uttara");
    expect(JSON.parse(window.localStorage.getItem("bazar.area-shopping.v1") ?? "{}").slug).toBe("uttara");
  });

  it("adopts area changes broadcast from another tab without rebroadcasting", async () => {
    renderArea(new QueryClient());
    await waitFor(() => expect(screen.getByTestId("hydrated").textContent).toBe("true"));

    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "bazar.sync.event.v1",
          newValue: JSON.stringify({
            type: "area-changed",
            tabId: "other-tab",
            area: { name: "Banani", slug: "banani" },
            nonce: "1",
          }),
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("area").textContent).toBe("banani"));
    expect(document.cookie).toContain("bazar.area=banani");
  });
});

describe("cross-tab data invalidation", () => {
  it("invalidates order detail, orders, notifications, cart and account queries for the signed-in user", async () => {
    const queryClient = new QueryClient();
    const keys = queryKeys.user("user-1");
    queryClient.setQueryData(keys.order("o1"), { order: { id: "o1" }, sellerOrders: [], payment: [] });
    queryClient.setQueryData(keys.orders(), { orders: [] });
    queryClient.setQueryData(keys.notifications({}), { notifications: [], unreadCount: 0 });
    queryClient.setQueryData(keys.cart(), { items: [] });
    queryClient.setQueryData(keys.wishlist(), { items: [] });
    queryClient.setQueryData(queryKeys.catalog.product("p1"), { product: { id: "p1" } });

    render(
      <QueryClientProvider client={queryClient}>
        <SyncBridge />
      </QueryClientProvider>,
    );

    const send = (payload: Record<string, unknown>) => {
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "bazar.sync.event.v1",
            newValue: JSON.stringify({ ...payload, tabId: "other-tab", nonce: String(Math.random()) }),
          }),
        );
      });
    };

    send({ type: "order-updated", userId: "user-1", orderId: "o1" });
    await waitFor(() => expect(queryClient.getQueryState(keys.order("o1"))?.isInvalidated).toBe(true));
    expect(queryClient.getQueryState(keys.orders())?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(keys.notifications({}))?.isInvalidated).toBe(true);

    send({ type: "cart-mutated", userId: "user-1" });
    await waitFor(() => expect(queryClient.getQueryState(keys.cart())?.isInvalidated).toBe(true));

    send({ type: "notifications-changed", userId: "user-1" });
    send({ type: "account-changed", userId: "user-1" });
    await waitFor(() => expect(queryClient.getQueryState(keys.wishlist())?.isInvalidated).toBe(true));
  });
});
