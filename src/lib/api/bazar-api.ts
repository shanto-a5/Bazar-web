/**
 * Typed API surface.
 *
 * The one place in the website that knows endpoint paths and payload shapes.
 * Screens and services depend on these methods, never on URLs. Every method
 * returns the server's `data` payload and throws `ApiError` on failure.
 *
 * Read methods accept an optional `RequestControl` so TanStack Query can pass
 * its `AbortSignal` through: cancelling a query (navigation, area switch, newer
 * filter) aborts the underlying HTTP request. Public server-side reads also
 * declare Next.js cache tags so the data cache can be revalidated on demand.
 */
import { ApiClient, createServerClient, getBrowserClient } from "./client";
import { catalogRevalidateSeconds } from "@/lib/config";
import type {
  AddressInput,
  AuthResult,
  ApiUser,
  CatalogSummary,
  Category,
  CheckoutInput,
  CheckoutPreview,
  DeliveryMethodId,
  EligibleVoucherQuoteDto,
  FollowStateDto,
  HealthReport,
  NotificationDto,
  OrderDetailDto,
  OrderDto,
  OrderReceiptDto,
  PricedCart,
  ProductDetail,
  ProductPage,
  ProductReviews,
  ReviewDto,
  Store,
  StoreSummary,
  WishlistItemDto,
} from "@/lib/types";

export interface RequestControl {
  signal?: AbortSignal;
}

const PUBLIC_CACHE = {
  revalidate: catalogRevalidateSeconds,
  cache: "force-cache" as const,
};

function controlSignal(control?: RequestControl): RequestControl {
  return control?.signal ? { signal: control.signal } : {};
}

export class BazarApi {
  constructor(private readonly client: ApiClient) {}

  // capability
  health(): Promise<HealthReport> {
    return this.client.get<HealthReport>("/api/v1/health");
  }

  paymentMethods(control?: RequestControl): Promise<{ methods: { id: string; label: string }[]; note: string }> {
    return this.client.get("/api/v1/meta/payment-methods", {
      revalidate: 3600,
      cache: "force-cache",
      tags: ["meta", "meta:payment-methods"],
      ...controlSignal(control),
    });
  }

  deliveryMethods(control?: RequestControl): Promise<{ methods: { id: string; label: string; caption: string }[] }> {
    return this.client.get("/api/v1/meta/delivery-methods", {
      revalidate: 3600,
      cache: "force-cache",
      tags: ["meta", "meta:delivery-methods"],
      ...controlSignal(control),
    });
  }

  // auth
  register(input: { name: string; email: string; phone: string; password: string }) {
    return this.client.post<AuthResult>("/api/v1/auth/register", input, { authenticated: false });
  }

  login(input: { email: string; password: string }) {
    return this.client.post<AuthResult>("/api/v1/auth/login", input, { authenticated: false });
  }

  /**
   * Frictionless onboarding (M14): a phone number alone mints (or resumes) a
   * session. This is the guest-ordering path - the server generates the email,
   * name and password, so the customer only ever supplies a number.
   */
  quickAccount(input: { phone: string }) {
    return this.client.post<AuthResult>("/api/v1/auth/quick-account", input, { authenticated: false });
  }

  me(control?: RequestControl): Promise<ApiUser> {
    return this.client
      .get<{ user: ApiUser }>("/api/v1/auth/me", { cache: "no-store", ...controlSignal(control) })
      .then((r) => r.user);
  }

  updateProfile(input: { name?: string; email?: string; phone?: string; avatar?: string }) {
    return this.client.patch<{ user: ApiUser }>("/api/v1/auth/me", input);
  }

  changePassword(input: { currentPassword: string; newPassword: string }) {
    return this.client.post<{ changed: boolean; otherSessionsRevoked: boolean }>(
      "/api/v1/auth/me/password",
      input,
    );
  }

  setInitialPassword(input: { newPassword: string }) {
    return this.client.post<{ changed: boolean; otherSessionsRevoked: boolean }>(
      "/api/v1/auth/me/password/initial",
      input,
    );
  }

  logout() {
    return this.client.post<{ loggedOut: boolean }>("/api/v1/auth/logout");
  }

  logoutEverywhere() {
    return this.client.post<{ loggedOutEverywhere: boolean }>("/api/v1/auth/logout-all");
  }

  requestPasswordReset(input: { email: string }) {
    return this.client.post<{ accepted: boolean; expiresInMinutes: number }>(
      "/api/v1/auth/password-reset/request",
      input,
      { authenticated: false },
    );
  }

  confirmPasswordReset(input: { token: string; newPassword: string }) {
    return this.client.post<{ reset: boolean; sessionsRevoked: number }>(
      "/api/v1/auth/password-reset/confirm",
      input,
      { authenticated: false },
    );
  }

  // catalog (public, cacheable)
  categories(control?: RequestControl): Promise<{ categories: Category[] }> {
    return this.client.get("/api/v1/catalog/categories", {
      ...PUBLIC_CACHE,
      tags: ["catalog", "catalog:categories"],
      ...controlSignal(control),
    });
  }

