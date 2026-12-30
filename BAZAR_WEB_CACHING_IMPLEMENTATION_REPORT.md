# Bazar Web — Intelligent Customer-Side Caching & Synchronization Implementation Report

**Date:** 2026-12-30  
**Scope:** `Bazar-web` (Next.js 16.5.3 / React 19 / TypeScript / Tailwind 4) plus minimal, backward-compatible changes in `Bazar-Dukan-Backend` (Express 5 / Mongoose 9).  
**Status:** Implemented, tested, measured, built.

---

## 1. Executive Summary

Bazar Web previously had no shared client cache: every component fetched its own copy of the cart, wishlist, addresses, notifications and catalogue, the home page sequentially downloaded up to **60 pages × 60 products (3,600 items)** before rendering a single card, area selection was stored only in `localStorage` (invisible to Server Components), transient `/auth/me` failures logged customers out, and public product DTOs leaked `costPrice`.

This implementation introduces:

- A **single browser QueryClient** (TanStack Query v5) with typed, area- and user-scoped keys, per-data-class stale/gc policies, bounded retries for transient GETs only, and `AbortSignal` propagation.
- **Intelligent cache policies** for 21 data classes, with SWR rendering, background revalidation, and strict transactional freshness (cart and checkout preview never trusted from cache for order placement).
- **Coordinated public catalogue** with startup preload, area cookie for Server Components, cancellation of obsolete-area requests, paginated/infinite home feed, bounded prefetch, and quick-view snapshot + background revalidation.
- **Shared cart & checkout synchronization**: one canonical cart query, serialized mutations, 300 ms debounced server-authoritative preview, stable per-attempt idempotency keys, ambiguous-timeout reconciliation, and receipt-driven cache updates.
- **Account synchronization** across all account pages, removing the inconsistent `bazar:notification-sync` custom-event contract.
- **Background sync** on focus/visibility/online, foreground + service-worker push invalidation, controlled polling fallbacks, `BroadcastChannel("bazar-sync")` cross-tab sync, and IndexedDB persistence restricted to fresh public catalogue/meta data.
- **Backend hardening**: `costPrice` removed from public DTOs, buy-now order support, route-specific `Cache-Control`, and a semantics-preserving Mongo prefilter for catalogue browsing.

**Verification:** 58 frontend Vitest tests pass, 517 backend `node --test` tests pass (including 8 new regression tests), TypeScript passes, ESLint has 0 errors (1 pre-existing warning), and `next build` succeeds.

---

## 2. Original Architecture (Before)

| Concern | Before |
| --- | --- |
| Client data layer | Ad-hoc `useEffect` + `getBrowserApi()` per component; no shared cache, dedupe, or invalidation |
| Home catalogue | `src/app/page.tsx` performed a server fetch; `home-area-shopping.tsx` then ran a sequential `for (page = 1..60)` loop with `pageSize: 60`, blocking the entire grid until all pages finished; on every area change |
| Selected area | `bazar.area-shopping.v1` in `localStorage` only; Server Components could not see it, so SSR HTML could render a different area than the client |
| Session restoration | Any `/auth/me` failure (offline, timeout, 429, 503) cleared the token and logged the user out |
| Cart | Header, mini cart, cart page, checkout, quick view and product page each fetched/updated their own state; quantity races and duplicate GETs |
| Checkout | Preview and order placement could proceed from stale totals; address creation was fire-and-forget; order retries were not bound to a stable idempotency key |
| Buy Now | Authenticated Buy Now submitted the entire stored cart; quick-view add-to-cart always picked the first variant |
| Guest cart | Full guest cart (with client-computed prices) was migrated/cleared on ordinary login |
| Notifications | Header/overview/page used `bazar:notification-sync` custom events and separate local API state; push only showed notifications |
| Server/HTTP cache | Backend sent `Cache-Control: no-store` globally; Next.js 16 `fetch` is uncached by default (`next.revalidate` alone does not cache) |
| Public DTOs | `toProductDto` unconditionally included `costPrice` in public listings, details, storefronts, wishlist and recently viewed |

---

## 3. Architecture Implemented

