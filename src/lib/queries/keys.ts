/**
 * Typed query-key factory.
 *
 * Public catalogue keys never include user identity; every private key is
 * nested under `["user", userId, ...]` so:
 *   - two customers can never share a cache entry,
 *   - logout / user change can cancel and remove every private entry with one
 *     prefix (`["user"]`),
 *   - persistence can allowlist public prefixes and reject everything private.
 *
 * Catalogue keys include the canonical area slug, category, search, seller,
 * pagination and page size so different areas/filters never collide.
 */
export interface ProductListFilters {
  area?: string | null;
  categoryId?: string | null;
  search?: string | null;
  sellerId?: string | null;
  page?: number;
  pageSize?: number;
  sort?: string | null;
}

export interface CompactProductFilters {
  area: string | null;
  categoryId: string | null;
  search: string | null;
  sellerId: string | null;
  page: number;
  pageSize: number;
  sort: string | null;
}

export function compactProductFilters(filters: ProductListFilters = {}): CompactProductFilters {
  const page = Number.isFinite(filters.page) && (filters.page ?? 0) > 0 ? Math.floor(filters.page as number) : 1;
  const pageSize = Number.isFinite(filters.pageSize) && (filters.pageSize ?? 0) > 0 ? Math.floor(filters.pageSize as number) : 20;
  return {
    area: filters.area?.trim() || null,
    categoryId: filters.categoryId?.trim() || null,
    search: filters.search?.trim() || null,
    sellerId: filters.sellerId?.trim() || null,
    page,
    pageSize,
    sort: filters.sort?.trim() || null,
  };
}

export function normalizeVoucherCode(voucher?: string | null): string | null {
  const trimmed = voucher?.trim().toUpperCase();
  return trimmed ? trimmed : null;
}

export const queryKeys = {
  catalog: {
    all: ["catalog"] as const,
    categories: () => ["catalog", "categories"] as const,
    areas: () => ["catalog", "areas"] as const,
    products: (filters: ProductListFilters = {}) => ["catalog", "products", compactProductFilters(filters)] as const,
    infiniteProducts: (filters: Omit<ProductListFilters, "page"> = {}) =>
      ["catalog", "products", "infinite", compactProductFilters({ ...filters, page: 1 })] as const,
    product: (id: string) => ["catalog", "product", id] as const,
    store: (id: string) => ["catalog", "store", id] as const,
    reviews: (productId: string, page: { limit?: number; offset?: number } = {}) =>
      ["catalog", "reviews", productId, { limit: page.limit ?? null, offset: page.offset ?? 0 }] as const,
    summary: () => ["catalog", "summary"] as const,
  },
  meta: {
    all: ["meta"] as const,
    paymentMethods: () => ["meta", "payment-methods"] as const,
    deliveryMethods: () => ["meta", "delivery-methods"] as const,
  },
  user: (userId: string) => {
    const root = ["user", userId] as const;
    return {
      all: root,
      cart: (params: { deliveryMethod?: string; voucher?: string } = {}) =>
        [...root, "cart", { deliveryMethod: params.deliveryMethod ?? "standard", voucher: normalizeVoucherCode(params.voucher) }] as const,
      cartRoot: () => [...root, "cart"] as const,
      vouchers: () => [...root, "vouchers"] as const,
      checkoutRoot: () => [...root, "checkout"] as const,
      checkoutPreview: (params: { deliveryMethod?: string; voucherCode?: string; cartStamp: string }) =>
        [
          ...root,
          "checkout",
          "preview",
          {
            deliveryMethod: params.deliveryMethod ?? "standard",
            voucherCode: normalizeVoucherCode(params.voucherCode),
            cartStamp: params.cartStamp,
          },
        ] as const,
      orders: () => [...root, "orders"] as const,
      order: (id: string) => [...root, "orders", id] as const,
      notificationsRoot: () => [...root, "notifications"] as const,
      notifications: (params: { limit?: number; unread?: boolean } = {}) =>
        [...root, "notifications", "list", { limit: params.limit ?? null, unread: Boolean(params.unread) }] as const,
      unreadCount: () => [...root, "notifications", "unread"] as const,
      wishlist: () => [...root, "wishlist"] as const,
      follows: () => [...root, "follows"] as const,
      followState: (storeId: string) => [...root, "follows", "state", storeId] as const,
      addresses: () => [...root, "addresses"] as const,
      myReviews: () => [...root, "reviews"] as const,
      recentlyViewed: (limit?: number) => [...root, "recently-viewed", { limit: limit ?? null }] as const,
    };
  },
};

export type UserQueryKeys = ReturnType<typeof queryKeys.user>;

/** True for every private query key (nested under `["user", userId, ...]`). */
export function isUserQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === "user";
}

/** Canonical (default-priced) cart key: standard delivery, no voucher. */
export function canonicalCartKey(userId: string) {
  return queryKeys.user(userId).cart({ deliveryMethod: "standard" });
}

export function isCanonicalCartKey(queryKey: readonly unknown[], userId: string): boolean {
  const canonical = canonicalCartKey(userId);
  if (queryKey.length !== canonical.length) return false;
  if (queryKey[0] !== canonical[0] || queryKey[1] !== canonical[1] || queryKey[2] !== canonical[2]) return false;
  const params = queryKey[3] as { deliveryMethod?: string; voucher?: string | null } | undefined;
  return params?.deliveryMethod === "standard" && (params?.voucher ?? null) === null;
}

export function productQueryArea(queryKey: readonly unknown[]): string | null {
  if (queryKey[0] !== "catalog" || queryKey[1] !== "products") return null;
  if (queryKey[2] === "infinite") {
    const filters = queryKey[3] as CompactProductFilters | undefined;
    return filters?.area ?? null;
  }
  if (queryKey[2] && typeof queryKey[2] === "object") {
    return (queryKey[2] as CompactProductFilters).area ?? null;
  }
  return null;
}