  areas(control?: RequestControl): Promise<{ areas: { name: string; slug: string }[] }> {
    return this.client.get("/api/v1/catalog/areas", {
      ...PUBLIC_CACHE,
      tags: ["catalog", "catalog:areas"],
      ...controlSignal(control),
    });
  }

  discoverArea(areaName: string): Promise<{ discovery: { id: string; requestedName: string; slug: string; requestedAt: string } }> {
    return this.client.post("/api/v1/catalog/areas/discover", { areaName }, { authenticated: false });
  }

  products(
    query: {
      page?: number;
      pageSize?: number;
      sellerId?: string;
      categoryId?: string;
      search?: string;
      area?: string;
    } = {},
    control?: RequestControl,
  ): Promise<ProductPage> {
    return this.client.get<ProductPage>("/api/v1/catalog/products", {
      query,
      ...PUBLIC_CACHE,
      tags: ["catalog", "catalog:products"],
      ...controlSignal(control),
    });
  }

  product(id: string, control?: RequestControl): Promise<ProductDetail> {
    return this.client.get(`/api/v1/catalog/products/${encodeURIComponent(id)}`, {
      ...PUBLIC_CACHE,
      tags: ["catalog", "catalog:products", `catalog:product:${id}`],
      ...controlSignal(control),
    });
  }

  store(sellerOrStoreId: string, options: { includeProducts?: boolean } & RequestControl = {}): Promise<StoreSummary> {
    const { includeProducts, ...control } = options;
    return this.client.get(`/api/v1/catalog/stores/${encodeURIComponent(sellerOrStoreId)}`, {
      query: { includeProducts: includeProducts === false ? "false" : undefined },
      ...PUBLIC_CACHE,
      tags: ["catalog", "catalog:stores", `catalog:store:${sellerOrStoreId}`],
      ...controlSignal(control),
    });
  }

  summary(control?: RequestControl): Promise<CatalogSummary> {
    return this.client.get("/api/v1/catalog/summary", {
      revalidate: 300,
      cache: "force-cache",
      tags: ["catalog", "catalog:summary"],
      ...controlSignal(control),
    });
  }

  productReviews(
    productId: string,
    options: { limit?: number; offset?: number } = {},
    control?: RequestControl,
  ): Promise<ProductReviews> {
    const { limit, offset } = options;
    return this.client.get(`/api/v1/catalog/products/${encodeURIComponent(productId)}/reviews`, {
      query: { limit, offset },
      ...PUBLIC_CACHE,
      tags: ["catalog", "catalog:reviews", `catalog:reviews:${productId}`],
      ...controlSignal(control),
    });
  }