```
Server Components (SSR / metadata / SEO)
  ├── getServerAreaSlug()  ← non-sensitive `bazar.area` cookie
  ├── serverApi → ApiClient.request({ cache: "force-cache", next: { revalidate, tags } })
  │     ONLY for public catalogue/meta GETs; URL includes area/filters/query
  └── private routes always cache: "no-store"

Browser (single QueryClient in QueryProvider)
  ├── QueryProvider (mount: restorePublicCache → startPublicCachePersistence → preloadPublicCatalogue)
  ├── SessionProvider (401-only clear, reconnecting recovery, cross-tab logout, guest merge)
  ├── AreaProvider (cookie + canonical slug, cancel obsolete queries, cross-tab area sync)
  ├── PushMessageBridge + firebase-messaging-sw.js (push → targeted invalidation)
  ├── SyncBridge (cross-tab BroadcastChannel / storage fallback)
  └── Query hooks (catalog / cart / checkout / orders / account / notifications)
        ├── public keys: ["catalog", ...] | ["meta", ...]
        └── private keys: ["user", userId, ...]  (never persisted, never public-cached)
```

**Provider order** (`src/app/layout.tsx`): `LanguageProvider → QueryProvider → SessionProvider → (AnalyticsTracker, PushMessageBridge, SyncBridge, AreaProvider → QuickAccountProvider → QuickCommerceProvider → Header/main/Footer)`.

**Offline/transaction safety:** `Header` displays an offline/reconnecting strip and transactional actions are disabled while offline; no order placement is ever queued or auto-replayed from cache.

---

## 4. Dependencies Added

| Package | Version | Purpose |
| --- | --- | --- |
| `@tanstack/react-query` | `^5.109.0` | Single browser query cache, dedupe, SWR, invalidation |
| `vitest` (dev) | `^5.1.2` | Test runner |
| `@testing-library/react` (dev) | `^16.3.3` | Hook/component integration tests |
| `@testing-library/jest-dom` (dev) | `^8.0.0` | DOM assertions |
| `jsdom` (dev) | `^31.3.0` | Browser test environment |
| `fake-indexeddb` (dev) | `^6.2.9` | IndexedDB persistence tests |
| `@types/node` (dev) | `^22.20.8` | Aligned with Node 22.23.4 runtime (Vitest 5 peer requirement) |

No `query-persist-client` was added; a small, explicit allowlist persistence layer uses `dehydrate`/`hydrate` directly. No new runtime backend service was introduced.

---

## 5. Files Modified / Created

### 5.1 Bazar-web — New files

| File | Responsibility |
| --- | --- |
| `src/lib/queries/query-client.ts` | `createQueryClient()`, `shouldRetryQuery`, `queryRetryDelay` (bounded 2 retries for transient GETs; mutations `retry: false`) |
| `src/lib/queries/keys.ts` | Typed query-key factory, `isUserQueryKey`, `canonicalCartKey`, `isCanonicalCartKey`, `productQueryArea`, `normalizeVoucherCode` |
| `src/lib/queries/policies.ts` | Per-data-class `staleTime`/`gcTime`, poll intervals, 300 ms preview debounce |
| `src/lib/queries/catalog.ts` | Public catalogue hooks + `preloadPublicCatalogue` |
| `src/lib/queries/cart.ts` | `useCartQuery`, `useCartMutations` (serialized scope per user), `refreshCart`, `applyCartSnapshot` |
| `src/lib/queries/checkout.ts` | `useEligibleVouchersQuery`, `useCheckoutPreviewQuery`, `useCreateOrderMutation` |
| `src/lib/queries/orders.ts` | `useOrdersQuery`, `useOrderDetailQuery` (polling fallback for active orders) |
| `src/lib/queries/account.ts` | Wishlist, follows, addresses, reviews, recently viewed hooks + mutations |
| `src/lib/queries/notifications.ts` | `useNotificationsQuery`, `useUnreadCountQuery`, `useNotificationMutations` |
| `src/lib/queries/mutations.ts` | `clearPrivateCache`, `cancelPrivateQueries`, `applyCartSnapshot`, `applyOrderReceipt` |
| `src/lib/queries/persistence.ts` | IndexedDB `bazar-web-cache`, allowlist, cache buster, expiration/eviction |
| `src/lib/queries/sync.ts` | `broadcastSync`/`subscribeToSync` over `BroadcastChannel("bazar-sync")` + storage fallback |
| `src/lib/queries/push.ts` | `extractPushOrderId`, `pushTargetPath` |
| `src/lib/queries/use-online.ts`, `use-debounced-value.ts`, `use-auth.ts` | Small shared utilities |
| `src/lib/area-cookie.ts`, `src/lib/area-server.ts` | Canonical area cookie write/read + React `cache()` server reader |
| `src/lib/guest-cart.ts` | Guest cart storage, ID/quantity-only merge plan, partial-failure-safe migration, suppression |
| `src/lib/idempotency.ts` | `createIdempotencyKey`, `OrderAttemptKeys`, `orderAttemptFingerprint` |
| `src/components/query-provider.tsx`, `sync-bridge.tsx` | Root QueryClient provider + cross-tab invalidation bridge |
| `src/components/catalogue-results.tsx`, `category-products.tsx`, `related-products.tsx` | Area-aware client catalogue views |
| `vitest.config.mts`, `src/test/setup.ts` | Vitest configuration and jsdom setup |
| `src/**/__tests__/*.test.{ts,tsx}` | 9 test files / 58 tests |

