import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const { state, pushMock, createMutate } = vi.hoisted(() => ({
  state: {
    cart: null as unknown,
    addresses: null as unknown,
    payment: null as unknown,
    vouchers: null as unknown,
    preview: null as unknown,
    previewArgs: [] as unknown[],
  },
  pushMock: vi.fn(),
  createMutate: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock, replace: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("@/components/session-provider", () => ({
  useSession: () => ({ status: "authenticated", user: { id: "u1", name: "Ada", phone: "01712345678" } }),
}));
vi.mock("@/lib/queries/use-auth", () => ({ useAuthUserId: () => "u1" }));
vi.mock("@/lib/queries/cart", () => ({ useCartQuery: () => state.cart }));
vi.mock("@/lib/queries/account", () => ({
  useAddressesQuery: () => state.addresses,
  useAddressMutations: () => ({ create: { mutateAsync: vi.fn().mockResolvedValue({}) } }),
}));
vi.mock("@/lib/queries/catalog", () => ({ usePaymentMethodsQuery: () => state.payment }));
vi.mock("@/lib/queries/checkout", () => ({
  useEligibleVouchersQuery: () => state.vouchers,
  useCheckoutPreviewQuery: (...args: unknown[]) => {
    state.previewArgs = args;
    return state.preview;
  },
  useCreateOrderMutation: () => ({ mutateAsync: createMutate, isPending: false }),
}));
vi.mock("@/lib/queries/use-online", () => ({ useOnlineStatus: () => true }));
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn(), flushAnalytics: vi.fn() }));
vi.mock("@/lib/geocode", () => ({ detectAddress: vi.fn() }));
vi.mock("@/components/safe-image", () => ({ SafeImage: () => null }));

import { ApiError } from "@/lib/api/client";
import { CheckoutView } from "@/app/checkout/checkout-view";

const CART = {
  isPending: false,
  isSuccess: true,
  isError: false,
  isFetching: false,
  dataUpdatedAt: 1000,
  refetch: vi.fn(),
  data: {
    items: [
      {
        id: "line-1",
        productId: "p1",
        variantId: null,
        variantAttributes: null,
        name: "Desk Lamp",
        image: null,
        quantity: 1,
        unitPrice: 100,
        subtotal: 100,
        selected: true,
        available: true,
      },
    ],
    groups: [],
    totals: { subtotal: 100, shippingTotal: 60, voucherDiscount: 0, grandTotal: 160 },
    subtotal: 100,
    shippingTotal: 60,
    voucherDiscount: 0,
    grandTotal: 160,
  },
};

const ADDRESSES = {
  isPending: false,
  isError: false,
  data: {
    addresses: [
      {
        id: "a1",
        label: "Home",
        recipientName: "Ada",
        phone: "01712345678",
        division: "Dhaka",
        district: "Dhaka",
        area: "Dhanmondi",
        addressLine: "House 1, Road 2",
        postalCode: "1209",
        instructions: "",
        isDefault: true,
        latitude: null,
        longitude: null,
      },
    ],
  },
};

const VERIFIED_PREVIEW = {
  isSuccess: true,
  isFetching: false,
  isPlaceholderData: false,
  isError: false,
  refetch: vi.fn(),
  data: {
    groups: [],
    totals: { subtotal: 100, shippingTotal: 60, voucherDiscount: 0, grandTotal: 160 },
    quote: null,
    voucher: null,
  },
};

const RECEIPT = {
  order: { id: "order-1" },
  sellerOrders: [],
  payment: null,
  cart: null,
  created: true,
};

beforeEach(() => {
  state.cart = CART;
  state.addresses = ADDRESSES;
  state.payment = { data: { methods: [{ id: "cod", label: "Cash on delivery" }], note: "" } };
  state.vouchers = { data: { quotes: [] } };
  state.preview = VERIFIED_PREVIEW;
  state.previewArgs = [];
  pushMock.mockReset();
  createMutate.mockReset().mockResolvedValue(RECEIPT);
});

describe("checkout placement safety", () => {
  it("disables placement while totals are refreshing, even when older preview data exists", () => {
    state.preview = { ...VERIFIED_PREVIEW, isFetching: true };
    render(<CheckoutView />);

    const button = screen.getByRole("button", { name: "Place order" });
    expect(button).toBeDisabled();
    expect(screen.queryByText("Totals verified with the server.")).toBeNull();
    fireEvent.click(button);
    expect(createMutate).not.toHaveBeenCalled();
  });

  it("pauses ordering and explains when totals cannot be verified", () => {
    state.preview = {
      isSuccess: false,
      isFetching: false,
      isPlaceholderData: false,
      isError: true,
      refetch: vi.fn(),
      data: undefined,
      error: new ApiError("Preview failed", { status: 503, code: "internal_error" }),
    };
    render(<CheckoutView />);

    expect(screen.getByText(/We couldn't verify your order totals, so ordering is paused/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Place order" })).toBeDisabled();
    expect(createMutate).not.toHaveBeenCalled();
  });

  it("places the order only after verification and sends a stable idempotency key", async () => {
    render(<CheckoutView />);
    await waitFor(() => expect(screen.getByText("Totals verified with the server.")).toBeInTheDocument());
    const button = screen.getByRole("button", { name: "Place order" });
    expect(button).toBeEnabled();

    fireEvent.click(button);
    await waitFor(() => expect(createMutate).toHaveBeenCalledTimes(1));
    const payload = createMutate.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).toEqual(
      expect.objectContaining({
        paymentMethod: "cod",
        deliveryMethod: "standard",
        idempotencyKey: expect.stringMatching(/^web_/),
        address: expect.objectContaining({ recipientName: "Ada", division: "Dhaka", district: "Dhaka" }),
      }),
    );
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/account/orders/order-1?placed=1"));
  });

  it("reuses the same idempotency key when reconciling an ambiguous failure", async () => {
    createMutate
      .mockRejectedValueOnce(new ApiError("Network failed", { code: "network_error" }))
      .mockResolvedValueOnce(RECEIPT);
    render(<CheckoutView />);
    await waitFor(() => expect(screen.getByText("Totals verified with the server.")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Place order" }));
    await waitFor(() => expect(createMutate).toHaveBeenCalledTimes(1));
    // The component waits 1.5s before its single automatic reconciliation.
    await waitFor(() => expect(createMutate).toHaveBeenCalledTimes(2), { timeout: 4000 });

    const first = createMutate.mock.calls[0][0] as { idempotencyKey: string };
    const second = createMutate.mock.calls[1][0] as { idempotencyKey: string };
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/account/orders/order-1?placed=1"));
  });
});