  // cart (private)
  cart(deliveryMethod?: DeliveryMethodId, voucher?: string, control?: RequestControl): Promise<PricedCart> {
    return this.client.get("/api/v1/cart", {
      query: { deliveryMethod, voucher },
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  addCartItem(input: { productId: string; quantity?: number; variantId?: string }) {
    return this.client.post<PricedCart>("/api/v1/cart/items", { quantity: 1, ...input });
  }

  patchCartItem(itemId: string, patch: { quantity?: number; selected?: boolean }) {
    return this.client.patch<PricedCart>(
      `/api/v1/cart/items/${encodeURIComponent(itemId)}`,
      patch,
    );
  }

  removeCartItem(itemId: string) {
    return this.client.delete<PricedCart>(
      `/api/v1/cart/items/${encodeURIComponent(itemId)}`,
    );
  }

  clearCart() {
    return this.client.delete<PricedCart>("/api/v1/cart/items");
  }

  selectCartLines(input: { selected: boolean; sellerId?: string }) {
    return this.client.patch<PricedCart>("/api/v1/cart/select", input);
  }

  // vouchers
  eligibleVouchers(control?: RequestControl): Promise<{ quotes: EligibleVoucherQuoteDto[] }> {
    return this.client.get("/api/v1/vouchers/eligible", { cache: "no-store", ...controlSignal(control) });
  }

  // notifications
  registerPushDevice(token: string, platform: "web" = "web") {
    return this.client.post<{ registered: boolean }>("/api/v1/notifications/devices", { token, platform });
  }

  unregisterPushDevice() {
    return this.client.post<{ removed: boolean }>("/api/v1/notifications/devices/unregister");
  }

  unregisterPushToken(token: string) {
    return this.client.post<{ removed: boolean }>("/api/v1/notifications/devices/unregister", { token });
  }

  notifications(
    options: { limit?: number; unread?: boolean } = {},
    control?: RequestControl,
  ) {
    const { limit, unread } = options;
    return this.client.get<{ notifications: NotificationDto[]; unreadCount: number }>(
      "/api/v1/notifications",
      { query: { limit, unread: unread ? "true" : undefined }, cache: "no-store", ...controlSignal(control) },
    );
  }

  unreadNotificationCount(control?: RequestControl) {
    return this.client.get<{ unreadCount: number }>("/api/v1/notifications/unread-count", {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  markNotificationRead(id: string) {
    return this.client.patch<{ notification: NotificationDto }>(
      `/api/v1/notifications/${encodeURIComponent(id)}/read`,
      {},
    );
  }

  markAllNotificationsRead() {
    return this.client.post<{ updated: number }>("/api/v1/notifications/read-all", {});
  }

  deleteNotification(id: string) {
    return this.client.delete<{ deleted: true }>(`/api/v1/notifications/${encodeURIComponent(id)}`);
  }

  // wishlist
  wishlist(control?: RequestControl) {
    return this.client.get<{ items: WishlistItemDto[] }>("/api/v1/wishlist", {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  addWishlistItem(productId: string) {
    return this.client.post<{ items: WishlistItemDto[] }>("/api/v1/wishlist/items", {
      productId,
    });
  }

  removeWishlistItem(productId: string) {
    return this.client.delete<{ items: WishlistItemDto[] }>(
      `/api/v1/wishlist/items/${encodeURIComponent(productId)}`,
    );
  }

  // store follows
  followedStores(control?: RequestControl) {
    return this.client.get<{ stores: Store[] }>("/api/v1/me/follows", {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  followStore(storeId: string) {
    return this.client.post<FollowStateDto>(
      `/api/v1/stores/${encodeURIComponent(storeId)}/follow`,
      {},
    );
  }

  unfollowStore(storeId: string) {
    return this.client.delete<FollowStateDto>(
      `/api/v1/stores/${encodeURIComponent(storeId)}/follow`,
    );
  }

  followState(storeId: string, control?: RequestControl) {
    return this.client.get<FollowStateDto>(
      `/api/v1/stores/${encodeURIComponent(storeId)}/follow`,
      { cache: "no-store", ...controlSignal(control) },
    );
  }

  // reviews
  myReviews(control?: RequestControl) {
    return this.client.get<{ reviews: ReviewDto[] }>("/api/v1/reviews/mine", {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  createReview(input: {
    orderItemId: string;
    rating: number;
    title: string;
    text: string;
    images?: string[];
    orderId?: string;
    sellerOrderId?: string;
    productId?: string;
    sellerId?: string;
  }) {
    return this.client.post<{ review: ReviewDto }>("/api/v1/reviews", input);
  }

  deleteReview(id: string) {
    return this.client.delete<{ deleted: true }>(`/api/v1/reviews/${encodeURIComponent(id)}`);
  }

  // recently viewed
  recentlyViewed(limit?: number, control?: RequestControl) {
    return this.client.get<{ items: WishlistItemDto[] }>("/api/v1/recently-viewed", {
      query: { limit },
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  recordView(productId: string) {
    return this.client.post<{ entry: { productId: string; addedAt: string } }>("/api/v1/recently-viewed", {
      productId,
    });
  }

  // orders
  createOrder(input: CheckoutInput) {
    return this.client.post<OrderReceiptDto>("/api/v1/orders", input);
  }

  orders(control?: RequestControl) {
    return this.client.get<{ orders: OrderDto[] }>("/api/v1/orders", {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  order(id: string, control?: RequestControl) {
    return this.client.get<OrderDetailDto>(`/api/v1/orders/${encodeURIComponent(id)}`, {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  checkoutPreview(
    input: { deliveryMethod?: DeliveryMethodId; voucherCode?: string },
    control?: RequestControl,
  ) {
    return this.client.post<CheckoutPreview>("/api/v1/checkout/preview", input, {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  // addresses
  addresses(control?: RequestControl) {
    return this.client.get<{ addresses: import("@/lib/types").AddressDto[] }>("/api/v1/addresses", {
      cache: "no-store",
      ...controlSignal(control),
    });
  }

  createAddress(input: AddressInput) {
    return this.client.post<{ address: import("@/lib/types").AddressDto }>("/api/v1/addresses", input);
  }

  updateAddress(id: string, patch: Partial<AddressInput>) {
    return this.client.patch<{ address: import("@/lib/types").AddressDto }>(
      `/api/v1/addresses/${encodeURIComponent(id)}`,
      patch,
    );
  }

  deleteAddress(id: string) {
    return this.client.delete<{ deleted: true; addresses: import("@/lib/types").AddressDto[] }>(
      `/api/v1/addresses/${encodeURIComponent(id)}`,
    );
  }

  setDefaultAddress(id: string) {
    return this.client.post<{ address: import("@/lib/types").AddressDto }>(
      `/api/v1/addresses/${encodeURIComponent(id)}/default`,
    );
  }
}

/** Server-side client for public (token-less) reads. */
export const serverApi = new BazarApi(createServerClient());

/** Browser client whose token is managed by the session store. */
let browserApi: BazarApi | null = null;
export function getBrowserApi(): BazarApi {
  if (!browserApi) browserApi = new BazarApi(getBrowserClient());
  return browserApi;
}