### 5.2 Bazar-web — Modified files

- **API layer:** `src/lib/api/client.ts` (AbortSignal, timeout vs abort classification, `ApiError.isRetryable`, server `force-cache`/`next.revalidate`/`next.tags` vs browser `no-store`), `src/lib/api/bazar-api.ts` (`RequestControl` signal propagation, public tags, private `no-store`, `store(id, { includeProducts: false })`), `src/lib/types.ts` (`OrderReceiptDto.cart/created`, `BuyNowItemInput`, `CheckoutInput.idempotencyKey/buyNowItems`).
- **Providers & shell:** `src/app/layout.tsx`, `src/components/session-provider.tsx`, `src/components/area-provider.tsx`, `src/components/auth-gate.tsx`, `src/components/header.tsx`, `src/components/push-message-bridge.tsx`, `public/firebase-messaging-sw.js`.
- **Catalogue pages/components:** `src/app/page.tsx`, `src/components/home-area-shopping.tsx`, `src/app/catalogue/page.tsx`, `src/app/category/[id]/page.tsx`, `src/app/product/[id]/page.tsx`, `src/app/store/[id]/page.tsx`.
- **Commerce:** `src/components/quick-commerce.tsx`, `src/components/product-purchase.tsx`, `src/app/cart/cart-view.tsx`, `src/app/checkout/checkout-view.tsx`, `src/components/quick-account.tsx`, `src/app/login/login-form.tsx`, `src/app/register/register-form.tsx`.
- **Account:** `src/app/account/page.tsx`, `orders/page.tsx`, `orders/[id]/order-detail.tsx`, `notifications/page.tsx`, `wishlist/page.tsx`, `following/page.tsx`, `addresses/page.tsx`, `profile/page.tsx`, `reviews/page.tsx`, `src/components/follow-button.tsx`.
- **Tooling:** `package.json`, `package-lock.json`.

### 5.3 Bazar-Dukan-Backend — Modified files

| File | Change |
| --- | --- |
| `src/repositories/product.repository.js` | `toProductDto(product, { includeCost = false })`; `costPrice` opt-in |
| `src/controllers/seller-product.controller.js` | `includeCost: true` for seller/admin product views |
| `src/tests/browse.test.js` | Removed `costPrice` from `PRODUCT_DTO_KEYS` |
| `src/app.js` | Route-specific `Cache-Control`: anonymous public catalog/meta GETs get `public, max-age=30, s-maxage=60, stale-while-revalidate=120`; everything else `no-store` |
| `src/validators/order.validator.js` | `resolveBuyNowItems`, `normaliseCheckoutBody` returns `buyNowItems` |
| `src/services/order.service.js` | Buy-now transient lines, fingerprint includes buy-now lines, `placeOrder(..., { clearCart = true })`, live receipt cart |
| `src/services/catalog.query.service.js` | Semantics-preserving Mongo prefilter for equality/id/area scopes; `getStorefrontStore(value, { includeProducts = true })` |
| `src/controllers/catalog.controller.js` | `includeProducts`/`products` query flag |
| `src/tests/phase0-caching.test.js` | 8 new regression tests |

---

## 6. Query-Key Structure

