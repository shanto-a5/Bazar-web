import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ApiUser } from "@/lib/types";

const { fakeClient, meMock, unauthorizedRef } = vi.hoisted(() => {
  const fakeClient = {
    token: null as string | null,
    setToken: vi.fn((token: string | null) => {
      fakeClient.token = token;
    }),
    hasToken: vi.fn(() => Boolean(fakeClient.token)),
    getToken: vi.fn(() => fakeClient.token),
  };
  return {
    fakeClient,
    meMock: vi.fn(),
    unauthorizedRef: { handler: null as null | (() => void) },
  };
});

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>();
  return {
    ...actual,
    getBrowserClient: () => fakeClient,
    onUnauthorized: (handler: () => void) => {
      unauthorizedRef.handler = handler;
      return () => {
        unauthorizedRef.handler = null;
      };
    },
  };
});

vi.mock("@/lib/api/bazar-api", () => ({
  BazarApi: class {
    me = meMock;
    logout = vi.fn().mockResolvedValue({ loggedOut: true });
    logoutEverywhere = vi.fn().mockResolvedValue({ loggedOutEverywhere: true });
    registerPushDevice = vi.fn().mockResolvedValue({ registered: true });
    unregisterPushDevice = vi.fn().mockResolvedValue({ removed: true });
    unregisterPushToken = vi.fn().mockResolvedValue({ removed: true });
    addCartItem = vi.fn().mockResolvedValue({});
  },
}));

vi.mock("@/lib/firebase-messaging", () => ({
  BROWSER_PUSH_TOKEN_KEY: "bazar.push.token",
  getGrantedBrowserPushToken: vi.fn().mockResolvedValue(null),
}));

import { ApiError } from "@/lib/api/client";
import { SessionProvider, useSession } from "@/components/session-provider";
import { queryKeys } from "@/lib/queries/keys";

const USER = {
  id: "user-1",
  name: "Ada",
  email: "ada@example.com",
  phone: "01712345678",
  role: "customer",
  hasPassword: true,
} as unknown as ApiUser;

function Probe() {
  const session = useSession();
  return (
    <div>
      <span data-testid="status">{session.status}</span>
      <span data-testid="user">{session.user?.id ?? ""}</span>
    </div>
  );
}

const renderSession = () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <Probe />
      </SessionProvider>
    </QueryClientProvider>,
  );
  return queryClient;
};

beforeEach(() => {
  fakeClient.token = null;
  fakeClient.setToken.mockClear();
  meMock.mockReset();
  unauthorizedRef.handler = null;
  window.localStorage.clear();
});

describe("session restoration", () => {
  it("keeps the token and enters reconnecting on transient /auth/me failure, then recovers", async () => {
    window.localStorage.setItem("bazar.auth.token", "tok-1");
    fakeClient.token = "tok-1";
    meMock.mockRejectedValueOnce(new ApiError("You appear to be offline.", { code: "network_error" }));

    const queryClient = renderSession();

    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("reconnecting"));
    expect(screen.getByTestId("user").textContent).toBe("");
    expect(window.localStorage.getItem("bazar.auth.token")).toBe("tok-1");
    expect(fakeClient.setToken).not.toHaveBeenCalledWith(null);
    expect(unauthorizedRef.handler).toBeTypeOf("function");

    meMock.mockResolvedValue(USER);
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));
    expect(screen.getByTestId("user").textContent).toBe("user-1");
    expect(window.localStorage.getItem("bazar.auth.token")).toBe("tok-1");
    queryClient.clear();
  });

  it("treats 429/503 verification failures as transient rather than logging out", async () => {
    window.localStorage.setItem("bazar.auth.token", "tok-2");
    fakeClient.token = "tok-2";
    meMock.mockRejectedValue(new ApiError("Service unavailable", { status: 503, code: "internal_error" }));

    renderSession();
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("reconnecting"));
    expect(window.localStorage.getItem("bazar.auth.token")).toBe("tok-2");
    expect(screen.getByTestId("status").textContent).not.toBe("authenticated");
  });

  it("clears token and private cache on HTTP 401 while preserving public catalogue data", async () => {
    window.localStorage.setItem("bazar.auth.token", "tok-expired");
    fakeClient.token = "tok-expired";
    meMock.mockRejectedValue(new ApiError("Session expired", { status: 401, code: "unauthorized" }));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.user("user-1").wishlist(), { items: [{ productId: "p1" }] });
    queryClient.setQueryData(queryKeys.user("user-1").cart(), { items: [] });
    queryClient.setQueryData(queryKeys.catalog.product("p1"), { product: { id: "p1" } });

    render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("anonymous"));
    expect(window.localStorage.getItem("bazar.auth.token")).toBeNull();
    expect(fakeClient.token).toBeNull();
    expect(queryClient.getQueryData(queryKeys.user("user-1").wishlist())).toBeUndefined();
    expect(queryClient.getQueryData(queryKeys.user("user-1").cart())).toBeUndefined();
    expect(queryClient.getQueryData(queryKeys.catalog.product("p1"))).toBeDefined();
  });

  it("clears private caches in this tab when another tab logs out", async () => {
    window.localStorage.setItem("bazar.auth.token", "tok-3");
    fakeClient.token = "tok-3";
    meMock.mockResolvedValue(USER);
    const queryClient = renderSession();
    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("authenticated"));

    queryClient.setQueryData(queryKeys.user("user-1").orders(), { orders: [] });
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "bazar.sync.event.v1",
        newValue: JSON.stringify({ type: "logout", tabId: "other-tab", nonce: "1" }),
      }),
    );

    await waitFor(() => expect(screen.getByTestId("status").textContent).toBe("anonymous"));
    expect(queryClient.getQueryData(queryKeys.user("user-1").orders())).toBeUndefined();
    expect(window.localStorage.getItem("bazar.auth.token")).toBeNull();
  });
});
