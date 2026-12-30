import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Product, ProductPage } from "@/lib/types";

const { apiMock } = vi.hoisted(() => ({
  apiMock: {
    areas: vi.fn(),
    products: vi.fn(),
    discoverArea: vi.fn(),
  },
}));

vi.mock("@/lib/api/bazar-api", () => ({ getBrowserApi: () => apiMock }));
vi.mock("@/components/language-provider", () => ({
  useLanguage: () => ({ t: (key: string) => key, language: "en", setLanguage: vi.fn() }),
}));
vi.mock("@/components/product-card", () => ({
  ProductGrid: ({ products }: { products: Product[] }) => (
    <ul data-testid="grid">
      {products.map((product) => (
        <li key={product.id}>{product.id}</li>
      ))}
    </ul>
  ),
}));

import { AreaProvider } from "@/components/area-provider";
import { HomeAreaShopping } from "@/components/home-area-shopping";

const page = (ids: string[]): ProductPage =>
  ({
    items: ids.map((id) => ({ id })),
    products: ids.map((id) => ({ id })),
    total: ids.length,
    page: 1,
    pageSize: 24,
    limit: 24,
    offset: 0,
  }) as unknown as ProductPage;

const saveArea = (name: string, slug: string) => {
  window.localStorage.setItem(
    "bazar.area-shopping.v1",
    JSON.stringify({ name, slug, area: slug, pendingDiscovery: false }),
  );
};

beforeEach(() => {
  apiMock.areas.mockReset().mockResolvedValue({
    areas: [
      { name: "Dhanmondi", slug: "dhanmondi" },
      { name: "Uttara", slug: "uttara" },
    ],
  });
  apiMock.products.mockReset();
  apiMock.discoverArea.mockReset().mockResolvedValue({});
  window.localStorage.clear();
  document.cookie = "bazar.area=; path=/; max-age=0";
});

describe("home area feed", () => {
  it("loads the first page for the selected area and never shows old-area products under a new area", async () => {
    saveArea("Dhanmondi", "dhanmondi");
    let resolveUttara: (value: ProductPage) => void = () => undefined;
    apiMock.products.mockImplementation((query: { area?: string }) => {
      if (query.area === "dhanmondi") return Promise.resolve(page(["dhan-1", "dhan-2"]));
      return new Promise<ProductPage>((resolve) => {
        resolveUttara = resolve;
      });
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AreaProvider>
          <HomeAreaShopping />
        </AreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("grid").textContent).toBe("dhan-1dhan-2"));
    expect(apiMock.products).toHaveBeenCalledTimes(1);
    expect(apiMock.products).toHaveBeenCalledWith(
      expect.objectContaining({ area: "dhanmondi", page: 1, pageSize: 24 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    // Another tab switches the area: the old feed disappears immediately while
    // the new area's first page is still loading.
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "bazar.sync.event.v1",
          newValue: JSON.stringify({
            type: "area-changed",
            tabId: "other-tab",
            area: { name: "Uttara", slug: "uttara" },
            nonce: "1",
          }),
        }),
      );
    });

    await waitFor(() => expect(screen.queryByTestId("grid")).toBeNull());
    expect(screen.getByText("loadingProducts")).toBeInTheDocument();
    expect(screen.queryByText("dhan-1")).toBeNull();
    expect(apiMock.products).toHaveBeenLastCalledWith(
      expect.objectContaining({ area: "uttara", page: 1, pageSize: 24 }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await act(async () => {
      resolveUttara(page(["uttara-1"]));
    });
    await waitFor(() => expect(screen.getByTestId("grid").textContent).toBe("uttara-1"));
    expect(screen.queryByText("dhan-1")).toBeNull();
  });

  it("reuses cached pages when returning to a previously loaded area", async () => {
    saveArea("Dhanmondi", "dhanmondi");
    apiMock.products.mockImplementation(async (query: { area?: string }) =>
      page(query.area === "dhanmondi" ? ["dhan-1"] : ["uttara-1"]),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AreaProvider>
          <HomeAreaShopping />
        </AreaProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("grid").textContent).toBe("dhan-1"));
    const callsAfterFirstLoad = apiMock.products.mock.calls.length;

    const sendArea = (slug: string, name: string) => {
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "bazar.sync.event.v1",
            newValue: JSON.stringify({ type: "area-changed", tabId: "other-tab", area: { name, slug }, nonce: slug }),
          }),
        );
      });
    };

    sendArea("uttara", "Uttara");
    await waitFor(() => expect(screen.getByTestId("grid").textContent).toBe("uttara-1"));
    const callsAfterSwitch = apiMock.products.mock.calls.length;
    expect(callsAfterSwitch).toBe(callsAfterFirstLoad + 1);

    sendArea("dhanmondi", "Dhanmondi");
    // Cached page renders immediately; a background revalidation may refetch
    // the same key, but no other area is requested and the right area is shown.
    await waitFor(() => expect(screen.getByTestId("grid").textContent).toBe("dhan-1"));
    const requestedAreas = apiMock.products.mock.calls.slice(callsAfterSwitch).map(([query]) => query.area);
    expect(requestedAreas.every((area) => area === "dhanmondi")).toBe(true);
  });
});