```ts
// Public (never includes user identity)
["catalog", "categories"]
["catalog", "areas"]
["catalog", "products", { area, categoryId, search, sellerId, page, pageSize, sort }]
["catalog", "product", id]
["catalog", "store", id]
["catalog", "reviews", productId, { limit, offset }]
["catalog", "summary"]
["meta", "payment-methods"]
["meta", "delivery-methods"]

// Private — every key starts with ["user", userId, ...]
["user", userId, "cart", { deliveryMethod, voucher }]          // canonical: standard / null
["user", userId, "vouchers"]
["user", userId, "checkout", "preview", { deliveryMethod, voucherCode, cartStamp }]
["user", userId, "orders"]
["user", userId, "orders", orderId]
["user", userId, "notifications", "list", { limit, unread }]
["user", userId, "notifications", "unread"]
["user", userId, "wishlist"]
["user", userId, "follows"]
["user", userId, "follows", "state", storeId]
["user", userId, "addresses"]
["user", userId, "reviews"]
["user", userId, "recently-viewed", { limit }]
```

- `compactProductFilters` normalizes area/search/sort strings and defaults `page=1`, `pageSize=20` so equivalent inputs share one entry.
- `cartStamp` = `${cartQuery.dataUpdatedAt}:${sorted line.id:qty:selected}` binds a checkout preview to the exact cart version it calculated.
- `clearPrivateCache(queryClient, keepUserId?)` cancels and removes everything under `["user"]` with one predicate.

---

## 7. Cache Policies

| Data class | `staleTime` | `gcTime` | Notes |
| --- | --- | --- | --- |
| Categories | 10 min | 30 min | Reference; preloaded at startup |
| Areas | 10 min | 30 min | Refetched when selector opens |
| Payment / delivery metadata | 60 min | 120 min | Reference |
| Product listings | 45 s | 10 min | SWR + focus/navigation revalidation |
| Product details | 60 s | 10 min | Quick view shows snapshot, revalidates in background |
| Product reviews | 3 min | 15 min | Invalidated on review add/delete |
| Store profiles | 2 min | 15 min | `includeProducts: false` on web |
| Catalog summary | 5 min | 15 min | Reference |
| Cart | **0** | 5 min | Always revalidates on entry/focus; canonical key only |
| Eligible vouchers | 30 s | 5 min | Invalidated with cart |
| Checkout preview | **0** | 1 min | 300 ms debounce, cancelled on input change |
| Orders list | 60 s | 10 min | Invalidated on order placement / push |
| Order detail | 45 s | 10 min | 45 s polling fallback only for active orders while visible & push not granted |
| Notifications | 30 s | 10 min | Foreground push invalidation + focus refresh |
| Unread count | 30 s | 10 min | 60 s foreground-only polling while visible |
| Wishlist / Following / Follow state | 2 min | 10 min | Shared across components |
| Addresses | 5 min | 15 min | Updated directly from mutation responses |
| My reviews / Recently viewed | 2 min | 10 min | Private |

**Client defaults:** `refetchOnWindowFocus/Reconnect/Mount: true`, `networkMode: "online"` for queries, `"always"` for mutations; queries retry at most 2 times only for `ApiError.isRetryable` (`network_error`, `timeout`, 408, 429, 5xx except 501) with exponential backoff + jitter; mutations never auto-retry.

**SWR behavior:** cached data renders immediately with no full-spinner flash; stale data stays visible during background refresh and is replaced only when fresh data arrives; a failed background refresh preserves valid cached data and shows a subtle retry state. Transactional views (cart, checkout) block confirmation when verification is incomplete.

---

## 8. Persistence Strategy (Phase 10)

- **Store:** IndexedDB `bazar-web-cache` v1, object store `kv`, single record `public-query-cache`, `CACHE_BUSTER = "bazar-web-public-v1"`.
- **Allowlist:** query key root must be `catalog` or `meta`; every `["user", ...]` key is rejected. `dehydrate` includes only successful, fresh, allowlisted queries; `restorePublicCache` drops expired entries, hydrates, then invalidates public keys for background revalidation.
- **Max age:** categories/areas/meta 24 h; products/product/store/reviews/summary 30 min.
- **Writes:** debounced 800 ms on query cache updates/removals + flush when the tab becomes hidden; quota/storage errors delete the record rather than breaking the app.
- **Offline:** restored public catalogue enables read-only browsing with an explicit offline banner; transactional operations are disabled and no order is ever queued.
- **Service worker:** existing `public/firebase-messaging-sw.js` kept (no second root-scoped SW); extended to forward push payloads to open windows before showing a notification.

---

## 9. Background Sync & Real-Time

