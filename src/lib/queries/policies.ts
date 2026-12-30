/**
 * Cache policies, one per data class.
 *
 * `staleTime` decides when cached data is considered stale and triggers a
 * background revalidation; `gcTime` decides how long unused entries stay in
 * memory. Transactional data (cart, checkout preview) is always stale so every
 * entry revalidates against the server; reference data (categories, areas,
 * payment metadata) is cached for minutes.
 */
export const MINUTE = 60_000;

export const cachePolicy = {
  categories: { staleTime: 10 * MINUTE, gcTime: 30 * MINUTE },
  areas: { staleTime: 10 * MINUTE, gcTime: 30 * MINUTE },
  meta: { staleTime: 60 * MINUTE, gcTime: 120 * MINUTE },
  products: { staleTime: 45_000, gcTime: 10 * MINUTE },
  product: { staleTime: 60_000, gcTime: 10 * MINUTE },
  reviews: { staleTime: 3 * MINUTE, gcTime: 15 * MINUTE },
  store: { staleTime: 2 * MINUTE, gcTime: 15 * MINUTE },
  summary: { staleTime: 5 * MINUTE, gcTime: 15 * MINUTE },
  cart: { staleTime: 0, gcTime: 5 * MINUTE },
  vouchers: { staleTime: 30_000, gcTime: 5 * MINUTE },
  checkoutPreview: { staleTime: 0, gcTime: MINUTE },
  orders: { staleTime: 60_000, gcTime: 10 * MINUTE },
  order: { staleTime: 45_000, gcTime: 10 * MINUTE },
  notifications: { staleTime: 30_000, gcTime: 10 * MINUTE },
  unread: { staleTime: 30_000, gcTime: 10 * MINUTE },
  wishlist: { staleTime: 2 * MINUTE, gcTime: 10 * MINUTE },
  follows: { staleTime: 2 * MINUTE, gcTime: 10 * MINUTE },
  followState: { staleTime: 2 * MINUTE, gcTime: 10 * MINUTE },
  addresses: { staleTime: 5 * MINUTE, gcTime: 15 * MINUTE },
  myReviews: { staleTime: 2 * MINUTE, gcTime: 10 * MINUTE },
  recentlyViewed: { staleTime: 2 * MINUTE, gcTime: 10 * MINUTE },
} as const;

export const UNREAD_POLL_INTERVAL_MS = 60_000;
export const ACTIVE_ORDER_POLL_INTERVAL_MS = 45_000;
export const CHECKOUT_PREVIEW_DEBOUNCE_MS = 300;
