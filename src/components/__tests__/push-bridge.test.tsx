import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { pushHandlerRef, listenMock, routerPush } = vi.hoisted(() => ({
  pushHandlerRef: { current: null as null | ((message: { title?: string; body?: string; data?: Record<string, string> }) => void) },
  listenMock: vi.fn(),
  routerPush: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: routerPush, replace: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("@/components/session-provider", () => ({
  useSession: () => ({ status: "authenticated", user: { id: "user-1" } }),
}));
vi.mock("@/lib/firebase-messaging", () => ({
  listenForBrowserMessages: (handler: (message: { title?: string; body?: string; data?: Record<string, string> }) => void) => {
    pushHandlerRef.current = handler;
    return listenMock();
  },
}));

import { PushMessageBridge } from "@/components/push-message-bridge";
import { queryKeys } from "@/lib/queries/keys";

beforeEach(() => {
  pushHandlerRef.current = null;
  listenMock.mockReset().mockResolvedValue(() => undefined);
  routerPush.mockReset();
});

describe("push message bridge", () => {
  it("invalidates the pushed order, the orders list and notifications for the signed-in customer", async () => {
    const client = new QueryClient();
    const keys = queryKeys.user("user-1");
    client.setQueryData(keys.order("order-9"), { order: { id: "order-9", status: "confirmed" }, sellerOrders: [], payment: [] });
    client.setQueryData(keys.orders(), { orders: [] });
    client.setQueryData(keys.notifications({}), { notifications: [], unreadCount: 2 });
    client.setQueryData(queryKeys.catalog.product("p1"), { product: { id: "p1" } });

    render(
      <QueryClientProvider client={client}>
        <PushMessageBridge />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(pushHandlerRef.current).toBeTypeOf("function"));

    act(() => {
      pushHandlerRef.current?.({
        title: "Order confirmed",
        body: "Your order was confirmed.",
        data: { orderId: "order-9" },
      });
    });

    await waitFor(() => expect(client.getQueryState(keys.order("order-9"))?.isInvalidated).toBe(true));
    expect(client.getQueryState(keys.orders())?.isInvalidated).toBe(true);
    expect(client.getQueryState(keys.notifications({}))?.isInvalidated).toBe(true);
    // Public catalogue entries are unaffected by private push invalidation.
    expect(client.getQueryState(queryKeys.catalog.product("p1"))?.isInvalidated).toBe(false);
  });

  it("invalidates notifications for a non-order push without touching order queries", async () => {
    const client = new QueryClient();
    const keys = queryKeys.user("user-1");
    client.setQueryData(keys.order("order-9"), { order: { id: "order-9" }, sellerOrders: [], payment: [] });
    client.setQueryData(keys.notifications({}), { notifications: [], unreadCount: 1 });

    render(
      <QueryClientProvider client={client}>
        <PushMessageBridge />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(pushHandlerRef.current).toBeTypeOf("function"));

    act(() => {
      pushHandlerRef.current?.({ title: "New offer", body: "Weekend sale", data: {} });
    });

    await waitFor(() => expect(client.getQueryState(keys.notifications({}))?.isInvalidated).toBe(true));
    expect(client.getQueryState(keys.order("order-9"))?.isInvalidated).toBe(false);
  });
});