- **Lifecycle:** revalidate on mount, window focus, tab visibility, online reconnect, stale expiry, and important pages; `refetchIntervalInBackground: false` everywhere (no polling while hidden).
- **Push:** `firebase-messaging-sw.js` posts `{ type: "bazar:push", title, body, data }` to window clients; `PushMessageBridge` invalidates `keys.notificationsRoot()`, and for order pushes (`orderId` or `order_id`) also invalidates `keys.order(orderId)` + `keys.orders()` and broadcasts `order-updated`; notification click navigation is preserved (`/account/orders/:id?return=:returnId`, etc.).
- **Fallbacks:** active non-terminal order polls every 45 s while visible when push permission is not granted; unread count polls every 60 s while visible.
- **Cross-tab (`BroadcastChannel("bazar-sync")` + storage fallback):** `logout`, `session-changed`, `area-changed`, `cart-mutated`, `notifications-changed`, `order-updated`, `account-changed`; messages carry `tabId` and self-messages are ignored to prevent loops. Logout in one tab immediately clears private cache in all tabs; area change in one tab cancels obsolete-area queries in others without rebroadcasting.

---

## 10. Backend Changes & Cross-Client Compatibility

1. **Cost-price privacy:** `toProductDto` omits `costPrice` unless `includeCost: true` (seller/admin only). Verified on listings, details, storefront, wishlist and recently viewed; seller endpoints unchanged.
2. **Buy-now ordering:** `POST /api/v1/orders` accepts optional `buyNowItems: [{ productId, variantId?, quantity }]`; transient lines are priced/validated by the server, do not require or clear the stored cart, and are included in the idempotency fingerprint. Existing cart-based ordering is unchanged.
3. **HTTP cache headers:** only anonymous GETs matching `/api/v1/catalog/{categories,areas,products,stores,summary}`, `/api/v1/meta/{payment-methods,delivery-methods,media-providers}` and `/api/v1/public/campaigns` receive `public, max-age=30, s-maxage=60, stale-while-revalidate=120`. Any request with `Authorization`, and all private routes, get `no-store`. Next.js 16 caching is explicit (`cache: "force-cache"` + `next.revalidate`/`next.tags`) because `next.revalidate` alone does not cache in Next 16.
4. **Catalogue prefilter:** equality/id/area scopes are pushed into the indexed Mongo `Product.find(...)` filter while the existing JS visibility, sorting and pagination rules remain the source of truth. Invalid IDs short-circuit to an empty page. Behavior is unchanged (verified by existing browse/catalog suites).
5. **Store payload opt-out:** `GET /api/v1/catalog/stores/:id?includeProducts=false` omits the embedded `products` shelf, while `productCount` is still returned. Default remains `includeProducts=true`.

**Compatibility with other clients:**
- **Bazar-expo (mobile):** calls `/catalog/products`, `/catalog/products/:id`, `/catalog/stores/:id` without `includeProducts`, so it still receives the embedded shelf; uses `items` from `/catalog/products` (unchanged); uses the same area-priority rule (`storesForArea`) as the backend; uses `idempotencyKey` on `/orders` (unchanged). No mobile changes required.
- **company-console:** reads `costPrice` through admin/seller routes where `includeCost: true` is preserved. No console changes required.

---

## 11. Mutation → Invalidation Map

| Mutation | Cache effect |
| --- | --- |
| Add cart item | Apply response to canonical cart; invalidate other cart variants, `checkoutRoot`, `vouchers`; broadcast `cart-mutated` |
| Update line quantity / selection | Same as above (scope-serialized per user) |
| Remove cart item / clear / select lines | Same as above |
| Place order | Seed `keys.order(receipt.order.id)` with receipt; apply `receipt.cart` to canonical cart; invalidate `orders` + `notificationsRoot`; broadcast `order-updated` |
| Create / update / delete / set-default address | Update `keys.addresses()` from response (no full refetch) |
| Wishlist add / remove | Update `keys.wishlist()` from response items |
| Follow / unfollow | Update `followState`, `follows`, `catalog.store(storeId).followerCount`; broadcast `account-changed` |
| Add / delete review | Invalidate `catalog.reviews(productId)` and `catalog.product(productId)`; update `myReviews` |
| Update profile | `SessionProvider.setUser(result.user)` + broadcast `account-changed` |
| Mark notification read / all / delete | Optimistic update of list + unread count with rollback; broadcast `notifications-changed` |
| Area change | Write cookie, cancel obsolete-area queries, fetch new area page 1, broadcast `area-changed` |
| Order push | Invalidate `order(id)`, `orders`, `notificationsRoot`; broadcast `order-updated` |

---

## 12. Security Safeguards

- Public/private separation enforced structurally: all private keys under `["user", userId, ...]`, persistence allowlist rejects `user`, backend `no-store` for any authenticated request.
- Tokens live only in `localStorage["bazar.auth.token"]` + `ApiClient` memory; never duplicated into query cache or IndexedDB.
- Only HTTP 401 clears the session and private cache; transient `/auth/me` failures keep the token, enter `reconnecting`, and **never** mark the user authenticated.
- Logout or user change cancels in-flight private queries and removes every private entry; previous customer's cart/orders cannot be shown.
- Guest cart migration sends only `productId`, `variantId`, `quantity`; server validates stock, prices and totals; accepted lines are removed individually so partial failures are safe.
- Checkout placement is blocked unless a **fresh, server-verified** preview matches the current inputs and cart stamp; on ambiguous failure the retry reuses the same `idempotencyKey` (one automatic reconciliation after 1.5 s), and definite 4xx failures rotate the key.
- No automatic order replay from offline queue/cache; no retry of non-idempotent mutations.
- Area cookie is non-sensitive (`bazar.area`), canonical slug normalized identically to backend, and used in both server cache keys and client query keys to prevent cross-area bleed.

---

## 13. Test Results

### Frontend (Vitest + jsdom + Testing Library) — 58 passed / 0 failed

| Test file | Coverage |
| --- | --- |
| `src/lib/queries/__tests__/cache-architecture.test.ts` (12) | Key separation by area/filters/user, dedupe, background revalidation, expiry, failed refresh preserves valid data, abort obsolete, retry policy, logout/account-switch cleanup, cart/order receipt sync |
| `src/lib/queries/__tests__/persistence-security.test.ts` (7) | Public allowlist, dehydrate/hydrate freshness, cache buster, IndexedDB writes never include private queries, server `force-cache` tags vs private `no-store` |
| `src/lib/__tests__/client-domain.test.ts` (11) | Guest cart key & merge plan, partial failure, migration dedupe, idempotency key stability, area cookie, cross-tab sync + fallback, push payload helpers, debounce |
| `src/components/__tests__/session-provider.test.tsx` (4) | Transient `/auth/me` failure keeps token + recovers, 429/503 transient, 401 clears private cache, cross-tab logout |
| `src/components/__tests__/area-and-sync.test.tsx` (5) | Area hydration + cookie, immediate selection + cancel obsolete, cross-tab area adoption, cross-tab invalidations |
| `src/components/__tests__/home-feed.test.tsx` (2) | First area page loads, no old-area bleed on switch, cached pages reused |
| `src/app/checkout/__tests__/checkout-view.test.tsx` (4) | Stale preview blocks placement, paused ordering on failure, verified placement + stable key, ambiguous failure reconciliation |
| `src/lib/queries/__tests__/hooks.test.tsx` (10) | Product query keys, cached quick-view detail + background revalidation, preload order, notification optimistic update + rollback, wishlist sharing, debounced preview keys, cart mutation serialization |
| `src/components/__tests__/push-bridge.test.tsx` (2) | Order push invalidates order + list + notifications; non-order push invalidates notifications only |
| `src/lib/queries/__tests__/performance-measurement.test.tsx` (1) | Measured navigation request budget (see §14) |

### Backend (Node test runner) — 517 passed / 0 failed

Includes new `src/tests/phase0-caching.test.js` (8 tests: costPrice privacy across public/Wishlist/recently-viewed endpoints, seller costPrice retention, HTTP cache header boundaries, buy-now cart isolation + idempotent replay + unknown-product rejection). Existing affected suites (browse, order, cart, wishlist, recently-viewed, notification, follow, review, catalog) all pass.

### Static checks

- `npx tsc --noEmit` — clean.
- `npm run lint` — 0 errors; 1 pre-existing warning in `src/lib/analytics.ts` (unused `memorySession`).
- `npm run build` — succeeded (25 static/dynamic routes; area-aware server pages are dynamic `ƒ` because they read `cookies()`, which prevents stale-area HTML).

---

## 14. Performance Verification

Measured with `src/lib/queries/__tests__/performance-measurement.test.tsx` using a controlled **80 ms simulated API latency** and the real `createQueryClient()` + hooks (not inferred from installing dependencies):

| Flow | Before | After (measured) |
| --- | --- | --- |
| Home first product display | Up to **60 sequential pages × 60 items = 3,600 products**; full grid blocked until all finished, plus a wasted SSR fetch in `src/app/page.tsx` | **1 page × 24 products ≈ 80 ms**; no SSR fetch; "Load more" + bounded prefetch |
| Startup preload (areas, categories, meta, first page) | No coordination; duplicated requests | **291 ms** total in 3 controlled waves (reference data → meta → first page), non-blocking |
| Home → catalogue → category → second observer | Each navigation refetched | **0 duplicate requests** (4 distinct page cache entries / 4 network requests) |
| Product detail reopen within 60 s | Refetched on each mount | **1 request total** (snapshot shown immediately, background revalidation) |
| Area switch + return | Refetched all 60 pages; old-area responses could overwrite | **1 new request** for new area; returning to previous area **0 requests** (cache hit); obsolete requests cancelled |
| 4 cart components on one screen | 4+ separate cart GETs | **1 GET** on canonical cart key |
| Checkout preview | Unthrottled calculation | **300 ms debounce**, keyed to exact delivery/voucher/cart stamp |

**Server-side payload:** store profile responses on web omit the embedded product shelf (`includeProducts: false`), and catalogue equality/id/area filters are pushed into Mongo instead of loading all active products into Node. Duplicate `items`/`products` arrays on `/catalog/products`, `productCount` computation on `/catalog/stores`, and unpaginated `/orders` remain as noted below.

---

## 15. Remaining Limitations

1. **Catalogue JS filtering/sorting retained:** `listStorefrontProducts` still applies visibility (`customerVisibility`), text search, price and sorting in JavaScript to preserve exact parity with the mobile app's rules. Only safe equality/id/area scopes were pushed into Mongo; full DB-level pagination would require porting all visibility rules and is deliberately deferred.
2. **Store `productCount`:** `getStorefrontStore` still loads active product rows to compute an exact `productCount` even when `includeProducts: false` (the embedded array is omitted, reducing JSON size, but the DB read remains).
3. **Duplicate `items`/`products` arrays:** `/catalog/products` returns both spellings for backward compatibility (asserted by `browse.test.js` and consumed by different clients); removing one would break existing consumers.
4. **Unpaginated customer orders:** `GET /api/v1/orders` returns all orders. Optional pagination could be added without breaking clients, but the web UI does not yet have order-list pagination controls.
5. **No Playwright browser E2E run:** verification is Vitest integration/component tests + Node backend tests + production build. Real-device push and cross-tab behavior should still be smoke-tested in a browser against a running backend.
6. **External seller/admin changes:** surfaced via short TTL + background revalidation (no server-to-client real-time channel); a seller price/stock change can be visible for up to the relevant `staleTime` until focus/revalidation, while checkout always recalculates server-side.
7. **Active-order polling fallback:** polls every 45 s only when push permission is not granted and the tab is visible; self-order updates from another device arrive via push when enabled.

---

## 16. Deployment Instructions

1. **Backend first** (`Bazar-Dukan-Backend`): deploy the modified backend and run `npm test` (517 tests) before rolling out the web app. The backend changes are additive/backward-compatible: `costPrice` removal from public DTOs is a security fix (seller/admin endpoints keep it), `includeProducts` defaults to `true`, `buyNowItems` is optional, and `Cache-Control` only affects anonymous public GETs. No mobile or company-console release is required.
2. **CDN / reverse proxy:** ensure the proxy honors origin `Cache-Control` for anonymous public catalog/meta GETs and never caches responses carrying `Authorization`. If a CDN strips `s-maxage`, public catalogue responses will simply be uncached — correctness is unaffected.
3. **Web** (`Bazar-web`): `npm install`, set `NEXT_PUBLIC_API_BASE_URL` and `NEXT_PUBLIC_SITE_URL`, then `npm run lint && npm test && npm run build && npm run start`.
4. **Area cookie:** `bazar.area` is set on `path=/`, `SameSite=Lax`, `max-age=1y`; no CSP change is required. Existing `bazar.area-shopping.v1` client preference continues to work and is canonicalized against `/catalog/areas` on load.
5. **Firebase push:** keep the existing `public/firebase-messaging-sw.js` registration and `NEXT_PUBLIC_FIREBASE_*` environment variables; the SW now posts push payloads to open tabs before showing a notification.
6. **Rollback:** web and backend can be rolled back independently for all additive features; the only coupled behavior is web Buy Now / `includeProducts: false`, which requires the updated backend.
