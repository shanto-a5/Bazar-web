# Bazar-web — Technical Audit for a Future Caching & Synchronization System

**Audit date:** 2026-12-30  
**Scope:** `C:\Users\Kader\Desktop\bazar\Bazar-web` (Next.js customer storefront) and its integration with `C:\Users\Kader\Desktop\bazar\Bazar-Dukan-Backend` (Express/MongoDB API).  
**Mode:** Read-only inspection. No application source, configuration, dependency, or runtime data was modified. This report is the only file created, as requested.

**Path convention**

- Paths beginning with `src/...`, `public/...`, `package.json`, etc. are relative to `Bazar-web/`.
- Paths beginning with `backend/...` are relative to `Bazar-Dukan-Backend/`.
- Function names are given where a file contains multiple concerns.

**Evidence labels used throughout**

| Label | Meaning |
| --- | --- |
| **[Verified]** | Directly read in the current source or generated build artifact during this audit. |
| **[Inferred]** | Follows from framework/HTTP semantics or strongly implied by code, but not observed at runtime in this audit. |
| **[Unverified]** | Needs a runtime trace, a fresh production build, or backend data inspection to confirm. |

> **Important caveat about `.next`:** A pre-existing `.next/` build directory was inspected. It may not correspond byte-for-byte to the current source (source mtimes are later than parts of the build). Build-manifest findings below are marked **[Verified artifact]** and should be re-confirmed with a fresh build before implementation decisions depend on them.

---

## Executive Summary

Bazar-web is a Next.js 16 App Router storefront with React 19 and a small hand-written API layer. It has **no client-side data cache of any kind**: no TanStack Query, no SWR, no IndexedDB, no HTTP cache participation, and no custom background sync. All client state is held in five React Context providers plus per-page `useState`/`useEffect` fetch blocks. The only persistence is a handful of `localStorage` / `sessionStorage` keys (auth token, area selection, language, guest cart, GPS cache, push token, analytics IDs).

On the server, public catalogue pages call the backend directly with `next: { revalidate: 60 }` passed to `fetch`, but Next.js 16 does not cache `fetch` by default (`cache: 'force-cache'` / `use cache` is opt-in), and the backend sends `Cache-Control: no-store` on **every** response (`backend/src/app.js`, global middleware around line 79). The only real caching observed is route-level static prerendering/ISR of `/`, `/categories`, and `/sitemap.xml` at 60 seconds in the inspected build manifest. `/catalogue`, `/category/[id]`, `/product/[id]`, and `/store/[id]` are not in the prerender manifest and render dynamically, hitting the backend on each request.

The customer-facing catalog and checkout flows work, but the architecture has several properties that a caching layer must respect:

1. **The home page is the heaviest client workflow.** `HomeAreaShopping` ignores server-rendered `initialProducts` while loading and sequentially fetches up to 60 pages × 60 products for the selected area (`src/components/home-area-shopping.tsx`). The server render itself already fetched 24 products that are never painted.
2. **The cart is duplicated across four client locations** (`QuickCommerceProvider.remoteLines`, `CartView`, `CheckoutView`, and the guest `localStorage` cart) and the server is the only pricing authority. Any cache must treat cart mutations as authoritative server snapshots.
3. **The backend has no versioning, ETag, `If-None-Match`, or list-level `updatedAt`.** Individual records carry `createdAt`/`updatedAt`, but there is no cheap change-detection token. TTL + explicit invalidation + server-side caching will be needed; conditional requests are not currently possible.
4. **Several existing correctness issues should be fixed before caching masks them:** public product DTOs include `costPrice`; quick-view add-to-cart always picks `variants[0]`; the authenticated "Buy Now" path orders the whole selected cart, not just the chosen product; the guest cart is not migrated or cleared on normal login; the notification sync event has inconsistent payload shapes; and order placement sends no explicit idempotency key (the backend's 45-second automatic payload fingerprint is the only duplicate protection).
5. **Server-side scalability limits dominate:** `GET /api/v1/catalog/products` loads **all active products** into memory, joins stores/sellers/categories, filters and sorts in JavaScript, and only then slices a page (`backend/src/services/catalog.query.service.js`). `GET /api/v1/orders` and `GET /api/v1/catalog/stores/:id` are unpaginated. A client cache will reduce repeat calls but will not fix first-call cost.

The recommended path is a layered design: (a) fix the correctness/privacy items and add explicit order idempotency keys; (b) add a single client query/cache layer with area-scoped query keys, TTL + stale-while-revalidate semantics, abortable requests, and precise invalidation from mutations and push notifications; (c) introduce a server/HTTP cache for public, unauthenticated catalogue reads (and remove the global `no-store` for those routes or opt into Next's data cache explicitly); (d) keep cart pricing, checkout preview, order placement, and order status server-authoritative; (e) add push/poll-driven invalidation for orders and notifications, with cross-tab synchronization and cache purge on logout. Details are in Section 13.

---

## 1. Technology Stack

### 1.1 Frontend runtime and dependencies [Verified]

From `package.json` and `package-lock.json`:

| Package | Version | Notes |
| --- | --- | --- |
| `next` | `^16.5.3` | App Router, Turbopack dev/build, Route Handlers, Metadata API. |
| `react`, `react-dom` | `19.3.0` | Server Components + Client Components. |
| `typescript` | `^5` (lockfile 5.9.x per prior inspection) | `strict: true`, path alias `@/* → ./src/*`. |
| `tailwindcss` / `@tailwindcss/turbopack` | `^4` | CSS configured in `src/app/globals.css`; Turbopack rule in `next.config.ts`. |
| `firebase` | `^13.2.0` | Web push / FCM only (`src/lib/firebase-messaging.ts`, `public/firebase-messaging-sw.js`). |
| `eslint` / `eslint-config-next` | `^9` / `^16.5.3` | Flat config `eslint.config.mjs`; script `lint` only. |
| `@types/node`, `@types/react`, `@types/react-dom` | `^20`, `^19`, `^19` | Dev-only. |

**Not present in `package.json`:** TanStack Query/React Query, SWR, Redux/Zustand/Jotai, Axios, Zod, React Hook Form, `idb`, `workbox`, date libraries, or any test runner. There is **no `test` script**; only `dev`, `build`, `start`, `lint` [Verified].

### 1.2 Frontend configuration [Verified]

- `next.config.ts`
  - `reactStrictMode: true` — in development, effects run twice, which doubles every mount-time fetch in dev only [Inferred from React semantics].
  - `allowedDevOrigins: ["192.168.31.28"]` — LAN dev origin only.
  - `images.remotePatterns` for Cloudinary, Unsplash, and the Render-hosted backend. **No component uses `next/image`**; `src/components/safe-image.tsx` renders a plain `<img>` with `loading="lazy"`, `decoding="async"`, and a gradient fallback on error [Verified].
  - Turbopack CSS rule for Tailwind v4.
- `src/lib/config.ts`
  - `rawApiBase` from `NEXT_PUBLIC_API_BASE_URL`; `resolveApiBaseUrl` strips trailing slashes and a trailing `/api/v1`, and rewrites a configured `localhost`/`127.0.0.1` hostname to `window.location.hostname` when the page itself is opened from a non-loopback host (LAN device testing). This runs in the browser; on the server it returns the stripped configured base.
  - `siteUrl` from `NEXT_PUBLIC_SITE_URL`, default `http://localhost:3000` [Verified].
  - `requestTimeoutMs = 15_000`.
  - `catalogRevalidateSeconds = 60`.
- Environment variable **names** observed in `.env.local` (values intentionally omitted): `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET`, `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID`, `NEXT_PUBLIC_FIREBASE_APP_ID`, `NEXT_PUBLIC_FIREBASE_VAPID_KEY`. `NEXT_PUBLIC_SITE_URL` is referenced in `config.ts` and README but is **not present** in `.env.local` [Verified]; production must set it or canonical/OG/sitemap/robots URLs fall back to `http://localhost:3000`.

### 1.3 Backend stack (integration-relevant) [Verified]

From `backend/package.json` and source:

| Package | Version | Notes |
| --- | --- | --- |
| `express` | `5.2.1` | ESM (`"type": "module"`). |
| `mongoose` | `9.9.1` | All models use `timestamps: true` on the entities inspected. |
| `firebase-admin` | `13.10.0` | Push delivery (`deliverPushSafely` in notification service). |
| `cors` | `2.8.6` | Allows Vercel origins, localhost and private LAN; exposes `x-request-id`; credentials enabled. |

All routers mount under `/api/v1` (`backend/src/app.js`). Global middleware sets security headers, parses JSON (with body-size limits), sets **`Cache-Control: no-store` on every response** (`backend/src/app.js`, around line 79), and installs a not-found handler and error middleware that returns the envelope `{ ok: false, error: { code, message, fields? }, meta: { requestId } }` [Verified].

### 1.4 Testing, observability, and quality tooling [Verified]

- No unit, integration, or end-to-end test framework or script in `Bazar-web`.
- No error monitoring, tracing, or client analytics SDK; analytics is a first-party event pipeline (`src/lib/analytics.ts`) posted to the backend.
- Server logs/request IDs exist on the backend (`x-request-id` exposed by CORS; `meta.requestId` in error envelopes), but the web client does not log or surface `requestId` anywhere inspected.

---

## 2. Complete Application Architecture

### 2.1 Rendering model

The root layout `src/app/layout.tsx` is a Server Component. It sets metadata (title template `%s | Bazar`, description, canonical `/`, Open Graph, Twitter), viewport `themeColor`, loads Geist fonts, sets `<html lang="en">`, and nests **client** providers:

```
LanguageProvider
└── SessionProvider
    ├── AnalyticsTracker (renders null)
    ├── PushMessageBridge (renders null)
    └── AreaProvider
        └── QuickAccountProvider
            └── QuickCommerceProvider
                ├── Header (client)
                ├── main#main {children}
                └── Footer (client)
```

Every page is rendered inside this tree. `AnalyticsTracker` and `PushMessageBridge` are siblings of the page content, so they mount once for the app lifetime and persist across client-side navigation [Verified].

Two rendering classes exist:

1. **Server-rendered public pages** — pages fetch data with `new BazarApi(createServerClient())` (no bearer token) and pass plain data to server or client components.
2. **Client-rendered interactive/private pages** — pages or leaf components marked `"use client"` fetch on mount via `getBrowserApi()`, which uses the shared browser client carrying the `localStorage` bearer token.

### 2.2 Route map and rendering class

[Verified from `src/app` file tree; rendering modes partially verified from `.next/prerender-manifest.json` as noted]

| Route | File(s) | Class / observed build mode | Data fetched and where |
| --- | --- | --- | --- |
| `/` | `src/app/page.tsx` → `src/components/home-area-shopping.tsx` | Server page; **prerendered static with `initialRevalidateSeconds: 60` in inspected manifest**. Child is client. | Server: `api.products({page:1,pageSize:24})` (no area). Client after area hydration: loop of `api.products({page, pageSize:60, area: area.slug})`. |
| `/categories` | `src/app/categories/page.tsx` | Server page; **prerendered static with revalidate 60 in manifest**. | Server: `api.categories()`. |
| `/category/[id]` | `src/app/category/[id]/page.tsx` | Server page; dynamic (not in prerender manifest). | `generateMetadata` → `getCategory` (`categories()` + `products(pageSize:1)`); page → `categories()` + `products(page, pageSize:20, categoryId)`. |
| `/catalogue` | `src/app/catalogue/page.tsx` | Server page; dynamic (reads `searchParams`). | Server: `products({page, pageSize:20, search?, categoryId?})` + `categories()` via `Promise.allSettled`. |
| `/product/[id]` | `src/app/product/[id]/page.tsx` → `src/components/product-purchase.tsx` | Server page; dynamic. Purchase is client. | `generateMetadata` and page each call `api.product(id)`; page also `api.productReviews(id, {limit:8})`, `api.categories()`, related `api.products({page:1,pageSize:12,categoryId})`. Client `ProductPurchase` additionally fetches `api.wishlist()` when authenticated. |
| `/store/[id]` | `src/app/store/[id]/page.tsx` → `src/components/follow-button.tsx` | Server page; dynamic. Follow button is client. | `generateMetadata` and page each call `api.store(id)`; page also `api.products({page, pageSize:20, sellerId: store.sellerId})`. `FollowButton` fetches `followState(storeId)` when authenticated. |
| `/cart` | `src/app/cart/page.tsx` → `src/app/cart/cart-view.tsx` | Server wrapper + client view inside `AuthGate gate="quick"`; static shell `revalidate: false`. | `api.cart(deliveryMethod, appliedVoucher)` on mount and whenever `deliveryMethod` or `appliedVoucher` changes; mutations return the whole priced cart. |
| `/checkout` | `src/app/checkout/page.tsx` → `src/app/checkout/checkout-view.tsx` | Server wrapper + client view inside `AuthGate gate="quick"`; static shell. | Initial `Promise.allSettled([api.cart(), api.addresses(), api.paymentMethods(), api.eligibleVouchers()])`; then `api.checkoutPreview({deliveryMethod, voucherCode})` whenever ready and those inputs change; `api.createOrder(...)` on submit; optional `api.createAddress(...)`. |
| `/login`, `/register`, `/forgot-password`, `/reset-password` | `page.tsx` + `*-form.tsx` | Server shells with client forms; static shells in manifest. | `login`, `register`, `requestPasswordReset`, `confirmPasswordReset` via `getBrowserApi()`. |
| `/settings` | `src/app/settings/page.tsx` | Client page; static shell. | No API call; uses `useArea()` and `useLanguage()`. |
| `/account` | `src/app/account/layout.tsx` + `src/app/account/page.tsx` | Server layout with `AuthGate` + `AccountNav`; client overview. | `Promise.allSettled([orders(), wishlist(), addresses(), unreadNotificationCount(), recentlyViewed(8)])`; listens to `bazar:notification-sync` for unread count. |
| `/account/orders` | `src/app/account/orders/page.tsx` | Client. | `api.orders()`. |
| `/account/orders/[id]` | `page.tsx` + `order-detail.tsx` | Server wrapper + client detail. | `api.order(id)` once on mount. |
| `/account/wishlist` | `src/app/account/wishlist/page.tsx` | Client. | `api.wishlist()`; `removeWishlistItem` returns updated `{items}`. |
| `/account/following` | `src/app/account/following/page.tsx` | Client. | `api.followedStores()`; `unfollowStore` then local filter. |
| `/account/addresses` | `src/app/account/addresses/page.tsx` | Client. | `api.addresses()`; create/update then **refetch full list**; delete returns list; set-default maps locally. |
| `/account/notifications` | `src/app/account/notifications/page.tsx` | Client. | `api.notifications()`; mark read / mark all / delete; unread count refreshes; `registerPushDevice`. |
| `/account/reviews` | `src/app/account/reviews/page.tsx` | Client. | `api.myReviews()`; `deleteReview` then local filter. |
| `/account/profile` | `src/app/account/profile/page.tsx` | Client. | `updateProfile`, `changePassword`, `setInitialPassword`; logout via `useSession().logout`. |
| `/firebase-config.js` | `src/app/firebase-config.js/route.ts` | Route Handler, `dynamic = "force-dynamic"`, `Cache-Control: no-store`. | Generates FCM config JS from `NEXT_PUBLIC_FIREBASE_*`. |
| `/api/resolve-maps-coordinates` | `src/app/api/resolve-maps-coordinates/route.ts` | Route Handler, `Cache-Control: no-store`. | Validates Google Maps short-link host whitelist, follows redirects (8 s timeout), extracts coordinates. |
| `/sitemap.xml` | `src/app/sitemap.ts` | Metadata route, `export const revalidate = 3600`; **manifest shows revalidate 60**. | `api.categories()` + up to 10 pages × 48 products. |
| `/robots.txt` | `src/app/robots.ts` | Metadata route. | No API calls. |
| not-found | `src/app/not-found.tsx` | Server. | — |

No `loading.tsx`, `error.tsx`, or route-level `global-error.tsx` exists under `src/app` [Verified]; the manifest's `/_global-error` is Next's built-in default. Failure handling is therefore per-component, and a render-time exception in a server page is handled by Next's default error page [Inferred].

### 2.3 API layer architecture

```
Server Components / Route Handlers
  └── new BazarApi(createServerClient())        token = null, fetch options include next.revalidate
        └── ApiClient.request<T>()              envelope parsing, 15 s AbortController, typed ApiError

Client Components / Providers
  └── getBrowserApi() → singleton BazarApi(getBrowserClient())
        └── ApiClient with module-level token (set by SessionProvider from localStorage "bazar.auth.token")
              └── ApiClient.request<T>()        same parsing/timeout; 401 → onUnauthorized() → clearSession()
```

- `src/lib/api/client.ts`: `ApiClient`, `ApiError`, `ApiErrorCode`, `ApiEnvelope<T>`, `RequestOptions`, `buildQuery`, `createServerClient`, `getBrowserClient`, `onUnauthorized`, `notifyUnauthorized`.
- `src/lib/api/bazar-api.ts`: `BazarApi` class wrapping every endpoint (method list in Section 8). `REVALIDATE = { revalidate: catalogRevalidateSeconds }` is passed on public catalogue reads; `summary()` uses 300 s; payment/delivery meta use 3600 s. `serverApi` is exported but not used by pages (pages instantiate their own tokenless client); `getBrowserApi()` lazily creates the browser singleton.
- `src/lib/types.ts`: hand-written DTO interfaces; no runtime validation of response shapes (the only runtime check is that `data` is non-empty/defined in the envelope; empty `data` becomes `malformed_response`).

### 2.4 State architecture at a glance

| Concern | Owner | Persistence | Notes |
| --- | --- | --- | --- |
| Auth token / user | `SessionProvider` | `localStorage["bazar.auth.token"]`; user only in memory | User re-verified with `/auth/me` on every hard load. |
| Selected area + area list | `AreaProvider` | `localStorage["bazar.area-shopping.v1"]` | Area list fetched on mount and on every selector open. |
| Language | `LanguageProvider` | `localStorage["bazar.language.v1"]` | Defaults to `bn` on first render to match SSR, then hydrates. |
| Quick-account dialog + GPS | `QuickAccountProvider` + `src/lib/geocode.ts` | `localStorage["bazar.cached_gps.v1"]` + module memory | GPS prefetch starts on provider mount. |
| Quick view, mini cart, one-click order | `QuickCommerceProvider` | Guest cart in `localStorage["bazar.guest_cart.v1"]`; authenticated cart in memory (`remoteLines`) and server | Success overlay then `router.push("/")`. |
| Analytics identity/queue | `src/lib/analytics.ts` module singletons | `localStorage` visitor id; `sessionStorage` session/source | Queue is in memory only. |
| Push token | `src/lib/firebase-messaging.ts` | `localStorage["bazar.push.token"]` | Registered with backend when permission is granted. |
| Page data | Per-page `useState`/`useEffect` | None | Refetched on every mount/navigation. |

### 2.5 Request lifecycle (`ApiClient.request`) [Verified]

1. `buildQuery` serializes defined query values; URL is `${apiBaseUrl}${path}${query}` (browser) or the same with server env base (server).
2. `AbortController` is created and a 15,000 ms timer aborts it. If a caller passes `options.signal`, both signals are merged via `AbortSignal.any` (or equivalent listener wiring as implemented in `client.ts`).
3. Headers: `Accept: application/json`, `Content-Type: application/json` when a body is present, and `Authorization: Bearer <token>` when a token is set on that client.
4. `fetch` init includes `next: { revalidate }` when `revalidate` is provided (only server-side public calls pass it; browsers ignore unknown `next` init properties [Inferred]).
5. Response JSON is parsed as `ApiEnvelope<T>`. A non-OK HTTP status or `ok: false` produces `ApiError` with `status`, `code`, `message`, `field`, `fields`, `requestId`, and getters `isUnauthorized`, `isRetryable` (`network_error`, `timeout`, `503`, `429`). HTTP 401 calls `notifyUnauthorized()`, which invokes the single listener registered by `SessionProvider`.
6. Missing/empty `data` on a successful envelope is converted to `malformed_response`.
7. **No retry logic exists anywhere** — `isRetryable` is never consumed. **No caller passes an `AbortSignal`**; cancellation is done with `active`/`cancelled` booleans after the promise settles, so in-flight requests still complete on the network [Verified by grep and code reading].

---

## 3. Important Directory and File Map

```
Bazar-web/
├─ package.json                       scripts: dev/build/start/lint; no tests
├─ next.config.ts                     strict mode, Turbopack Tailwind rule, image remotePatterns, allowedDevOrigins
├─ tsconfig.json                      strict, "@/*" → "./src/*"
├─ eslint.config.mjs
├─ .env.local                         NEXT_PUBLIC_API_BASE_URL + Firebase web config (names only in this report)
├─ README.md / AGENTS.md / PROJECT_HEALTH_REPORT.md   docs (PROJECT_HEALTH_REPORT predates current versions)
├─ public/
│  └─ firebase-messaging-sw.js        FCM background message handler; no fetch/cache handlers
└─ src/
   ├─ app/
   │  ├─ layout.tsx                    metadata, fonts, provider nesting, Header/Footer
   │  ├─ page.tsx                      home server page → HomeAreaShopping
   │  ├─ globals.css                   Tailwind v4 entry + custom keyframes (e.g. bazarShrinkBar)
   │  ├─ not-found.tsx
   │  ├─ robots.ts / sitemap.ts
   │  ├─ firebase-config.js/route.ts   dynamic no-store Firebase config script
   │  ├─ api/resolve-maps-coordinates/route.ts   Google Maps link → lat/lng resolver
   │  ├─ catalogue/page.tsx            server search/category/pagination listing
   │  ├─ categories/page.tsx           server category grid
   │  ├─ category/[id]/page.tsx        server category listing
   │  ├─ product/[id]/page.tsx         server product detail + JSON-LD
   │  ├─ store/[id]/page.tsx           server store page
   │  ├─ cart/{page.tsx,cart-view.tsx}
   │  ├─ checkout/{page.tsx,checkout-view.tsx}
   │  ├─ login|register|forgot-password|reset-password/{page.tsx,*-form.tsx}
   │  ├─ settings/page.tsx
   │  └─ account/
   │     ├─ layout.tsx                 AuthGate + AccountNav
   │     ├─ page.tsx                   overview counts + recently viewed
   │     ├─ orders/{page.tsx,[id]/{page.tsx,order-detail.tsx}}
   │     ├─ wishlist/page.tsx
   │     ├─ following/page.tsx
   │     ├─ addresses/page.tsx
   │     ├─ notifications/page.tsx
   │     ├─ reviews/page.tsx
   │     └─ profile/page.tsx
   ├─ components/
   │  ├─ session-provider.tsx          auth state, token storage, /auth/me, push device registration
   │  ├─ area-provider.tsx             area hydration, area list, selector modal, discovery, GPS match
   │  ├─ language-provider.tsx         bn/en dictionaries, localStorage, document lang
   │  ├─ quick-account.tsx             QuickAccountProvider/Form/Dialog; phone + optional GPS address
   │  ├─ quick-commerce.tsx            guest cart, mini cart, quick view, one-click order, overlays
   │  ├─ header.tsx                    search form, area button, unread badge, cart button, menus
   │  ├─ footer.tsx                    links (contains /help links with no route)
   │  ├─ auth-gate.tsx                 login redirect gate / inline quick-account gate
   │  ├─ auth-shell.tsx                auth page layout
   │  ├─ account-nav.tsx               account sidebar links + sign out
   │  ├─ home-area-shopping.tsx        area-filtered sequential product paging
   │  ├─ product-card.tsx              button → openQuickView; ProductGrid
   │  ├─ product-purchase.tsx          variant/qty/wishlist/add-to-cart/buy-now on product detail
   │  ├─ product-gallery.tsx           image gallery
   │  ├─ follow-button.tsx             store follow toggle
   │  ├─ review-list.tsx               public review display
   │  ├─ analytics-tracker.tsx         page_view/category_view/listing events
   │  ├─ push-message-bridge.tsx       foreground FCM message → notification refresh + browser Notification
   │  ├─ safe-image.tsx                plain <img> with fallback
   │  ├─ category-icon.tsx             keyword→icon mapping
   │  └─ ui.tsx                        shared primitives (Alert, EmptyState, Spinner, etc.)
   └─ lib/
      ├─ api/client.ts                 ApiClient, ApiError, envelope, token, timeout, onUnauthorized
      ├─ api/bazar-api.ts              BazarApi endpoint methods
      ├─ config.ts                     apiBaseUrl, siteUrl, timeouts, revalidate constants
      ├─ types.ts                      DTO/type definitions
      ├─ format.ts                     money/date/relative formatting
      ├─ labels.ts                     order/payment status labels and tones
      ├─ seo.ts                        absoluteUrl, product/breadcrumb JSON-LD
      ├─ analytics.ts                  batching, session/visitor ids, product view timing
      ├─ firebase-messaging.ts         FCM token retrieval, foreground onMessage
      ├─ geocode.ts                    GPS cache, Nominatim reverse geocode, maps-link resolve
      └─ shared/
         ├─ money.ts / pricing.ts / delivery.ts / catalog-rules.ts / order-status.ts / types.ts
         └─ (pure TypeScript ports of mobile pricing/stock/status rules)
```

**Backend files most relevant to this integration** [Verified]:

| Backend file | Relevance |
| --- | --- |
| `backend/src/app.js` | CORS, global `Cache-Control: no-store`, route mounting, error/not-found handlers. |
| `backend/src/routes/*.route.js` | Route definitions for auth/user, catalog, category, meta, cart, order, checkout, address, voucher, notification, wishlist, follow, review, recently-viewed, analytics, public, health, seller. |
| `backend/src/controllers/catalog.controller.js` | `listProducts`, `getProduct`, `getStore`, `getSummary`, `getAreas`. |
| `backend/src/services/catalog.query.service.js` | Query parsing, in-memory product filtering/sorting, area tiering, DTO assembly, store and summary queries. |
| `backend/src/services/cart.service.js` | `cartView`, `getCartView`, add/update/remove/clear/selection, issue construction. |
| `backend/src/services/cart-pricing.service.js` | Live group/price/total recomputation. |
| `backend/src/services/order.service.js` | `previewCheckout`, `listOrders`, `getOrderForCustomer`, `createOrder`/`placeOrder` (idempotency, stock decrement, compensation), `cancelOrder`, `advanceSellerOrder`, DTO builders. |
| `backend/src/services/address.service.js` | Address validation (GPS coordinates bypass division/district/addressLine requirement), default-address rules. |
| `backend/src/services/notification.service.js` | Notification listing (limit/unread), unread count, dedupe by `eventKey`, push delivery. |
| `backend/src/services/catalog.service.js`, `seller.service.js` | Seller-side catalog/store DTOs (public store DTO includes timestamps and follower count). |
| `backend/src/repositories/product.repository.js` | `toProductDto` (line ~108) — includes `costPrice`, timestamps, variants. |
| `backend/src/core/areas.js` | Area normalization/slug rules mirrored by `area-provider.tsx`. |
| `backend/src/models/*.js` | Mongoose schemas; timestamps enabled on the inspected entities. |

---

## 4. Existing State Management

### 4.1 `SessionProvider` — `src/components/session-provider.tsx`

[Verified]

- State: `status: "loading" | "authenticated" | "anonymous"`, `user: ApiUser | null`.
- Creates a `BazarApi` over the shared browser client and **synchronously seeds the client token from `localStorage["bazar.auth.token"]` during the state initializer** (`readStoredToken()` inside `useState`).
- On mount (effect), if a token exists it calls `api.me()` with an `active` flag; success sets user/authenticated, any failure calls `clearSession()`. Without a token it sets anonymous. Consequently, **every hard page load for a returning customer renders in `loading` state until `/api/v1/auth/me` resolves**, and the user object is never persisted for instant display.
- `adoptSession(result: AuthResult)` sets the client token, writes `localStorage`, sets user and authenticated. `AuthResult` is `{ user, token, expiresAt }` (`src/lib/types.ts`).
- `quickAccount(phone)` calls `api.quickAccount({ phone })`, adopts the session, returns the user.
- Registers a single `onUnauthorized(() => clearSession())` listener; any 401 from any request logs the client out locally.
- Push registration effect: when authenticated with a user, calls `getGrantedBrowserPushToken()`; if a token is available, `api.registerPushDevice(token)`. It does not request permission here; permission is requested explicitly on the notifications page.
- `logout(everywhere)`: unregisters the current push token/devices, calls `api.logout()` or `api.logoutEverywhere()`, then `clearSession()`. `clearSession` removes only `bazar.auth.token`; it does **not** clear cart, wishlist, analytics, GPS, or any other cached data (no other caches exist today).
- Context value: `{ status, user, adoptSession, quickAccount, setUser, refresh, logout }`.

### 4.2 `AreaProvider` — `src/components/area-provider.tsx`

[Verified]

- Storage key: `bazar.area-shopping.v1`; stored record is `{ name, slug, pendingDiscovery? }` (canonicalized via `cleanAreaName` NFC/trim/collapsed spaces and `areaSlug`).
- Mount effect: reads saved area (deferred state update), and if `pendingDiscovery` is true calls `api.discoverArea(saved.name)` then rewrites the record with `pendingDiscovery: false`. It **always** calls `api.areas()` (shape `{ areas: { name, slug }[] }`), updates the list, and if the saved slug matches a canonical area, replaces the saved name with the canonical name.
- `selectKnownArea(area)`: writes storage, sets `area`, closes selector.
- `submitTypedArea(name)`: if a known area matches by normalized name/slug, selects it; otherwise calls `api.discoverArea(name)`; on success saves the ref with `pendingDiscovery: false`; on failure still saves the ref with `pendingDiscovery: true` so it retries next launch.
- `openSelector()`: opens modal **and refetches `api.areas()`**. `closeSelector()` only works if an area exists.
- `mustSelect = hydrated && (!area || selectorOpen)` → `AreaSelectorModal canClose={Boolean(area)}` is rendered by the provider and blocks the app. First-time visitors cannot use any page until they choose or type an area.
- Modal behavior: suggestions via `suggestAreas`, custom typed area confirmation, GPS "Use my location" via `detectAddress()` + `matchAreaTokens` (matches area/district/division tokens against canonical areas; unmatched suggestion requires confirmation), busy guards on buttons.
- Changing area has **no invalidation side effects** other than context subscribers re-rendering. Only `HomeAreaShopping` consumes `useArea()` for product fetching; server pages do not receive the area. Analytics reads the area slug directly from the same storage key (`areaSlugFromStorage` in `analytics.ts`).

### 4.3 `LanguageProvider` — `src/components/language-provider.tsx`

[Verified]

- Storage key `bazar.language.v1`, values `"bn" | "en"`, default state `"bn"` on every first render (to match SSR output), then an effect reads storage and updates. Sets `document.documentElement.lang` in an effect and persists on `setLanguage`.
- Translation dictionary `TRANSLATIONS` with `t(key)` falling back to Bangla. Root layout hard-codes `<html lang="en">` until hydration updates it.

### 4.4 `QuickAccountProvider` / `QuickAccountForm` — `src/components/quick-account.tsx`

[Verified]

- Provider state: current `request` (or null) for the modal; `present(request)` opens it; `onAuthenticated`/`onDismiss` callbacks are invoked after closing.
- On mount the provider calls `prefetchLocation()` (browser geolocation + Nominatim reverse geocode), priming `bazar.cached_gps.v1` and module memory.
- Form flow: phone validation (`/^[0-9+\-\s]{6,20}$/`), optional location:
  - "Continue with my current location" → `submit(true)`: uses `getCachedLocation()`; if none cached, switches to a fallback panel instead of requesting geolocation on demand (prefetch is expected to have populated it).
  - Fallback panel: "Open Google Maps" link, coordinate input (manual lat/lng or Google Maps URL; URL resolved via `resolveMapsCoordinates` → `/api/resolve-maps-coordinates`), "Confirm".
  - "Continue without location" → `submit(false)`.
  - `submit` calls `quickAccount(trimmedPhone)` (server creates/resumes an account and returns a session), and if a location suggestion with a saveable address exists, fires `createAddress({ label: "Current location", recipientName: user.name, phone, division, district, area, addressLine, isDefault: true, latitude?, longitude? })` **without awaiting it** (`.catch(() => undefined)`), then calls `onSuccess?.()`.
- Because the address save is fire-and-forget, an `onSuccess` callback that immediately fetches addresses (e.g., one-click order) can race with address creation [Verified code order; impact inferred].

### 4.5 `QuickCommerceProvider` — `src/components/quick-commerce.tsx`

[Verified]

- Storage key `bazar.guest_cart.v1`; guest line shape `{ id: "guest_<productId>_<variantId|base>", name, image, unitPrice, quantity }`.
- State: `quickViewProduct`, `miniCartOpen`, `remoteLines` (authenticated cart lines derived from `PricedCart.groups[].items`), `guestLines`, `cartBouncing`, `justAddedId`, `placingOrder`, `loadingStepIndex`, `orderError`, `orderSuccessVisible`.
- `openQuickView(product)` opens the modal and pushes a history entry (`window.history.pushState`); `popstate` listener closes modals so the browser Back button closes them. The same pattern is used for the mini cart.
- Authenticated cart lifecycle:
  - On mount when `authenticated` becomes true: `api.cart()` once, replacing `remoteLines`.
  - `openMiniCart()`: if authenticated calls `refreshRemoteCart()` (a fresh `GET /cart`); otherwise re-reads guest cart from storage.
  - `addProductToCart(product)`: picks `variantId = product.hasVariants && product.variants.length ? product.variants[0].id : undefined` — **always the first variant**, with no variant picker in quick view; authenticated → `api.addCartItem({productId, quantity:1, variantId})` and replace `remoteLines` from the response; guest → mutate local guest cart (`unitPrice` from `effectivePrice(product)`), persist and update state.
  - `updateLineQuantity(line, nextQty)`: authenticated → `removeCartItem(line.id)` if `nextQty <= 0`, else `patchCartItem(line.id, { quantity: nextQty })`; replace `remoteLines` from response; errors are swallowed. Guest → local mutation and persist.
- One-click ordering:
  - `buyNowProduct(product)`: if authenticated and user present → `executeOneClickOrder({ target: { kind: "product", product }, userName, phone })`; else `promptGuestQuickAccount(target)` which calls `presentQuickAccount({ onAuthenticated: async () => { user = userRef.current ?? await api.me(); executeOneClickOrder({ target, userName, phone }) } })`.
  - `buyNowMiniCart()`: target `{ kind: "cart", guestSnapshot: authenticated ? [] : readGuestCart() }`.
  - `executeOneClickOrder({ target, userName, phone })`: sets `placingOrder`, cycling translated loading steps every 600 ms. If target is a product → `api.addCartItem({productId, quantity:1, variantId:firstVariant})`. If target is a guest cart snapshot → adds each guest line via `api.addCartItem`, then clears the guest cart. Then `api.addresses()`, picks the default or first address, else `buildOrderAddress({cached, areaName, userName, phone})` (label `"1-Click Delivery"`, address line from GPS or `"<area> Village Delivery"`, division/district fallback from area/`"Bangladesh"`, phone fallback `"01700000000"`), then `api.createOrder({ address, paymentMethod: "cod" })` (no `deliveryMethod`, no `voucherCode`, no idempotency key), then `refreshRemoteCart(true)`, then `triggerOrderSuccess()`.
  - **Behavioral consequence [Verified]:** for an authenticated user, "Buy Now" on a product first adds 1 unit to the server cart and then creates an order from the **entire currently selected cart** (the backend orders selected lines), not only the chosen product. For a guest, the snapshot contains only guest-cart lines plus the chosen product. This is a business-logic hazard to resolve before adding optimistic or cached order flows.
  - `triggerOrderSuccess()`: hides placing overlay, closes modals, shows a success overlay; after `SUCCESS_DURATION_MS = 1000` hides it and, if `pathname !== "/"`, calls `router.push("/")`.
  - Error path: sets `orderError` and clears `placingOrder`; the quick-view/mini-cart shows the error message. There is no automatic retry.
- Exposed context: `{ cartCount, cartBouncing, openQuickView, closeQuickView, openMiniCart, closeMiniCart, addProductToCart, buyNowProduct, buyNowMiniCart }`. `cartCount` is the sum of quantities in `remoteLines` or `guestLines`.

### 4.6 Per-page state inventory (representative)

[Verified]

| Component | Local state | Fetch/refresh triggers | Notes |
| --- | --- | --- | --- |
| `HomeAreaShopping` | `products`, `loading` | Effect on `[hydrated, area]`; sequential page loop | No abort; old `products` retained in state until replaced, but loading text is rendered while `loading`. |
| `CataloguePage` (server) | none | Server render on URL change | Search/category/page are URL-driven full navigations. |
| `ProductPurchase` | `selection`, `quantity`, `busy`, `error`, `saved`, `notice` | Mount; wishlist effect on `[api, product.id, status]` | No cross-component wishlist sync. |
| `FollowButton` | `followState`, `busy` | Mount when authenticated; toggle | Errors silently ignored. |
| `CartView` | `cart`, `deliveryMethod`, `voucherInput`, `appliedVoucher`, `loading`, `busy`, `error` | Effect on `[api, deliveryMethod, appliedVoucher]`; mutation responses | Mutations replace whole `cart`. |
| `CheckoutView` | `cart`, `addresses`, `payments`, `paymentNote`, `vouchers`, `preview`, `useForm`, `selectedAddressId`, `form`, `deliveryMethod`, `paymentMethod`, `voucherCode`, modal/ready/busy/locating/error/locationNote | Initial `Promise.allSettled`; preview effect on `[api, ready, deliveryMethod, voucherCode]`; submit | Saved addresses are not refetched after an order or after `createAddress`. |
| `OrderDetail` | `data`, `error` | Effect on `[api, id]` once | No polling/refresh on push. |
| `AccountOverview` | counts + recent items | Mount `Promise.allSettled`; notification sync event | Counts can go stale while navigating client-side. |
| `NotificationsPage` | `items`, `error`, `busy`, push message | Mount; local optimistic updates; event listener | Event payload shapes inconsistent (below). |
| `AddressesPage` | `addresses`, `editing`, `form`, `error` | Mount; full refetch after create/update | Delete/set-default update locally from responses. |
| `ProfilePage` | `profile`, `passwords`, success/error | Save actions | `setUser(result.user)` after profile update. |

### 4.7 Cross-component events and module singletons

- **`bazar:notification-sync` window event** [Verified]:
  - `Header` listens and reads `detail.unreadCount`.
  - `AccountOverview` listens and reads `detail.unreadCount`.
  - `NotificationsPage` listens and reads `detail.notifications`.
  - `NotificationsPage` dispatches `{ notifications, unreadCount }` after its initial fetch; after mark-read and delete it dispatches only `{ unreadCount }`; after mark-all it dispatches `{ unreadCount: 0 }`.
  - `PushMessageBridge` dispatches the full `notifications()` result when a foreground FCM message arrives for a logged-in user.
  - Net effect: the event is both a "full list" and "count-only" channel, relying on listeners ignoring missing fields. It works for the current listeners only because each guards on the field it needs, but it is fragile for a future cache layer.
- **Module-level singletons** [Verified]:
  - `src/lib/analytics.ts`: visitor id memory cache, queue array, timers, active product-view clocks.
  - `src/lib/geocode.ts`: `cachedLocationSuggestion`, `permissionDenied`, `prefetchStarted`.
  - `src/lib/api/client.ts`: `browserClient` and its token.
  - `src/lib/api/bazar-api.ts`: lazy `browserApi` singleton and unused `serverApi`.
- **No BroadcastChannel / `storage` event listener** exists; tabs do not synchronize logout, area change, cart, or notifications [Verified].

### 4.8 State duplication and consistency risks

| Data | Copies | Risk |
| --- | --- | --- |
| Cart | Server; `QuickCommerceProvider.remoteLines`; `CartView.cart`; `CheckoutView.cart`; guest `localStorage` | A mutation on one screen is invisible to another mounted screen until remount/refetch; the header badge can lag the cart page. Guest cart persists across login/logout (not merged/cleared on regular auth). |
| Unread count | Header state; account overview state; notifications page list-derived state | Independent fetches; only event-driven sync after initial notifications fetch. |
| Wishlist saved flag | `ProductPurchase.saved`; wishlist page list | Toggling elsewhere does not update an open product page. |
| Area | `AreaProvider` state + `localStorage`; server pages unaware | Only home refetches on area change; catalogue/product/store/cart remain scoped to whatever they fetched. |
| User | `SessionProvider.user`; `ProfilePage.profile` initialized from user | Profile page edits are local until saved; header/user card updates via `setUser`. |

---

## 5. Existing Data-Fetching Architecture

### 5.1 `ApiClient` — `src/lib/api/client.ts`

[Verified]

- Exports: `ApiError`, `ApiErrorCode`, `ApiEnvelope<T>`, `RequestOptions`, `buildQuery`, `ApiClient`, `onUnauthorized`, `createServerClient`, `getBrowserClient`.
- `RequestOptions`: `method`, `body`, `query`, `authenticated`, `signal`, `revalidate`.
- Token handling: module-level `token` per client instance; `setToken/getToken/hasToken`. The server client never gets a token; the browser client gets it from `SessionProvider`.
- Timeout: 15 s `AbortController`, merged with an optional caller signal; on timeout the error code is `timeout` (`isRetryable === true`).
- Envelope handling: expects `{ ok, data?, error?, meta? }`; non-2xx or `ok: false` throws `ApiError`; 401 triggers `notifyUnauthorized()` before throwing; `error.fields` supports field-level validation display (used by forms via `fieldError` / `ApiError.message`).
- `createServerClient()` returns a client with no token; `getBrowserClient()` returns the browser singleton (token set by `SessionProvider`).
- Comment in the file explicitly documents the deliberate absence of retries and fallback data sources.

### 5.2 `BazarApi` — `src/lib/api/bazar-api.ts`

[Verified method inventory; endpoints cross-checked against backend routes]

| `BazarApi` method | HTTP call | Revalidate option | Actual callers observed in `src` |
| --- | --- | --- | --- |
| `health()` | `GET /health` | none | None |
| `paymentMethods()` | `GET /meta/payment-methods` | 3600 | `CheckoutView` |
| `deliveryMethods()` | `GET /meta/delivery-methods` | 3600 | None (delivery methods are hard-coded in `src/lib/shared/delivery.ts` and UI) |
| `register`, `login`, `quickAccount` | `POST /auth/register`, `/auth/login`, `/auth/quick-account` | none | Auth forms / `SessionProvider.quickAccount` |
| `me()` | `GET /auth/me` | none | `SessionProvider` (mount/refresh), one-click flow fallback |
| `updateProfile`, `changePassword`, `setInitialPassword` | `PATCH /auth/me`, `POST /auth/me/password`, `POST /auth/me/password/initial` | none | `ProfilePage` |
| `logout`, `logoutEverywhere` | `POST /auth/logout`, `/auth/logout-all` | none | `SessionProvider.logout` |
| `requestPasswordReset`, `confirmPasswordReset` | `POST /auth/password-reset/request`, `/confirm` | none | Forgot/reset forms |
| `categories()` | `GET /catalog/categories` → `{categories: Category[]}` | 60 | Server pages: home? no; categories, catalogue, category, product (related), sitemap |
| `areas()` | `GET /catalog/areas` → `{areas: {name, slug}[]}` | 60 (set on method) | `AreaProvider` (mount + every selector open) |
| `discoverArea(name)` | `POST /catalog/areas/discover` | none | `AreaProvider` |
| `products(query)` | `GET /catalog/products` | 60 | Home server page, `HomeAreaShopping` loop, catalogue, category, product related, store page, sitemap |
| `product(id)` | `GET /catalog/products/:id` | 60 | Product page (`loadProduct` twice: metadata + page) |
| `store(sellerOrStoreId)` | `GET /catalog/stores/:id` | 60 | Store page (`loadStore` twice: metadata + page) |
| `summary()` | `GET /catalog/summary` | 300 | None |
| `productReviews(id, {limit, offset})` | `GET /catalog/products/:id/reviews` | 60 | Product page (limit 8) |
| `cart(deliveryMethod?, voucher?)` | `GET /cart` | none | `QuickCommerceProvider`, `CartView`, `CheckoutView` |
| `addCartItem`, `patchCartItem`, `removeCartItem`, `clearCart`, `selectCartLines` | `POST /cart/items`, `PATCH /cart/items/:id`, `DELETE /cart/items/:id`, `DELETE /cart/items`, `PATCH /cart/select` | none | `QuickCommerceProvider`, `CartView`, one-click order (clearCart not observed in callers) |
| `eligibleVouchers()` | `GET /vouchers/eligible` | none | `CheckoutView` |
| `registerPushDevice`, `unregisterPushDevice`, `unregisterPushToken` | `POST /notifications/devices`, `/devices/unregister` | none | `SessionProvider` (registration), logout |
| `notifications({limit?, unread?})` | `GET /notifications` | none | Notifications page, `PushMessageBridge` |
| `unreadNotificationCount()` | `GET /notifications/unread-count` | none | Header, account overview, notifications page |
| `markNotificationRead`, `markAllNotificationsRead`, `deleteNotification` | `PATCH /notifications/:id/read`, `POST /notifications/read-all`, `DELETE /notifications/:id` | none | Notifications page |
| `wishlist()` | `GET /wishlist` | none | Account overview, wishlist page, `ProductPurchase` |
| `addWishlistItem`, `removeWishlistItem` | `POST /wishlist/items`, `DELETE /wishlist/items/:productId` | none | `ProductPurchase`, wishlist page (remove) |
| `followedStores()` | `GET /me/follows` | none | Following page |
| `followStore`, `unfollowStore`, `followState` | `POST/DELETE/GET /stores/:id/follow` | none | `FollowButton`, following page |
| `myReviews`, `createReview`, `deleteReview` | `GET /reviews/mine`, `POST /reviews`, `DELETE /reviews/:id` | none | Reviews page (`createReview` unused) |
| `recentlyViewed(limit?)` | `GET /recently-viewed` | none | Account overview (limit 8) |
| `recordView(productId)` | `POST /recently-viewed` | none | None in web |
| `createOrder(input)` | `POST /orders` | none | `CheckoutView`, `QuickCommerceProvider.executeOneClickOrder` |
| `orders()`, `order(id)` | `GET /orders`, `GET /orders/:id` | none | Account overview/orders list; order detail |
| `checkoutPreview(input)` | `POST /checkout/preview` | none | `CheckoutView` |
| `addresses()`, `createAddress`, `updateAddress`, `deleteAddress`, `setDefaultAddress` | `GET/POST /addresses`, `PATCH/DELETE /addresses/:id`, `POST /addresses/:id/default` | none | `CheckoutView`, addresses page, `QuickAccountForm`, one-click order |

Methods with **no callers** in the web source: `health`, `deliveryMethods`, `summary`, `clearCart`, `createReview`, `recordView`, `serverApi` export. They are available but not part of current UI flows.

### 5.3 Where fetches live

- **Server Components**: `src/app/page.tsx`, `categories/page.tsx`, `catalogue/page.tsx`, `category/[id]/page.tsx`, `product/[id]/page.tsx`, `store/[id]/page.tsx`, `sitemap.ts`. Each creates a fresh tokenless `BazarApi(createServerClient())`; no request-scoped dedupe beyond Next's fetch memoization (which only applies to identical GET fetches in the same render pass and does not help when the backend is not cacheable) [Inferred].
- **Client providers/components**: `SessionProvider`, `AreaProvider`, `QuickAccountProvider` (via form), `QuickCommerceProvider`, `Header`, `ProductPurchase`, `FollowButton`, `AnalyticsTracker` (events), `PushMessageBridge`.
- **Client pages/views**: `CartView`, `CheckoutView`, `AccountOverview`, `OrdersPage`, `OrderDetail`, `WishlistPage`, `FollowingPage`, `AddressesPage`, `NotificationsPage`, `ReviewsPage`, `ProfilePage`.
- **Route handlers**: `/firebase-config.js` and `/api/resolve-maps-coordinates` do not call the Bazar API.

### 5.4 Cancellation and concurrency

- No `AbortSignal` is passed by any caller [Verified by grep/read]. Timeouts abort at 15 s.
- Several effects use a local `active`/`cancelled` boolean to ignore late results (`SessionProvider` mount `me`, `CartView` effect, `QuickAccount` prefetch, etc.). This prevents state updates after unmount but does not cancel network work or prevent races between successive effects.
- **Home area race** [Verified logic]: rapid area changes start overlapping page loops; both loops share no generation token, so a slower earlier loop can call `setProducts` after the newer one and show products for the wrong area. The cleanup sets `active = false`, which stops the old loop only at its next iteration boundary; already in-flight page requests still resolve. `loading` is set true at effect start and false in the old loop's `finally` as well, potentially hiding the loading state of the new loop early.
- **Cart race** [Inferred]: rapid quantity clicks on the cart page fire multiple `PATCH /cart/items/:id` requests; each response replaces the entire `cart` state, so the last response to arrive wins regardless of request order. There is no request sequencing or per-line pending state (only a global `busy` flag disables some buttons).
- **One-click duplicate risk** [Inferred]: buttons are covered by the placing overlay, but `executeOneClickOrder` itself has no re-entry guard; rapid double activation before re-render could send two order requests. Backend automatic idempotency fingerprint (45 s window, same payload) limits the effect for identical payloads; a different cart state between the two calls would not dedupe.

### 5.5 Error handling and loading states

- **Error typing**: `ApiError` carries `code`, `status`, `field`, `fields`, `requestId`; forms use messages directly. `isUnauthorized` triggers global logout; `isRetryable` is unused.
- **Server pages**: many calls use `.catch(() => fallback)`:
  - `src/app/page.tsx`: `api.products(...).catch(() => ({ items: [] }))`.
  - `categories/page.tsx`: categories catch.
  - `category/[id]/page.tsx`: `getCategory` catches both; page uses `Promise.allSettled`; if the category list is empty (including backend failure), `notFound()` is not triggered because the guard checks `categories.length > 0` — failure renders an empty category page rather than an error.
  - `product/[id]/page.tsx`: `api.product(id).catch(() => null)` → `notFound()`; reviews/categories/related via `Promise.allSettled`.
  - `store/[id]/page.tsx`: `api.store(id).catch(() => null)` → `notFound()`; products fetch not shown as error-handled in inspection (assumed direct await / may throw) [Unverified].
- **Client pages**: `Promise.allSettled` (account overview, checkout initial load, cart effect) with per-resource fallbacks; individual pages set an `error` string or silently ignore (wishlist toggle, follow toggle, mini-cart quantity update, notification mark-read catch).
- **Loading UI**:
  - `AuthGate`: full-card `Spinner` while `SessionProvider.status === "loading"`.
  - `CartView`: spinner only when `loading && !cart`; subsequent delivery/voucher refetches keep the old cart visible with no busy indicator (buttons use `busy` only for mutations).
  - `CheckoutView`: full spinner until `ready` (initial four requests settle); preview updates happen silently.
  - `OrderDetail`, wishlist, following, addresses, notifications, reviews, orders list: spinner until first result; error/empty states afterwards.
  - `HomeAreaShopping`: renders a loading paragraph whenever `!hydrated || !area || loading`; no skeleton.
  - `QuickCommerce`: placing overlay with animated steps; success overlay 1 s.
  - Navigation between server pages has no route-level `loading.tsx`; the browser keeps the old page until the server response completes (Next App Router default) [Inferred].
- **No offline handling**: no `navigator.onLine` checks, no offline banner, no queued mutations, no service-worker fallback page.

### 5.6 Retry mechanisms

- **None on the client** [Verified]. No exponential backoff, no automatic retry on `isRetryable` errors, no manual "Retry" buttons (users can re-click actions).
- Server-side duplicate protection exists only for order creation: `backend/src/services/order.service.js` `createOrder` accepts an `idempotencyKey` in the body or `Idempotency-Key` header; if absent it computes a fingerprint over the payload and selected cart lines, and replays an existing order created with the same fingerprint within `CHECKOUT_RETRY_WINDOW_MS = 45_000`. The web client sends neither body key nor header, so it relies entirely on the automatic fingerprint [Verified].

### 5.7 Existing caching in the fetch path

- Client: **none**. No TanStack Query/SWR; no in-memory response cache; no dedupe of concurrent identical requests; no `Cache-Control` handling; no ETag/conditional requests.
- Server: `next: { revalidate }` passed through `RequestOptions.revalidate` on public catalogue reads (60 s), `summary` (300 s), meta payment/delivery (3600 s). No `cache: "force-cache"`, no `"use cache"`, no `cacheTag`/`cacheLife`, no `unstable_cache`, no `revalidatePath`/`revalidateTag`, no `router.refresh()` [Verified by grep]. Per bundled Next 16 docs (`node_modules/next/dist/docs/app/api-reference/functions/fetch.md`), `fetch` is **not cached by default** ("auto no cache"); `cache: "force-cache"` is the opt-in, and `next.revalidate` only controls cache lifetime when caching is active. Therefore `next.revalidate` alone does not make dynamic server pages cache their backend calls [Inferred from docs; confirm with a runtime trace].
- Route-level: `src/app/sitemap.ts` exports `revalidate = 3600`; `firebase-config.js/route.ts` sets `dynamic = "force-dynamic"` and `Cache-Control: no-store`; `/api/resolve-maps-coordinates` sets `no-store`. In the inspected `.next/prerender-manifest.json`: `/` and `/categories` have `initialRevalidateSeconds: 60`; `/sitemap.xml` also shows `60` (not 3600); `/account*`, `/cart`, `/checkout`, `/settings`, auth shells have `initialRevalidateSeconds: false`; `dynamicRoutes` is empty [Verified artifact].
- Backend: `Cache-Control: no-store` globally on all responses, including public catalogue GETs [Verified]. No ETag/Last-Modified middleware observed [Verified]. Thus neither browsers nor intermediaries can cache API responses under current headers.

---

## 6. Existing Caching and Persistence Mechanisms

### 6.1 Requirement-by-requirement findings

| Mechanism | Status | Evidence and detail |
| --- | --- | --- |
| React Query / TanStack Query | **Absent** | Not in `package.json`; no imports. |
| SWR | **Absent** | Not in `package.json`; no imports. |
| Redux/Zustand or other global store | **Absent** | Only React Context + local state. |
| React Context / custom caching | **Context only, not a data cache** | `SessionProvider`, `AreaProvider`, `LanguageProvider`, `QuickAccountProvider`, `QuickCommerceProvider` hold live state. No TTL, no stale-while-revalidate, no dedupe. Module-level caches exist only for geocode (`cachedLocationSuggestion`) and analytics visitor id/timers. |
| `localStorage` | **Present** | Keys listed in 6.2. Token, area, language, guest cart, GPS, push token, analytics visitor. |
| `sessionStorage` | **Present** | `bazar.analytics.session.v1`, `bazar.analytics.source.v1` only. |
| IndexedDB | **Absent** | No `indexedDB` usage. |
| Cookies (web-set) | **Absent** | Web JS sets no cookies (`document.cookie` not used). Backend sets an `httpOnly` `accessToken` cookie on login/register/quick-account and accepts it as a fallback, but the web client sends `Authorization: Bearer` and does not set `credentials: "include"` on cross-origin fetches; it relies on the bearer token [Verified backend cookie + client headers; exact browser credential behavior inferred]. |
| Service workers | **Push only** | `public/firebase-messaging-sw.js` handles FCM background messages and notification clicks. No `fetch` handler, no precache, no runtime cache, no Background Sync. |
| Next.js caching/revalidation | **Partial, largely ineffective for data** | `next.revalidate` options as above; static prerender/ISR of `/`, `/categories`, `/sitemap.xml` at 60 s in the inspected build; dynamic pages uncached at fetch layer; `no-store` from backend. |
| Browser HTTP caching | **Disabled for API** | Backend sends `Cache-Control: no-store` on every response. Next static HTML/JS/CSS assets follow Next's asset headers (not audited in detail) [Unverified for static assets]. |
| Custom background sync | **Absent** | No periodic refresh, no polling, no focus/reconnect refetch, no offline queue. The closest behaviors are: `PushMessageBridge` refreshing notifications on a foreground FCM message and dispatching `bazar:notification-sync`; `QuickAccountProvider` prefetching GPS on mount; Next `<Link>` default prefetching of route payloads in production [Inferred standard Next behavior; not individually verified]. |
| `CacheStorage` / Cache API | **Absent** | No usage. |

### 6.2 Storage key registry [Verified]

| Key | Storage | Writer | Reader | Contents | Lifecycle / risk |
| --- | --- | --- | --- | --- | --- |
| `bazar.auth.token` | localStorage | `SessionProvider` (`adoptSession`, `clearSession`, logout) | `SessionProvider` initializer; client token | Opaque bearer token, ~64 hex chars server-side | Survives reloads; removed on logout or any 401. No expiry handling client-side (`expiresAt` from `AuthResult` is ignored). XSS-readable. |
| `bazar.area-shopping.v1` | localStorage | `AreaProvider` | `AreaProvider`; `analytics.areaSlugFromStorage` | `{ name, slug, pendingDiscovery? }` | Cleared only manually. Drives the blocking area modal and home product scope. |
| `bazar.language.v1` | localStorage | `LanguageProvider` | `LanguageProvider` | `"bn"` or `"en"` | Read after hydration; first paint always `bn`. |
| `bazar.guest_cart.v1` | localStorage | `QuickCommerceProvider` | `QuickCommerceProvider` | Array of guest lines `{id,name,image,unitPrice,quantity}` | Not merged/cleared on normal login; cleared only by the guest one-click cart path; reappears after logout. Prices are snapshots from the browser. |
| `bazar.cached_gps.v1` | localStorage | `src/lib/geocode.ts` (`setCachedLocation`) | `getCachedLocation` | `{ division, district, area, addressLine, latitude, longitude }` | Prefetched on every app load; overwritten after geolocation; cleared when permission is denied (`code === 1`). Can be stale indefinitely. |
| `bazar.push.token` | localStorage | `src/lib/firebase-messaging.ts` | `getGrantedBrowserPushToken` | FCM registration token | Not removed on logout (device unregister is attempted via API; local key remains). |
| `bazar.analytics.visitor.v1` | localStorage | `src/lib/analytics.ts` | analytics | Random visitor id | Long-lived; should not be cleared by cache eviction. |
| `bazar.analytics.session.v1` | sessionStorage | analytics | analytics | `{id, lastActiveAt}` (30-minute idle window) | Per-tab. |
| `bazar.analytics.source.v1` | sessionStorage | analytics | analytics | Acquisition source classification | Per-tab. |

### 6.3 Server-side data caching in the inspected build [Verified artifact, re-verify with fresh build]

- `GET /` and `GET /categories`: static prerender with `initialRevalidateSeconds: 60`. Both server pages fetch backend data at build/revalidation time; if the backend is unavailable, their `.catch` fallbacks can produce empty pages that are then served until revalidation.
- `GET /sitemap.xml`: manifest shows 60 s even though `sitemap.ts` exports `revalidate = 3600`; this is consistent with Next's rule that a lower `revalidate` on an individual `fetch` reduces the route's revalidate interval (the API's 60 s `REVALIDATE` is lower than 3600) [Inferred from Next docs; manifest value verified].
- `/catalogue`, `/category/[id]`, `/product/[id]`, `/store/[id]` are absent from the prerender manifest and therefore dynamic [Verified artifact; confirm fresh build]. Each request executes the server fetches described in Section 2.2 against the backend.
- `/cart`, `/checkout`, `/settings`, `/account*`, auth pages are static shells (`initialRevalidateSeconds: false`) that render client components; their data is fetched in the browser.

### 6.4 What already works vs. what is missing

**Works today**

- Token persistence and automatic session revalidation on hard load.
- Area and language preference persistence.
- Guest cart persistence in the mini cart across reloads (within the same browser).
- GPS cache avoids repeated geolocation/reverse-geocode within and across sessions.
- Analytics batching reduces event request count; `sendBeacon`/`keepalive` flushes on hide/unload.
- Push notifications for foreground (`onMessage`) and background (service worker) when permission is granted.
- Route-level ISR for `/` and `/categories` at 60 s.
- Server-side order idempotency window (automatic fingerprint).

**Missing**

- Any shared client query cache, request deduplication, retry/backoff, abortable requests, or stale-while-revalidate behavior.
- Server-side caching for dynamic catalogue/product/store/category requests; backend HTTP caching headers; ETags/versions.
- Offline support, persisted query cache, background refresh on focus/online, polling for orders/notifications.
- Cross-tab state synchronization and cache purge of private data on logout/user change.
- Unified invalidation after mutations (e.g., cart mutation does not refresh header/other mounted views; address creation in checkout does not refresh saved addresses).
- Push-driven refresh of order detail (push only refreshes notifications).
- Cache-aware error boundaries and retry affordances.

---

## 7. Customer Workflow Descriptions

Each workflow lists the verified steps, the network calls, state/storage effects, and failure behavior.

### 7.1 First-time customer visit

1. Browser requests `/`. Next serves the statically prerendered home shell (if within revalidate window) whose server-rendered HTML includes provider trees, Header/Footer, and `HomeAreaShopping` in its loading state (`!hydrated || !area || loading` → loading paragraph). The server's `initialProducts` fetch is passed as a prop but not displayed while loading [Verified].
2. On hydration: `SessionProvider` finds no token → sets anonymous. `LanguageProvider` reads storage (none) → stays `bn`. `AreaProvider` hydration effect runs; no saved area; calls `api.areas()` (`GET /catalog/areas`). `QuickAccountProvider` starts `prefetchLocation()` (geolocation prompt depending on browser policy + Nominatim reverse geocode if granted). `AnalyticsTracker` sends `page_view`/`product_listing_view` events through the batched queue. `PushMessageBridge` sets up the FCM onMessage listener if configured.
3. `mustSelect` becomes true once hydrated; the area modal blocks the page until the user picks a suggested area, types a custom one (known match → select; unknown → `POST /catalog/areas/discover`; failure stores `pendingDiscovery`), or uses "Use my location" (cached/detected suggestion matched against area tokens).
4. On selection, the area is saved to localStorage and `HomeAreaShopping`'s effect runs: sequential `GET /catalog/products?page=N&pageSize=60&area=<slug>` until `items.length >= total` or a page returns fewer than 60 items (hard cap 60 pages). While loading, the page shows the loading paragraph; on success it renders `ProductGrid`; on failure it sets an empty list and shows the empty state with "choose another area" [Verified].
5. Clicking a product card opens the quick-view modal (no navigation to `/product/[id]`). Adding to cart writes `bazar.guest_cart.v1` and updates the header badge/mini cart.

**Failure behavior:** area fetch failure leaves the list empty; custom area selection still works via discover or pending retry; home product fetch failure shows empty state (not an error message); no retry button.

### 7.2 Returning customer visit

1. Hard load of `/`: server shell as above; client hydration reads `bazar.auth.token` synchronously and sets it on the browser client. `SessionProvider.status` is `loading`; `GET /auth/me` runs. Header and any `AuthGate` show loading/sign-in affordances until it resolves; on failure the token is cleared.
2. `AreaProvider` reads the saved area immediately after mount; `mustSelect` waits for `hydrated`; meanwhile it always calls `GET /catalog/areas` to refresh the list and canonicalize the saved name. The area modal is not shown if a valid area is saved (unless the user opens the selector).
3. `HomeAreaShopping` starts the same area product loop as a first-time visitor; the server's 24 `initialProducts` are not used for display.
4. Authenticated providers: `QuickCommerceProvider` performs one `GET /cart` when `authenticated` flips true; `SessionProvider` registers the push device if permission is already granted; `Header` fetches unread count once for the authenticated state.
5. Client-side navigation thereafter keeps all providers mounted (no re-fetch of `/auth/me` or `/cart` unless a page triggers it); server pages refetch on navigation.

**Failure behavior:** if `/auth/me` fails for any reason (including network error/timeout), the customer is logged out locally and the token is deleted — a transient backend outage logs returning users out [Verified code path: `catch { clearSession() }`]. Area list failure does not block using the saved area (modal remains closed because `area` is set).

### 7.3 Selecting or changing an area

1. Header/desktop area button or `/settings` "Change area" calls `openSelector()`, which sets the modal open and refetches `GET /catalog/areas`.
2. Choosing a suggestion calls `selectKnownArea`; typing a custom name calls `submitTypedArea` (discover on unknown); GPS calls `detectAddress()` and token matching; unmatched suggestions require confirmation before using the typed name.
3. Persisted immediately; `HomeAreaShopping` (only consumer) reruns its product loop. There is no invalidation of product pages, catalogue pages, cart pricing, or search results; server-rendered pages ignore area entirely. If the modal is open while a purchase flow is in progress, the overlay covers the app.
4. Analytics reads the area slug from localStorage at event time, so subsequent events carry the new area.

**Race condition:** switching areas quickly can interleave page loops (Section 5.4). **Freshness need:** the area list is slow-changing and could be cached; the area-filtered product list is the main data that must follow the selected area.

### 7.4 Browsing products and shops

- **Home:** area-scoped loop as above; product cards open quick view.
- **Categories (`/categories`):** server-rendered grid of category links (`/category/[id]`), data from `api.categories()` at build/revalidate time (ISR 60 in inspected build).
- **Category (`/category/[id]`):** server renders breadcrumb, heading, count, `ProductGrid`, pagination links `?page=N`. `notFound()` only when the category list is non-empty and the id is missing. Pagination is a full server navigation.
- **Catalogue (`/catalogue`):** reads `search`, `categoryId`, `page` from `searchParams`; page size 20; filter pills link to category-filtered URLs; pagination links preserve search/category. `sort` is not read (footer "New arrivals" link `/catalogue?sort=new` has no effect) [Verified]. No price/brand/rating filters are exposed despite backend support.
- **Store (`/store/[id]`):** server `api.store(id)` returns flat store summary plus the full visible product list; the page separately fetches a paged product list by `sellerId` for the grid (so the store payload's embedded products are not used for the grid). `FollowButton` fetches follow state when authenticated and toggles follow/unfollow; errors are silently ignored.
- **Product detail (`/product/[id]`):** server renders gallery, title/brand/rating/sold, price/discount/stock badges, store card, `ProductPurchase`, details/highlights, public reviews (limit 8), related products (first 12 from same category minus current, sliced to 8), JSON-LD. `ProductPurchase` handles variant selection, quantity, stock limits, wishlist (fetching full wishlist to determine saved state), add-to-cart/buy-now with quick-account prompt for guests, and product-view analytics timing. Product cards elsewhere never link here; product detail is reachable from cart/order/wishlist/review links and direct URLs [Verified].

### 7.5 Searching and filtering

- Header form (desktop and mobile) trims the query, tracks `search_performed`, and navigates with `router.push("/catalogue?search=<encoded>")` or `/catalogue` for empty input. There is no client-side instant search, debounce, suggestions, or result caching; each search is a full server render with `GET /catalog/products?search=...`.
- Backend search is a case-insensitive substring match over name, brand, description, and SKU across all active products in memory [Verified backend].
- Category pills and pagination are `<Link>` navigations; Next may prefetch visible links in production [Inferred].
- No sort UI is wired even though the backend supports `sort` (`relevance`, `newest`, `popularity`, `price_asc`, `price_desc`, `rating`).

### 7.6 Adding and removing cart items

**Guest (anonymous):**

- Quick view "Add" or product-detail "Add to cart" first prompts quick account via `presentQuickAccount` (product detail `purchase()` does this when not authenticated). For quick view, `addProductToCart` is called directly from the modal without an auth check — guest adds go to `bazar.guest_cart.v1` and `guestLines`; the mini cart shows guest lines with quantity +/- and "Buy Now".
- `/cart` and `/checkout` wrap their views in `AuthGate gate="quick"`, so anonymous users see the inline quick-account form instead of the cart/checkout UI. Guest cart lines are therefore primarily visible in the mini cart and header badge [Verified].
- Guest line unit price is computed in the browser via `effectivePrice(product)` and never revalidated until the lines are added to the server cart during quick-account one-click checkout or regular auth purchase.

**Authenticated:**

- Add from quick view: `POST /cart/items {productId, quantity:1, variantId:firstVariantIfAny}`; response replaces `remoteLines`. Add from product detail: `POST /cart/items {productId, quantity, variantId:selectedVariant}`; notice "Added to cart."; optional navigation to `/checkout` for "Buy now".
- `/cart` (`CartView`): loads `GET /cart?deliveryMethod=standard`; mutations (`PATCH /cart/items/:id` quantity/selected, `DELETE /cart/items/:id`, `PATCH /cart/select`) each return a recalculated cart view that replaces state. Changing delivery method or applying/clearing a voucher triggers a fresh `GET /cart?deliveryMethod=...&voucher=...`. Server issues (`unavailable`, `out_of_stock`, `reduced`, `price_changed`, `seller_paused`) are rendered as alerts/badges; unavailable lines are still listed with a reason.
- Header cart button opens the mini cart (not `/cart`), calling `refreshRemoteCart()` when authenticated; quantity +/- in the mini cart calls the same mutation endpoints and swallows errors. `/cart` is reachable via "view cart" links/proceed flows, not directly from the header cart icon [Verified from `Header` button `openMiniCart`].
- `selectedCount` (selected lines) gates "Proceed to checkout"; default selection for newly added lines is server-side (`selected: true` on add per cart service inspection).

**Stale/consistency risks:** other mounted views (header badge, mini cart, cart page) do not observe each other's mutation results; the server is authoritative but the client copies diverge until remount/refetch. A `ProductPurchase` add does not update the `/cart` page if it were open in another tab.

### 7.7 Checkout and order placement

**Standard `/checkout` flow:**

1. `AuthGate gate="quick"` renders quick-account form for anonymous users; authenticated users get `CheckoutView`.
2. Initial load: `Promise.allSettled([api.cart(), api.addresses(), api.paymentMethods(), api.eligibleVouchers()])`. Cart sets state; addresses choose the default or first (if none or the request failed, `useForm = true`); payment methods come from `/meta/payment-methods` but the UI forces `paymentMethod = "cod"` and clicking any non-COD method opens an "Online Payment Unavailable" modal; eligible vouchers populate the voucher list.
3. When `ready`, an effect calls `api.checkoutPreview({deliveryMethod, voucherCode})` on every change of those values, updating the totals panel. Preview failures are ignored (falls back to cart totals).
4. Address: choose a saved address radio or enter a form manually; "Use my location" calls `detectAddress()` and fills fields. Client-side validation requires recipient name, phone, and either valid coordinates or division + district + address line; server address validation also accepts valid GPS coordinates without those fields.
5. Submit (`placeOrder`): validates, sets busy; if `useForm`, fires `api.createAddress(effectiveAddress).catch(...)` **without awaiting**; then `api.createOrder({ address: effectiveAddress, paymentMethod, deliveryMethod, voucherCode })`. On success: tracks `order_placed`, calls `flushAnalytics()`, navigates to `/account/orders/<id>?placed=1`. On error: shows `ApiError.message` (or fallback) and re-enables the button.
6. Backend `createOrder` (verified): validates checkout payload, lines/stock/voucher, recomputes prices server-side, creates order + seller orders + payment records, decrements stock atomically, records voucher/ledger, creates notifications, clears selected cart lines, compensates on failure, returns `{order, sellerOrders, payment, cart, created}` (201 created / 200 replay). Automatic idempotency fingerprint covers same payload within 45 s.
7. Confirmation page (`/account/orders/[id]?placed=1`): `OrderDetail` adds `order-confirmation-mode` body class and renders a confirmation layout with order code, items, total, payment, address, links to order details and continue shopping.

**One-click flow (quick view / mini cart):** described in Section 4.5. It always uses COD, no delivery method/voucher, picks default/first saved address or builds a fallback address, adds product/guest lines to the server cart, orders the entire selected cart, refreshes the remote cart, shows a 1 s success overlay, and routes to `/` if not already there.

**Failure modes:** network/timeout errors surface as messages; no retry; double submission is possible if the button is re-enabled or the overlay is bypassed; address save race as noted; if the user has no addresses and quick-account address creation failed, the fallback address may be incomplete (phone `"01700000000"`, division/district defaults) and could fail server validation, surfacing as an order error.

### 7.8 Order status updates and order history

- `/account/orders`: fetches `GET /orders` once on mount; lists all orders (no pagination) sorted by `placedAt` descending; shows order code, date, payment method, status badge, total.
- `/account/orders/[id]`: fetches `GET /orders/:id` once on mount; renders per-seller sections with status, carrier/tracking, item snapshots, timeline entries (`orderStatusLabel` + `formatDateTime`), subtotal/shipping/discount/total, delivery address, and payment reference/status.
- **No live updates:** no polling, no focus refetch, no SSE/WebSocket. When a seller advances an order (`advanceSellerOrder` in backend creates notifications `order_confirmed`, `order_shipped`, `order_delivered` and timeline entries), the customer sees the new status only after remounting/reloading the order page. FCM foreground messages trigger a notifications refresh, not an order refresh; notification click routes to the order page (fresh mount → fresh fetch).
- No cancel-order UI on the web even though `POST /orders/:id/cancel` exists in the backend [Verified].
- Orders list payload is unbounded (all orders for the customer), a long-term payload risk.

### 7.9 Unavailable products, stock, and price changes

- **Product list/detail:** `ProductCard` shows "out of stock" when `product.stock <= 0`; variant-level stock is only handled in `ProductPurchase` via `availableStock`/`variantStock`; quick view ignores variants and uses the first variant.
- **Cart:** backend pricing returns per-line issues (`unavailable`, `out_of_stock`, `reduced`, `price_changed`, `seller_paused`) rendered by `CartView`; quantity mutations are validated server-side; `minQuantity`/`maxQuantity` enforced server-side.
- **Wishlist:** backend prunes and enriches items with live product data and an `available` flag; UI shows "currently unavailable" when false.
- **Checkout/order:** backend revalidates lines, stock, and voucher at preview and order time; order creation fails with a typed error if any selected line is unavailable/insufficient stock; UI displays the message but does not automatically jump to the cart or refresh the preview.
- **Quick view / mini cart:** product objects are snapshots passed from server-rendered pages or previous fetches; stock/price can be stale by the time the user clicks Buy Now. One-click order still validates server-side and may fail with an error overlay.

### 7.10 Backend and network failures

- Every request has a 15 s timeout; failures become `ApiError` (`network_error`, `timeout`, HTTP status codes, envelope error codes).
- 401 anywhere clears the session globally (even if caused by a transient auth-service issue returning 401).
- Server pages degrade to empty/not-found states via `.catch`/`allSettled`; client pages show per-component error strings or silently ignore.
- No retry/backoff; no offline indicator; no queued mutations; no stale-while-revalidate fallback (there is no cached copy to fall back to).
- `AreaProvider` persists `pendingDiscovery` and retries discovery on next mount, the only explicit retry-like behavior in the app.
- Checkout preview and cart refetch errors can leave totals showing older values without a warning (preview catch ignored; cart effect sets `error` which is rendered as an alert).

---

## 8. Backend API Integration Map

### 8.1 Conventions

- Base path: `/api/v1` (all routers mounted in `backend/src/app.js`). Frontend `apiBaseUrl` strips a trailing `/api/v1` from env config and then appends full `/api/v1/...` paths.
- Success envelope: `{ ok: true, data: <payload>, meta?: { requestId?, message? } }`. Error envelope: `{ ok: false, error: { code, message, fields? }, meta: { requestId } }` (`backend/src/middleware/error.middleware.js`, `ApiResponse.js`).
- Auth: `Authorization: Bearer <token>` takes precedence; if the header is absent, backend falls back to the `accessToken` `httpOnly` cookie (`auth.middleware.js`). Web uses Bearer only. Session TTL default 30 days (`SESSION_TTL_DAYS`), max 10 sessions per user (`sessionMaxPerUser`), password-reset TTL 30 min.
- Rate limits observed on login, quick-account, password reset, and public analytics ingest [Verified route definitions].
- **No ETag, Last-Modified, version fields, `If-None-Match` handling, or conditional GET support** observed. Timestamps are per-record ISO strings from Mongoose `timestamps: true`.
- **Global `Cache-Control: no-store`** on every response.
- CORS: Vercel origins, localhost, private LAN; credentials allowed; `x-request-id` exposed.

### 8.2 Endpoint map (verified against route/controller/service code)

#### Authentication and profile (`backend/src/routes/user.route.js`, `user.controller.js`)

| Method & path | Purpose | Request params | Response data | Pagination | Timestamps / version | Web caller |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /api/v1/auth/register` | Create account and session | `{name, email, phone, password}` | `AuthResult {user, token, expiresAt}` | — | `user.createdAt/updatedAt` | `register-form.tsx` |
| `POST /api/v1/auth/quick-account` | Create/resume phone-only account and session (rate-limited) | `{phone}` | `AuthResult` | — | user timestamps | `SessionProvider.quickAccount` |
| `POST /api/v1/auth/login` | Password login (rate-limited) | `{email, password}` | `AuthResult` | — | user timestamps | `login-form.tsx` |
| `GET /api/v1/auth/me` | Current user | Bearer | `ApiUser {id,name,email,phone,avatar,hasPassword,roles,createdAt,updatedAt}` | — | `createdAt/updatedAt` | `SessionProvider` |
| `PATCH /api/v1/auth/me` | Update profile | `{name?, email?, phone?, avatar?}` | `{user}` | — | updated `updatedAt` | `profile/page.tsx` |
| `POST /api/v1/auth/me/password` | Change password | `{currentPassword, newPassword}` | success payload | — | — | `profile/page.tsx` |
| `POST /api/v1/auth/me/password/initial` | Set password for quick-account users | `{newPassword}` | success payload | — | — | `profile/page.tsx` |
| `POST /api/v1/auth/logout` | Revoke current session | Bearer | success payload | — | — | `SessionProvider.logout` |
| `POST /api/v1/auth/logout-all` | Revoke all sessions | Bearer | success payload | — | — | `SessionProvider.logout(true)` |
| `POST /api/v1/auth/password-reset/request` | Request reset (rate-limited) | `{email}` | success payload | — | — | `forgot-password-form.tsx` |
| `POST /api/v1/auth/password-reset/confirm` | Confirm reset | `{token, newPassword}` | success payload | — | — | `reset-password-form.tsx` |

#### Catalog and metadata (`catalog.route.js`, `category.route.js`, `meta.route.js`, `area` discovery route)

| Method & path | Purpose | Request params | Response data | Pagination | Timestamps / version | Web caller |
| --- | --- | --- | --- | --- | --- | --- |
| `GET /api/v1/catalog/categories` | Public category list | — | `{categories: Category[]}` | None (all) | category `createdAt/updatedAt`; no list version | Server pages, sitemap |
| `GET /api/v1/catalog/areas` | Active areas derived from active stores/sellers | — | `{areas: {name, slug, ...}[]}` (frontend types `{name, slug}`) | None | none | `AreaProvider` |
| `POST /api/v1/catalog/areas/discover` | Record/upsert an unlisted area request (idempotent by slug; increments `requestCount`) | `{name}` (service normalizes NFC/lowercase/unicode slug) | `{discovery: {id, requestedName, slug, requestedAt}}` | — | `requestedAt` (discovery timestamps) | `AreaProvider` |
| `GET /api/v1/catalog/products` | Public product listing with search/filter/sort | `search`, `category` or `categoryId`, `subcategory`, `sellerId`, `storeId`, `area`, `brand`, `minPrice`, `maxPrice`, `sort` ∈ `relevance\|newest\|popularity\|price_asc\|price_desc\|rating`; pagination either `limit`+`offset` or `page`+`pageSize` | `{items, products (alias), total, page, pageSize, limit, offset}`; each product DTO includes `costPrice` (!), variants, `storeSummary`, `createdAt`, `updatedAt`, `publishedAt` | **Yes**, both dialects; backend loads all active products into memory, filters/sorts in JS, then slices | Per-product `createdAt/updatedAt/publishedAt`; no list-level timestamp/ETag | Home, HomeAreaShopping, catalogue, category, product related, store, sitemap |
| `GET /api/v1/catalog/products/:id` | Product detail | — | `{product, store, seller(public), effectivePrice, availableStock, visible}` | — | product/store timestamps | Product page (`loadProduct`) |
| `GET /api/v1/catalog/products/:id/reviews` | Public reviews for product | `limit` 1..100 (default 20), `offset` | `{reviews, total, ratingAvg, ratingCount}` | **Yes** (`limit`/`offset`) | review `createdAt/updatedAt` | Product page (`limit: 8`) |
| `GET /api/v1/catalog/stores/:sellerOrStoreId` | Storefront summary + embedded products | accepts seller or store id | Flat store summary fields + `productCount` + `seller` + `store` + `products[]` (all visible products, not paginated) | **No** for embedded products | store/seller timestamps; no ETag | Store page (`loadStore` twice) |
| `GET /api/v1/catalog/summary` | Catalog counters | — | counters spread at root plus `summary` | — | none | None |
| `GET /api/v1/meta/payment-methods` | Enabled payment methods + note | — | `{methods: [{id,label,...}], note}` (backend also has simulated/settled flags; frontend type keeps `id,label` + `note`) | — | none | `CheckoutView` |
| `GET /api/v1/meta/delivery-methods` | Delivery methods with premium/days | — | `{methods: [{id,label,caption,...}]}`; standard premium 0 days 2–5, express premium per seller 40, days 1–2 | — | none | None (hard-coded client constants) |
| `GET /api/v1/meta/media-providers` | Media provider config | — | provider info | — | — | None |

Backend query semantics verified: category filter includes direct children (one-level rollup); `area` filter matches stores whose `primaryArea` matches, else `serviceAreas`, requiring active store and active seller; default `relevance` ordering is creation order; search haystack is name/brand/description/SKU substring; product DTO built by `product.repository.js:toProductDto` (line ~108) with `storeSummary` attached by the query service; `costPrice` is included in the public DTO [Verified].

#### Cart, vouchers, checkout (`cart.route.js`, `voucher.route.js`, `order.route.js`)

| Method & path | Purpose | Request params | Response data | Pagination | Timestamps / version | Web caller |
| --- | --- | --- | --- | --- | --- | --- |
| `GET /api/v1/cart` | Priced cart view | query `deliveryMethod`, `voucher` | `PricedCart {cartId, userId, items, groups, subtotal, shippingTotal, voucherDiscount, grandTotal, itemCount, delivery, checkout, vouchers, selectedVoucherCode, cart, totals, issues}` | — | **No `updatedAt`/version in DTO** | `QuickCommerceProvider`, `CartView`, `CheckoutView` |
| `POST /api/v1/cart/items` | Add line | `{productId, quantity?, variantId?}` | 201 + recalculated cart view | — | — | Quick view, product detail, one-click |
| `PATCH /api/v1/cart/items/:id` | Update quantity and/or selection | `{quantity?, selected?}` | recalculated cart view | — | — | `CartView`, mini cart |
| `DELETE /api/v1/cart/items/:id` | Remove line | — | `{removed: true, ...cartView}` | — | — | `CartView`, mini cart |
| `DELETE /api/v1/cart/items` | Clear cart | — | cart view | — | — | None |
| `PATCH /api/v1/cart/select` | Select/deselect all (optionally per seller) | `{selected, sellerId?}` | cart view | — | — | `CartView` |
| `GET /api/v1/vouchers/eligible` | Eligible voucher quotes for current cart | — | `{quotes: EligibleVoucherQuoteDto[]}` | — | — | `CheckoutView` |
| `POST /api/v1/checkout/preview` | Recalculate groups/totals for delivery + voucher | `{deliveryMethod?, voucherCode?}` | `{groups, totals, quote, voucher}` | — | — | `CheckoutView` |
| `POST /api/v1/orders` | Place order | `{address, paymentMethod, deliveryMethod?, voucherCode?, idempotencyKey?}`; header `Idempotency-Key` also read | 201 created / 200 replay: `{order, sellerOrders, payment, cart, created}` | — | order `placedAt/updatedAt/cancelledAt/deliveredAt`; seller-order timeline timestamps | `CheckoutView`, one-click |
| `GET /api/v1/orders` | Customer order list | — | all orders sorted `placedAt:-1` (no limit/offset) | **No** | order timestamps | Account overview, orders page |
| `GET /api/v1/orders/:id` | Order detail | — | `{order, sellerOrders, payment: PaymentTransaction[]}` | — | order/seller-order/payment timestamps; timeline entries | Order detail |
| `POST /api/v1/orders/:id/cancel` | Cancel order | — | updated order payload | — | `cancelledAt` | None (no UI) |

Cart pricing service notes [Verified]: live product/store/seller lookup per request; `buildIssues` produces `unavailable`, `out_of_stock`, `reduced`, `price_changed`, `seller_paused`; mutations return the full recomputed `cartView`; `cart-pricing.service.js` computes per-group shipping and voucher discounts; backend recomputes everything at order time.

#### Notifications, wishlist, follows, reviews, recently viewed

| Method & path | Purpose | Request params | Response data | Pagination | Timestamps / version | Web caller |
| --- | --- | --- | --- | --- | --- | --- |
| `GET /api/v1/notifications` | List notifications + unread count | `limit` (clamped 1..100, default 50), `unread=true` | `{notifications: NotificationDto[], unreadCount}` | **Limit only, no offset/cursor** | notification `createdAt/updatedAt` | Notifications page, PushMessageBridge |
| `GET /api/v1/notifications/unread-count` | Unread count | — | unread count | — | — | Header, account overview, notifications page |
| `PATCH /api/v1/notifications/:id/read` | Mark one read | — | result payload | — | `updatedAt` | Notifications page |
| `POST /api/v1/notifications/read-all` | Mark all read | — | result payload | — | — | Notifications page |
| `DELETE /api/v1/notifications/:id` | Delete one | — | result payload | — | — | Notifications page |
| `POST /api/v1/notifications/devices` | Register web push device token | `{token, platform: "web"}` | result payload | — | — | `SessionProvider` |
| `POST /api/v1/notifications/devices/unregister` | Unregister device/token | token payload | result payload | — | — | `SessionProvider.logout` |
| `GET /api/v1/wishlist` | Enriched wishlist (pruned, newest first) | — | `{items: WishlistItemDto[]}` with `{productId, addedAt, available, product}` | None | `addedAt`; product timestamps | Account overview, wishlist page, ProductPurchase |
| `POST /api/v1/wishlist/items` | Add product | `{productId}` | `{items}` | — | — | ProductPurchase |
| `DELETE /api/v1/wishlist/items/:productId` | Remove product | — | `{items}` | — | — | ProductPurchase, wishlist page |
| `DELETE /api/v1/wishlist` | Clear wishlist | — | result payload | — | — | None |
| `GET /api/v1/stores/:id/follow` | Follow state + follower count | — | `{following, followerCount}` | — | — | FollowButton |
| `POST /api/v1/stores/:id/follow` | Follow (atomic `$inc`) | — | `{following, followerCount}` | — | — | FollowButton |
| `DELETE /api/v1/stores/:id/follow` | Unfollow (floored decrement) | — | `{following, followerCount}` | — | — | FollowButton, following page |
| `GET /api/v1/me/follows` | Followed stores ordered by follow time | — | `{stores}` | None | store timestamps | Following page |
| `GET /api/v1/reviews/mine` | Customer's reviews | — | list of review DTOs | — | review timestamps | Reviews page |
| `POST /api/v1/reviews` | Create review | review fields (product, rating, etc.) | review DTO | — | — | None |
| `PATCH /api/v1/reviews/:id` | Update review | patch fields | review DTO | — | — | None |
| `DELETE /api/v1/reviews/:id` | Delete review | — | result payload | — | — | Reviews page |
| `GET /api/v1/reviews/eligible` | Eligible products/reviews | — | eligible list | — | — | None |
| `GET /api/v1/recently-viewed` | Recently viewed products (live, visibility-filtered) | `limit` default 12, max 100 | `{items}` with product + `available` | **Limit only** | view `addedAt` | Account overview (`limit: 8`) |
| `POST /api/v1/recently-viewed` | Record a product view | `{productId}` | `{entry: {productId, addedAt}}` | — | `addedAt` | None in web (web tracks views via analytics events) |
| `DELETE /api/v1/recently-viewed/products/:productId` | Remove viewed entry | — | result payload | — | — | None |

#### Addresses, public, analytics, health

| Method & path | Purpose | Request params | Response data | Pagination | Timestamps / version | Web caller |
| --- | --- | --- | --- | --- | --- | --- |
| `GET /api/v1/addresses` | List addresses (insertion order) | — | list of `AddressDto` | None | `createdAt/updatedAt` | CheckoutView, addresses page, one-click |
| `POST /api/v1/addresses` | Create address (first becomes default) | `AddressInput {label?, recipientName, phone, division, district, area, addressLine, postalCode?, instructions?, isDefault?, latitude?, longitude?}` | address DTO | — | timestamps | CheckoutView, addresses page, QuickAccountForm, one-click (indirect) |
| `GET /api/v1/addresses/:id` | Get one | — | address DTO | — | — | None |
| `PATCH /api/v1/addresses/:id` | Update | partial `AddressInput` | address DTO | — | updated `updatedAt` | Addresses page |
| `DELETE /api/v1/addresses/:id` | Delete | — | `{deleted: true, addresses}` | — | — | Addresses page |
| `POST /api/v1/addresses/:id/default` | Set default | — | `{address}` | — | — | Addresses page |
| `POST /api/v1/analytics/events` | Public batched analytics ingest (rate-limited) | event batch | ack | — | event timestamps generated client-side | `src/lib/analytics.ts` |
| `GET /api/v1/public/campaigns` | Active campaigns | — | campaigns | — | — | None (no banner/promotion UI in web) |
| `POST /api/v1/products/:id/reports` | Report a product (public) | report payload | result | — | — | None |
| `GET /api/v1/health` | Health report | — | `HealthReport` | — | — | None |
| `/api/v1/seller/*` | Seller management endpoints | — | — | — | — | Not used by customer web |

### 8.3 DTO and contract observations

[Verified unless noted]

- `ProductPage` includes both `items` and `products` (alias) plus `total/page/pageSize/limit/offset`; frontend `ProductPage` type only declares `items/total/page/pageSize`.
- Public product DTO includes **`costPrice`** (and `storeSummary`, `publishedAt`, timestamps, variants). `costPrice` is not in the frontend `Product` type but is present in JSON responses — a commercial data leak in all public catalog/wishlist/recently-viewed payloads.
- Frontend `Product` type does not declare `storeSummary` or `costPrice`; extra fields are untyped at runtime.
- `StoreSummary` backend payload embeds `products[]` (all visible products) in addition to the summary; the frontend type treats it as a summary and ignores the array for the grid, which then fetches products separately.
- `OrderDto` frontend type omits some backend fields (e.g., `orderNumber`, `totals`, `items`, `canCancel`-style fields per order service inspection); order detail relies on the fields it declares. Embedded `shippingAddress` in orders comes from `toAddressDto` without address `id/userId/timestamps`; the frontend `AddressDto` requires those fields, so the runtime shape is a subset (not used for rendering IDs, so harmless today).
- `PricedCart` has no `updatedAt`/version; two cart fetches cannot be compared for staleness except by value diffing.
- Product list and store payloads have no list-level `updatedAt`, ETag, or `total` change marker; individual product `updatedAt` exists.
- `CheckoutPreview` matches `{groups, totals, quote, voucher}`; frontend `CheckoutPreview` type declares groups/totals/quote/voucher.
- Meta endpoints return richer data than the frontend types (`simulated`, `settledOnDelivery`, `premiumPerSeller`, `days`, etc.); web only consumes payment `id/label` + `note` and ignores delivery methods entirely.
- The backend `createOrder` response includes the updated `cart`; the web client ignores that field and later calls `refreshRemoteCart(true)` (extra request) [Verified in `executeOneClickOrder`; `CheckoutView` navigates away without updating cart].

---

## 9. Data Freshness Requirements

### 9.1 Data classification

| Class | Data | Change frequency | Freshness need | Notes |
| --- | --- | --- | --- | --- |
| Very slow / static-ish | Categories, area list, payment/delivery method metadata, media provider config | Days–weeks | Minutes–hours | Safe to cache with long TTL and stale-while-revalidate; area list changes when stores activate/deactivate. |
| Slow | Store profile/follow counts, product descriptions/images/categories, reviews | Hours–days (follow counts faster) | Minutes | Product content can use short TTL; follower count can be slightly stale. |
| Volatile public | Product price (`salePrice`/effective price), stock/availability, product visibility, voucher definitions | Minutes–seconds | Short TTL + revalidate on focus/checkout; never trust cached price/stock for an order | Backend recomputes at cart/order time; stale display is acceptable briefly, stale checkout is not. |
| Area-scoped | Product listing filtered by area, store service areas | Depends on selected area + store changes | Must be keyed by area; refresh on area change | Server pages currently ignore area. |
| User-private | Session/user, cart, checkout preview, orders, addresses, wishlist, follows, notifications, reviews, recently viewed, profile | Seconds–days | Always scoped to the authenticated user; purge on logout/user change | Never share across users or cache at shared CDN/edge without `Vary`/private semantics. |
| Real-time-ish | Order status, notifications/unread count, push token registration | Seconds–minutes | Push-driven invalidation or polling while visible; refetch on focus | No ETag/version; use timestamps or refetch. |
| Ephemeral / client | Guest cart, quick view state, mini cart, area selector open, language | User-driven | Immediate local consistency | Guest cart prices are untrusted snapshots; server must reprice. |

### 9.2 Operations: fresh vs cacheable

| Operation | Must be fresh from backend? | Can use cached data? | Current behavior |
| --- | --- | --- | --- |
| Session check `/auth/me` | Yes on app start/session restore | User snapshot may be shown optimistically if persisted (not currently persisted) | Fetches every hard load; blocks UI with spinner. |
| Area list | No (short TTL fine) | Yes, show cached areas immediately, refresh in background | Fetches on mount and every selector open. |
| Area-filtered product list | Near-fresh; can show cached area list with SWR | Yes with short TTL, keyed by area; prefetch next pages | Sequential loop, no cache, loading text. |
| Category list / category products | No (short TTL) | Yes | Server fetch every dynamic request. |
| Product detail (content) | No (short TTL) | Yes | Server fetch every request (plus metadata duplicate). |
| Price/stock/availability at add-to-cart or buy | **Yes** (server validates) | Display may be cached; action must be server-authoritative | Server validates add/order; quick view snapshot may be stale. |
| Reviews | No (short TTL) | Yes | Server fetch on product page. |
| Store profile/follow count | No (short TTL) | Yes | Server fetch twice per request + products. |
| Cart contents/pricing | **Yes** (server authoritative) | Mutation responses can update cache; do not serve stale totals for checkout | Fetches on mount/open/mini-cart; mutations return full cart. |
| Voucher eligibility / checkout preview | **Yes** per cart/delivery/voucher change | Debounce; cache only keyed by exact inputs + cart version (no version exists) | Preview POST on every change. |
| Order placement | **Never from cache** | No | POST with automatic fingerprint idempotency. |
| Order list/detail/status | **Yes on view and on push/focus** | Show last known while refreshing (SWR) | One-shot fetch on mount only. |
| Notifications list/unread | Near-real-time | Yes with push invalidation + focus/poll fallback | Independent fetches; event bus partial. |
| Wishlist / follows | Yes on view and after mutation | Optimistic toggle + refetch/invalidate | Fetch per mount; local toggles. |
| Addresses | Yes on checkout/view | Short cache with invalidation on mutation; always refetch before placing order? (order sends address inline, so cached address list is only for selection) | Fetch per mount; full refetch after create/update. |
| Profile | Yes on view/save | Cache user from session; refresh on profile page | `/auth/me` on hard load; profile page uses session user. |
| Recently viewed | No (short TTL) | Yes | Fetch on account overview. |
| Analytics events | No | Queue locally, flush in background | In-memory queue; events lost on unload if beacon/fetch fails. |
| Language / area preference | Local only | Always local | localStorage. |

---

## 10. Current Performance Limitations

Ordered roughly by impact. Each finding is verified in source unless marked otherwise.

### 10.1 Home page: wasted SSR payload and sequential 60-page client loop (High)

- `src/app/page.tsx` server-fetches `api.products({page:1,pageSize:24})` and passes `initialProducts` to `HomeAreaShopping`. The component initializes `loading = true` and renders the loading paragraph while `loading`; the effect only starts once `hydrated && area` is true and then replaces `products` with the area-filtered loop results. Thus the SSR product data is not displayed in the initial HTML (only the loading text is), and the server fetch is wasted work on every ISR revalidation [Verified logic; initial HTML not captured at runtime — inferred].
- `HomeAreaShopping` loops pages sequentially: up to 60 requests × 60 products = up to 3,600 products per area, each request causing the backend to load and filter **all active products** in memory. No concurrency, no early user-visible pagination, no cancellation, and failure collapses the list to empty. For large catalogs this is the single most expensive client flow.
- Race between successive area selections (Section 5.4) can display the wrong area's products or prematurely clear loading.

### 10.2 Backend catalog query cost on every request (High)

- `backend/src/services/catalog.query.service.js` `listStorefrontProducts` executes `Product.find({ status: "active" })` (full documents), applies visibility checks, loads categories/stores/sellers lookups, filters by area/category/search/price/brand in JavaScript, sorts in JavaScript, and slices the page. Every catalogue page, home loop page, category page, store page, and sitemap page pays this cost. A client cache reduces repeat calls but first-load and unique-search cost remains high. Server-side caching/indexing is a prerequisite for good cache hit economics.

### 10.3 Dynamic server pages hit the backend on every request; `next.revalidate` does not cache `fetch` by default (High)

- `/catalogue`, `/category/[id]`, `/product/[id]`, `/store/[id]` are dynamic (absent from prerender manifest) and their `BazarApi` calls pass `next: { revalidate: 60 }` without `cache: "force-cache"`/`use cache`. Per Next 16 docs, fetches are uncached by default; plus the backend responds `Cache-Control: no-store`. Each visitor request therefore triggers live backend queries [Verified config/code; runtime trace recommended].
- Only `/` and `/categories` are statically regenerated (60 s in the inspected build); `/sitemap.xml` shows 60 s instead of the intended 3600 s because the underlying fetches use a lower revalidate.

### 10.4 Duplicate requests inside a single page render (Medium–High)

- **Product page:** `loadProduct(id)` is called in `generateMetadata` and again in the page component → up to 2 `GET /catalog/products/:id` per request; reviews/categories/related are separate calls. Next's request memoization may dedupe identical GET fetches within one render pass, but metadata and page can be rendered in separate passes, and the backend is `no-store` [Verified duplicate call sites; dedupe uncertain — Inferred].
- **Store page:** `loadStore(id)` called in metadata and page → up to 2 heavy `GET /catalog/stores/:id` (each embeds all store products), plus `GET /catalog/products?sellerId=...` for the grid — overlapping product data fetched twice.
- **Category page:** `generateMetadata` → `getCategory` calls `categories()` + `products(pageSize:1)`; page calls `categories()` + `products(pageSize:20)` → up to 4 calls (categories twice, products twice).
- **Home:** server `products(pageSize:24)` plus client area loop.
- **Catalogue:** `generateMetadata` awaits searchParams; page fetches products + categories. If the category list is large it is re-downloaded on every listing/search/page navigation.

### 10.5 Same data fetched independently by multiple mounted components (Medium–High)

| Data | Independent fetchers | Trigger pattern |
| --- | --- | --- |
| Cart | `QuickCommerceProvider` (on auth), `CartView` (mount + delivery/voucher changes), `CheckoutView` (mount), `openMiniCart` (`refreshRemoteCart`), `executeOneClickOrder` (`refreshRemoteCart(true)`) | Navigation between mini cart → `/cart` → `/checkout` repeats full priced-cart fetches; cart mutations return the same full cart again. |
| Unread count | `Header` (auth change), `AccountOverview` (mount), `NotificationsPage` (mount + after mark read/delete) | Three independent calls; sync only after notifications page/event. |
| Wishlist | `AccountOverview`, `WishlistPage`, `ProductPurchase` (every product page mount when authenticated) | Full enriched wishlist fetched just to check one product's saved state. |
| Orders | `AccountOverview`, `OrdersPage` | Full unpaginated orders list fetched on each account landing and orders list mount. |
| Addresses | `CheckoutView`, `AddressesPage`, one-click order flow | Each mount refetches all addresses. |
| Notifications | `NotificationsPage`, `PushMessageBridge` (on every foreground push) | Push refresh fetches full list (limit 50) even if only count changed. |
| Product data | Server page + metadata; store payload embedded products + paged products | See 10.4. |
| Categories | Nearly every server catalogue page (and metadata helper) | Re-downloaded on every request. |
| Areas | `AreaProvider` mount + every selector open | Re-downloaded every time the modal opens. |

### 10.6 Full-page navigations for browsing interactions (Medium)

- Search submit, category filter pill, pagination, category tile, and store link are all Next `<Link>`/`router.push` navigations to server-rendered pages. There is no client cache, so each navigation waits for the server round trip(s) to the backend; no route-level loading skeleton exists. Header search has no debounce/suggestions. On slow backend responses (the catalog query cost above), transitions feel heavy.

### 10.7 Unbounded or oversized payloads (Medium–High)

- `GET /orders` returns all customer orders with no pagination.
- `GET /catalog/stores/:id` returns every visible product of the store, and the page also fetches a paged product list.
- `GET /catalog/products` returns full product DTOs (variants, storeSummary, costPrice, timestamps, descriptions) for every item; home loop can accumulate thousands.
- `GET /notifications` caps at 100 but has no cursor/offset; older notifications are unreachable once beyond the limit (page requests default 50, no "load more").
- `GET /wishlist` returns full enriched product objects.
- `GET /recently-viewed` returns enriched products up to limit 100 (web uses 8).
- `GET /catalog/products` returns both `items` and `products` arrays (duplicated data in JSON) — unnecessary payload size.

### 10.8 Stale-data and race conditions (Medium)

- Cart copies across provider/pages; mini-cart quantity errors swallowed; multiple rapid quantity clicks can resolve out of order (each response replaces the full cart).
- Area switch race (Section 5.4).
- Notification event payload inconsistency (Section 4.7); Header unread only fetched on auth state change, so it can lag until a notifications page visit or foreground push.
- Quick-account address creation not awaited before `onSuccess`; one-click order may not see the new address and fall back to a synthetic address.
- Checkout `createAddress` fire-and-forget; if it fails, the order still places with the inline address (fine for the order, but the saved address list in UI is not updated).
- `ProductPurchase` saved flag is local; wishlist changes elsewhere are not reflected.
- Order detail never refreshes on push/notification.
- Guest cart not migrated/cleared on login; hidden lines reappear after logout.
- Cached GPS can persist stale coordinates/address indefinitely; if permission is later revoked, `getCachedLocation` returns the stale cache until `prefetchLocation` detects `code === 1` and clears it (which requires the geolocation call to run and fail) [Verified logic; edge behavior inferred].
- Server pages ignore the selected area, so a customer who selected an area on home still sees unfiltered/area-unaware catalogue and category pages (products there are not area-filtered) — consistency gap between home and other listings [Verified: only `HomeAreaShopping` passes `area`].

### 10.9 Correctness and security issues that affect caching design (High)

- **`costPrice` exposure** in public product DTOs (`product.repository.js:toProductDto`). Any caching/CDN layer would replicate this leak more widely; fix before adding shared caches.
- **One-click "Buy Now" orders the whole selected cart** for authenticated users (adds the product first, then orders all selected lines). Must be clarified/fixed before optimistic cart/order caching.
- **Quick-view variant selection** always uses the first variant; variant-level stock/pricing ignored in quick view.
- **No explicit idempotency key** from web; a client retry layer added later must generate and reuse a stable key per order attempt, or automatic fingerprinting could both miss modified retries and replay unintended payloads.
- **Session handling:** any `/auth/me` failure (including network timeout) clears the session/token; a retry/caching layer must distinguish transient failures from 401s before clearing sessions. Token is in `localStorage` (XSS-exposed); no refresh-token flow observed.
- **Transient backend failure on static pages at build:** `.catch` fallbacks can bake empty catalog/category pages into ISR for 60 s.
- **Dead links:** Footer links to `/help`, `/help#returns`, `/help#delivery` with no corresponding route; `/catalogue?sort=new` has no effect because `CataloguePage` ignores `sort` [Verified].
- **No error boundary:** client render errors fall back to Next default; no user-facing retry.

### 10.10 Minor performance observations

- `SafeImage` uses plain `<img>` (no `next/image` optimization/responsive `srcset`; `next.config.ts` remote patterns unused). Browser caching of images depends on upstream headers (Cloudinary/Unsplash/backend static) [Unverified].
- `QuickAccountProvider` triggers geolocation + Nominatim reverse geocoding on every app mount (privacy prompt fatigue, external rate limits; cached result mitigates after first grant).
- `LanguageProvider` renders Bangla first for English users then swaps after hydration (flash) and root `<html lang="en">` is corrected only after hydration.
- `AnalyticsTracker` emits page/listing events on every client navigation (batched, low impact). Analytics queue is in-memory; events can be lost if the page closes before flush (beacon mitigates pagehide, not crashes).
- React StrictMode double-invokes effects in development, doubling mount fetches in dev logs (not production).

---

## 11. Potential Background Caching Opportunities

### 11.1 Layer A — HTTP / CDN / Next server cache (public data)

1. **Make public catalog GETs cacheable at the origin:** remove the blanket `Cache-Control: no-store` for unauthenticated public GET routes (catalog categories/areas/products/product/reviews/store, meta payment/delivery, public campaigns) or add explicit `Cache-Control: public, max-age=..., s-maxage=..., stale-while-revalidate=...` plus `Vary` where needed (none of these depend on cookies/auth for their public shape — verify visibility rules). Keep `no-store` for all `/auth`, `/cart`, `/orders`, `/addresses`, `/wishlist`, `/notifications`, `/reviews/mine`, `/recently-viewed`, `/me/follows`, `/vouchers`, `/checkout`, `/analytics`.
2. **Use Next 16 data caching explicitly for public reads:** wrap `BazarApi` public reads with `"use cache"` / `cacheLife` / `cacheTag` (or `fetch(..., { cache: "force-cache", next: { revalidate, tags } })`), keyed by query parameters (search/category/area/page). Note that seller/admin mutations happen in the backend/admin app, not in this Next app, so tag invalidation from here is limited to web-originated mutations; rely on short TTL + SWR unless a backend webhook or revalidation endpoint is added.
3. **Cache the expensive building blocks in the backend** (or in a shared Redis/memory layer): active product list + store visibility + area mappings, category tree, area list, store summaries. This addresses the real cost (Section 10.2) and makes TTLs safe. Add pagination at the database level eventually.
4. **Route-level ISR/PPR:** keep `/` and `/categories` static with a sensible revalidate (e.g., 60–300 s), and consider making `/category/[id]` and `/product/[id]` statically generatable (`generateStaticParams` for top categories/products) with ISR + on-demand revalidation via a backend webhook. Ensure fallbacks don't bake empty data on backend outage.
5. **Sitemap:** fix the effective revalidate (remove the lower fetch-level 60 s or accept 60 s deliberately), use real `lastModified` from product/store timestamps instead of `now`, and avoid re-fetching all pages every revalidation if unchanged.
6. **Compression / payload:** strip `costPrice` and duplicate `products` alias from public payloads; add `ETag`/`Last-Modified` support in the backend for conditional GETs (e.g., based on max `updatedAt`/count) to enable cheap revalidation later.

### 11.2 Layer B — Client query cache (shared, in-memory)

Introduce one query layer (TanStack Query v5 or a small custom store with the same semantics) mounted inside the root providers. Suggested keying and policies (to be tuned after profiling):

| Query key | staleTime | gcTime | Refetch triggers | Invalidate on |
| --- | --- | --- | --- | --- |
| `["meta","payment-methods"]`, `["meta","delivery-methods"]` | 1 h | 24 h | app start (background) | never (TTL) |
| `["categories"]` | 5–15 min | 1 h | focus (optional) | admin changes via TTL |
| `["areas"]` | 5–15 min | 1 h | selector open (background), area discovery success | `discoverArea` success |
| `["products", {area, categoryId, search, page, sort, ...}]` | 30–60 s | 10–30 min | focus/reconnect, area change, pull-to-refresh equivalent | cart/order? no; area change (different key); seller mutations not visible here |
| `["product", id]` | 60 s (content), stock revalidate on focus | 30 min | focus, mount | after add-to-cart if server returns issues |
| `["product-reviews", id, limit, offset]` | 2–5 min | 30 min | focus | review create/delete |
| `["store", id]` | 60–120 s | 30 min | focus | follow toggle (followerCount) |
| `["cart"]` | 0 (always refetch on mount/focus) | 5 min | every mount, window focus, mutation responses | every cart mutation; login/logout; order placement |
| `["checkout-preview", {deliveryMethod, voucherCode}]` | 0 / debounced | short | on input change | cart mutations, address? (preview doesn't take address) |
| `["orders"]` | 30–60 s | 10 min | mount, focus, push notification for order events | order placement/cancel, push `order_*` |
| `["order", id]` | 30–60 s | 10 min | mount, focus, push notification referencing order | cancel, push order event |
| `["notifications", {limit, unread}]` | 30 s | 10 min | mount, focus, foreground push | mark read/all/delete, push |
| `["notifications","unread-count"]` | 30 s | 10 min | mount, focus, push | notifications mutations, push |
| `["wishlist"]` | 1–2 min | 30 min | mount, focus | add/remove/clear, login/logout |
| `["wishlist","saved", productId]` (derived selector) | derived | — | — | derive from `["wishlist"]` instead of fetching full list per product |
| `["follows"]`, `["follow", storeId]` | 1–2 min | 30 min | mount | follow/unfollow |
| `["addresses"]` | 5 min | 30 min | mount | create/update/delete/set-default, order placement if address created inline |
| `["profile"]` / `["me"]` | session-scoped | — | app start, profile save | profile save, login/logout |
| `["recently-viewed", limit]` | 1–2 min | 10 min | account mount | view recorded (none in web today) |
| `["reviews","mine"]` | 2 min | 30 min | mount | delete/create |
| `["vouchers","eligible"]` | 0–30 s | 5 min | checkout mount, cart change | cart mutation |

Implementation requirements for this layer:

- **Area-scoped keys:** include the canonical area slug in every product-list key; on area change, either let the new key fetch naturally and optionally prefetch, and keep previous area data out of the new key (no cross-area bleed).
- **Abort signals:** pass `AbortSignal` from query functions into `ApiClient.request` so area changes/unmounts cancel in-flight page loops; add a generation counter in `HomeAreaShopping` as belt-and-braces.
- **Dedupe and parallel paging:** replace the sequential 60-page loop with either a bounded parallel fetch (e.g., first page → fetch remaining pages with concurrency 3–4) or paginated "load more"/infinite query; cache per page key; do not block first paint on the whole catalog.
- **Mutations as cache updates:** cart mutation responses already return the full cart view — write them into `["cart"]` (and derive `remoteLines`, header count, mini cart from the same cache) instead of maintaining a separate provider copy. Similarly wishlist add/remove return `{items}`, addresses delete returns `{addresses}`, notification operations can update the cached list/count.
- **Retry policy:** retry only `ApiError.isRetryable` (network/timeout/429/503) with bounded exponential backoff and jitter; never retry 4xx validation/auth errors; do not auto-retry order creation without a stable idempotency key.
- **Auth-aware cache:** clear/scope the query cache by user id on login/logout/user switch; never serve a previous user's private queries. Persisting private queries to IndexedDB should be avoided or encrypted/scoped; persist only public catalog data if offline browsing is desired.
- **Session restore:** persist a minimal user snapshot (id/name/phone) alongside the token to avoid the blocking spinner, then revalidate with `/auth/me` in the background; treat only 401 as logout (not timeouts/network errors), contrary to current `refresh()` behavior.

### 11.3 Layer C — Domain-specific sync & prefetch opportunities

1. **App-start warmup:** after session hydration, prefetch `categories`, `areas`, `meta/payment-methods`, `meta/delivery-methods`, `cart` (if authenticated), `notifications/unread-count`, `wishlist` ids — in parallel, with cache hits making later pages instant.
2. **Area selection:** on `selectKnownArea`, immediately prefetch page 1 of `["products", {area, page:1}]` (and maybe page 2) so home renders fast; cancel prefetches if the area changes again.
3. **Navigation prefetch:** Next `<Link>` already prefetches route payloads in production; add hover/viewport prefetch for product detail routes (e.g., when a quick-view opens, prefetch `["product", id]` and its reviews) and for next catalogue page. Because product cards currently do not link to detail pages, add "View details" links and prefetch them on intent.
4. **Quick view data freshness:** quick view opens with a product snapshot; on open, background-refetch `["product", id]` (stock/price/variants) and update the modal; add variant selection to align with product detail.
5. **Cart/checkout synchronization:** single `["cart"]` cache; checkout preview debounced (e.g., 300 ms) and cancelled on input change; after `createOrder` success, seed `["cart"]` from the response's `cart` field, invalidate `["orders"]`, `["order", id]`, `["notifications"]`, `["recently-viewed"]`; after `createAddress`, update/invalidate `["addresses"]`.
6. **Order status updates:** use FCM push data (order id) to invalidate `["order", id]` and `["orders"]`; fall back to polling while an order page is visible (e.g., every 30–60 s with backoff) and refetch on `visibilitychange`/`focus`/`online`. No WebSocket/SSE exists today.
7. **Notifications:** unify around one `["notifications"]` + `["unread-count"]` cache; push foreground/background (service worker `postMessage` or notification click) triggers invalidation/refetch; poll unread count at low frequency while visible if push permission is not granted. Fix event payload inconsistency or replace the custom event with query invalidation.
8. **Cross-tab sync:** use `BroadcastChannel` (or `storage` events for the token/area/guest cart keys) so logout, area change, cart mutation, and notification reads propagate across tabs; clear caches on logout in all tabs.
9. **Offline/background persistence:** optional IndexedDB persistence of public catalog queries + categories/areas via TanStack Query persistence, enabling instant repeat visits and a graceful offline read-only experience; queue analytics events in IndexedDB (current in-memory queue loses events on crash); **do not** queue order placement for background replay unless explicit idempotency keys and user confirmation are designed.
10. **Service worker:** keep the existing Firebase SW for push; if adding offline support, add a separate app SW with precache of static assets and network-first/stale-while-revalidate for images/static data, ensuring it does not interfere with `/firebase-config.js` or FCM scope. Note that Next assets already have content hashes and long-lived caching by default [Inferred].
11. **Images:** consider `next/image` or explicit width/height + `srcset` in `SafeImage` to reduce image bytes; ensure upstream cache headers are long-lived.
12. **Geocode/GPS:** keep the localStorage cache but add a timestamp/TTL (e.g., 24 h) and revalidate in background; do not block the first render on geolocation; ask permission only when the user chooses "Use my location" (currently prefetch prompts on every app start).

### 11.4 What should **not** be cached

- Order placement (`POST /orders`) and cancellation — never replayed from cache; always fresh, with explicit idempotency key.
- Checkout preview and cart pricing beyond a very short window or across cart mutations — the server is the pricing authority; a stale total shown next to a "Place order" button is a trust/compliance risk.
- Stock/availability decisions at the moment of purchase — always server-validated; cached values are display-only.
- Authenticated private data at shared CDN/edge — no shared caching without `private`/`no-store` and per-user scoping.
- Session tokens in any shared cache.
- Payment method availability for actual payment execution (COD-only UI today; if online payments are enabled, always refetch at checkout).

---

## 12. Risks and Compatibility Considerations

### 12.1 Risk register

| ID | Risk | Evidence | Impact if unaddressed | Mitigation / prerequisite |
| --- | --- | --- | --- | --- |
| R1 | **`costPrice` leaked in public product DTO** | `backend/src/repositories/product.repository.js` `toProductDto` (~line 108); present in `/catalog/products`, product detail, wishlist, recently viewed, store products | Commercial data disclosure; caching/CDN would amplify exposure | Remove field from public DTOs (or gate to seller/admin) before any shared cache. |
| R2 | **No version/ETag/Last-Modified; no list-level `updatedAt`; cart has no version** | Backend routes/middleware; `PricedCart` DTO | Cannot cheaply validate freshness or do conditional requests; precise invalidation limited to mutations + TTL | Add `ETag`/version or `updatedAt` checkpoints per resource; use TTL/SWR + mutation invalidation until then. |
| R3 | **Backend `Cache-Control: no-store` globally** | `backend/src/app.js` (~line 79) | No browser/CDN/Next fetch cache participation; every dynamic SSR request hits backend | Define per-route cache policy: public GETs cacheable, private no-store; or explicit Next data cache opt-in (verify behavior with backend header). |
| R4 | **Next 16 caching semantics differ from older App Router patterns** | Bundled docs: fetch uncached by default, `force-cache`/`use cache` opt-in; `next.revalidate` alone insufficient | Engineers may assume `revalidate: 60` caches data when it does not on dynamic routes; stale `.next` manifest may mislead | Verify with fresh build + runtime traces; standardize on explicit `"use cache"`/`cacheLife`/`cacheTag` or fetch `force-cache`; document route-by-route behavior. |
| R5 | **Area-scoped data vs area-unaware pages** | Only `HomeAreaShopping` passes `area`; `AreaProvider` client-only; server pages tokenless and area-less | Caching product lists without area in the key could show products unavailable in the selected area; home/category inconsistency persists | Include area slug in keys for area-dependent queries; decide whether catalogue/category/store should be area-scoped; handle area change invalidation explicitly. |
| R6 | **Cart duplicated in multiple client locations; out-of-order mutation responses** | `QuickCommerceProvider.remoteLines`, `CartView.cart`, `CheckoutView.cart`, guest storage; each mutation response replaces whole cart | Stale totals, header badge mismatch, lost updates on rapid clicks | Single cart cache/source of truth; serialize per-line mutations or version requests; use mutation responses to update cache; optimistic UI with rollback. |
| R7 | **No explicit order idempotency key; automatic fingerprint only 45 s** | `order.service.js` `createOrder`; `CheckoutView.placeOrder` and `executeOneClickOrder` send no key | Retry/background replay could duplicate orders if payload differs or after 45 s | Generate a UUID per checkout attempt, send `Idempotency-Key`/body key, reuse on retry, clear after definitive success/failure. |
| R8 | **One-click "Buy Now" orders the entire selected cart (authenticated)** | `quick-commerce.tsx` `buyNowProduct` → `executeOneClickOrder` adds product then `createOrder` with selected cart | Wrong order contents, customer surprise, refunds | Clarify intended behavior; either select only the target line server-side (e.g., buy-now checkout) or change UI copy/flow; do not build caching on current semantics until resolved. |
| R9 | **Guest cart not migrated/cleared on regular login** | `guestLines`/`bazar.guest_cart.v1` only cleared in guest one-click cart path; auth flows use server cart | Hidden stale lines reappear after logout; user thinks items vanished | Merge guest lines into server cart on first authentication (with conflict rules) and clear guest storage; or explicitly discard with UX notice. |
| R10 | **Transient `/auth/me` failure logs user out** | `SessionProvider` mount/refresh catch → `clearSession()`; `onUnauthorized` also clears on 401 | Users lose session on flaky networks; cached private data purge concerns | Only clear on 401/403 (or explicit logout); retry transient errors with backoff; persist user snapshot for instant UI. |
| R11 | **Private data in localStorage/IDB if persistence added** | Token already in localStorage; future IDB persistence could hold orders/addresses | XSS/privacy exposure; shared-device leakage | Scope persisted caches to public catalog only or encrypt/expire private snapshots; purge on logout; consider httpOnly cookie auth long-term (backend already sets cookie). |
| R12 | **Event bus inconsistency (`bazar:notification-sync`)** | Notifications page dispatches `{unreadCount}`/`{notifications, unreadCount}`; listeners read different fields | Caching on top of this event will silently miss invalidations | Replace with typed query invalidation or a single event contract with versioned payloads. |
| R13 | **Push is the only real-time channel; not guaranteed** | FCM permission optional; foreground bridge refreshes notifications only; no polling; no order refresh | Order status/notifications stale for users without push | Add polling/focus refetch for orders and unread count as fallback; invalidate on push when available. |
| R14 | **Quick-view variant and stock handling** | `addProductToCart` uses `variants[0]`; quick view has no variant selector; `ProductCard` uses `product.stock <= 0` | Wrong variant added, stock errors, cached stock misleading | Fix variant selection and stock display before caching quick-view product data. |
| R15 | **Server pages tokenless; auth state client-only** | `createServerClient()` has no token; all private pages are client components | Cannot SSR personalized data without a cookie-based auth change; cache must not mix public/private | Keep private queries client-only or introduce cookie auth for SSR personalization (backend already supports `accessToken` cookie). |
| R16 | **Build-time fallbacks can bake empty ISR pages** | `.catch(() => ...)` in `page.tsx`/`categories/page.tsx`; static 60 s revalidate | Empty catalog for up to 60 s after deploy/outage | Fail builds/revalidation gracefully; don't cache error fallbacks; add error/retry UI; on-demand revalidation. |
| R17 | **Unpaginated orders/store payloads and O(all products) catalog query** | Backend services; frontend fetches | Slow responses, large memory/bandwidth, cache misses expensive | Backend pagination/projection/indexing; cache server-side; avoid client-side loops. |
| R18 | **Next `<Link>` prefetch + prefetch additions can amplify backend load** | No route-level cache; each RSC prefetch of dynamic pages triggers backend calls [Inferred] | Prefetching many links could increase backend load rather than reduce latency | Prefetch only after adding server/data caching; limit `prefetch` on dynamic pages; measure. |
| R19 | **`siteUrl` fallback localhost if env missing** | `config.ts`; `.env.local` lacks `NEXT_PUBLIC_SITE_URL` | Wrong canonical/OG/sitemap/robots URLs in production | Ensure production env sets `NEXT_PUBLIC_SITE_URL`. |
| R20 | **StrictMode double effects in dev** | `next.config.ts` `reactStrictMode: true` | Confusing duplicate requests in dev logs; not a production issue | Account for in dev tooling/tests; don't "fix" by disabling StrictMode without review. |
| R21 | **Dead routes/links and ignored query params** | Footer `/help*`; `/catalogue?sort=new` ignored | 404s; misleading "New arrivals" link | Fix links or add pages; wire sort param if desired. |
| R22 | **External geocoding dependency & privacy** | `geocode.ts` Nominatim; prefetch on mount | Rate limiting, privacy prompts, stale GPS | Lazy permission request, TTL on cached GPS, consider backend proxy/caching. |
| R23 | **No tests or error monitoring** | `package.json`; no error.tsx | Regressions in caching/invalidation go unnoticed | Add unit tests for query keys/invalidation and Playwright flows for critical journeys; add telemetry for API errors/cache hit rates. |

### 12.2 Compatibility considerations for the future caching system

- **Server vs client boundaries:** Next Server Components cannot read `localStorage`; area/user context lives only in client providers. A shared query cache must be instantiated per request on the server (to avoid cross-request leakage) and once per browser tab on the client. Hydration/dehydration (e.g., TanStack `HydrationBoundary`) can pass server-fetched public data to the client cache, but private data cannot be server-fetched without cookie auth.
- **React 19 / Next 16:** ensure any query library version supports React 19 and App Router Server Components; avoid patterns that require client-only providers around server pages (providers are already in the root layout, which is compatible).
- **Next 16 cache APIs:** choose between `fetch` options and the newer `"use cache"`/`cacheLife`/`cacheTag` directives based on the actual 16.5.3 behavior; verify `cacheComponents` config requirements in the bundled docs before adopting.
- **Backend CORS/credentials:** if moving auth to cookies for SSR, the web client must use `credentials: "include"` and backend CORS already allows credentials for listed origins; currently fetch uses defaults, so Bearer is the operative mechanism.
- **Service worker scope:** Firebase SW at `/firebase-messaging-sw.js` is root-scoped; adding another SW at root would conflict (only one SW per scope). Extend the existing SW or host an app SW at a narrower scope.
- **Backend `no-store` vs Next cache:** Next's data cache may store responses regardless of origin `Cache-Control` when explicitly opted in; verify this in 16.5.3 with a test route before relying on it, or change backend headers for public GETs.
- **LocalStorage key stability:** existing keys (`bazar.*`) are user-visible state contracts; do not rename/clear them as part of cache work without migration (area, language, token, guest cart, analytics visitor).
- **Push payloads and routes:** notification `data` includes routing hints (order id / notifications); any cache invalidation driven by push must parse these consistently with `PushMessageBridge` and the service worker click handler.
- **Area normalization parity:** `area-provider.tsx` mirrors `backend/src/core/areas.js` slug rules (NFC, lowercase, unicode-aware). Cache keys should use the canonical slug from the API/storage, not free-typed names.
- **Money formatting/pricing:** `src/lib/shared/{money,pricing,delivery}.ts` mirror backend formulas for client-side display (guest cart, mini cart, fallback totals). Cached totals from the client must never override server checkout/preview responses; keep a single formatting/pricing path.

---

## 13. Recommendations for Implementing Intelligent Caching and Synchronization

### 13.1 Guiding principles

1. **Server is the source of truth for anything transactional** (prices, stock, cart totals, vouchers, order creation/status, addresses at order time). Client caching is for display speed and reduced requests only.
2. **Cache public, unauthenticated catalog reads aggressively-ish; cache private reads briefly and scope them per user; never cache mutations.**
3. **Key by every input that changes the result**, especially `area` slug, category, search, page/sort, and user id for private data.
4. **Invalidate explicitly from mutations and push events; use TTL + stale-while-revalidate as the safety net** because the backend has no versioning.
5. **Fix the correctness/privacy issues first** so the cache does not entrench or amplify them.
6. **Make caching observable**: log/measure cache hits, request counts, and stale-while-revalidate refreshes before and after rollout.

### 13.2 Phased roadmap

#### Phase 0 — Prerequisites (no cache behavior yet)

- Remove `costPrice` from public product DTOs; add a regression test/serializer whitelist. (Backend change; outside this audit's read-only scope.)
- Add explicit order idempotency keys in `CheckoutView.placeOrder` and `QuickCommerceProvider.executeOneClickOrder` (generate per attempt, reuse on retry, store in memory until definitive response). Keep backend fingerprint as secondary protection.
- Decide and fix one-click "Buy Now" semantics (target line only vs whole selected cart) and quick-view variant selection.
- Implement guest-cart merge-on-login (or explicit discard) and clear on logout; fix notification event contract; change `SessionProvider` so only 401 clears the session and add retry for `/auth/me` transient failures; persist a minimal user snapshot for instant header rendering.
- Add error/loading boundaries (`error.tsx`, route `loading.tsx` where useful) and retry affordances for server/client pages.
- Confirm rendering modes and cache behavior with a fresh production build and runtime traces (`.next` manifest, `x-nextjs-cache`/logs, backend request logs).
- Add test scaffolding: unit tests for pricing/query keys, Playwright (or similar) smoke tests for home, area change, search, cart, checkout, order, notifications.
- Define public vs private cache policy for backend routes; implement ETag/Last-Modified or version fields as a follow-up if feasible (at minimum stop sending `no-store` on public GETs and add `Cache-Control` + `Vary`).

#### Phase 1 — Central query/cache layer (client)

- Adopt TanStack Query v5 (supports React 19; small API, mutations, dedupe, abort, persistence) or a minimal in-house equivalent if dependency avoidance is required. Wrap `QueryClientProvider` in the root layout (client component) inside `SessionProvider`/`AreaProvider` (order: session/area first so keys can include user/area).
- Create `src/lib/queries/` with:
  - `keys.ts` — typed query key factory (`catalog.categories`, `catalog.areas`, `catalog.products(filters)`, `catalog.product(id)`, `catalog.reviews(id, opts)`, `catalog.store(id)`, `cart.current`, `checkout.preview(inputs)`, `orders.list`, `orders.detail(id)`, `notifications.list`, `notifications.unread`, `wishlist.list`, `follows.list`, `follow.state(storeId)`, `addresses.list`, `profile.me`, `recentlyViewed(limit)`, `reviews.mine`).
  - `options.ts` — `staleTime`, `gcTime`, retry policy (`error instanceof ApiError && error.isRetryable`, max 2–3 attempts, exponential backoff with jitter, skip retry for mutations), `refetchOnWindowFocus` per domain (true for cart/orders/notifications/product stock; false for categories/meta), `refetchOnReconnect: true`.
  - Query functions that pass `signal` into `ApiClient.request` (add `signal` support in every `BazarApi` method or expose a generic `request` helper).
- Migrate reads incrementally, starting with the biggest duplicates: categories/areas/meta → product listings/detail → cart → notifications/orders. Keep existing UI states but derive them from query states (`isPending`, `isFetching`, `error`) so loading/error behavior stays familiar.
- Replace the `HomeAreaShopping` loop with a cached query or infinite query; fetch page 1 first and render immediately; fetch additional pages in parallel (bounded concurrency) or on "load more"; include area in key and abort on area change; add a generation guard.

#### Phase 2 — Server-side and HTTP caching for public catalog

- **Backend:** per-route cache headers; consider an in-process/Redis cache for categories, areas, store summaries, product list results keyed by normalized query (search/category/area/page/sort/filters), invalidated by seller/admin writes (TTL or version bump). At minimum, stop loading all products for every page (DB-level filter/sort/pagination) so caching isn't masking an O(N) scan.
- **Next:** wrap public `BazarApi` reads in `"use cache"` + `cacheLife`/`cacheTag` (verify 16.5.3 syntax in bundled docs) or `fetch(..., { cache: "force-cache", next: { revalidate, tags } })`; use tags like `catalog:products`, `catalog:categories`, `catalog:store:<id>`, `catalog:areas`, `meta`. Because mutations happen in other apps, rely on short `revalidate` (e.g., 60–300 s) + SWR; optionally add a backend→web revalidation webhook later.
- Deduplicate metadata/page fetches: use React `cache()` around `loadProduct`/`loadStore`/`getCategory` helpers or fetch once in a shared server function so `generateMetadata` and the page reuse the result within a request; remove the extra `products(pageSize:1)` call in `getCategory` (fetch the category from the already-fetched categories list).
- Fix `sitemap.ts` effective revalidate and `lastModified`.
- Consider ISR for `/category/[id]` and `/product/[id]` with `generateStaticParams` for popular ids + `dynamicParams: true` fallback; add on-demand revalidation hooks if backend can notify.
- Keep all authenticated routes dynamic and `no-store`; ensure Next doesn't cache per-user responses (never call `fetch` with shared cache for authenticated requests; use `cache: "no-store"` for browser/client calls which are uncached by default anyway).

#### Phase 3 — Cart, checkout, and order synchronization

- Single `["cart"]` query as the source of truth. Refactor `QuickCommerceProvider` to read derived lines/count from the query cache instead of its own `remoteLines`; `CartView` and `CheckoutView` use the same query key. Cart mutation hooks (`useAddCartItem`, `useUpdateCartItem`, `useRemoveCartItem`, `useSelectCartLines`, `useClearCart`) write the returned cart view into `["cart"]` via `setQueryData` and invalidate `["vouchers","eligible"]` and `["checkout-preview"]`.
- Serialize quantity mutations per line (or debounce + queue) to avoid out-of-order responses; optimistic update with rollback on error, or disable the affected line while pending.
- Checkout preview: debounce delivery/voucher changes; keep previous totals while fetching (`placeholderData`), show subtle pending state; always refetch on entering checkout; on `createOrder` success, seed `["cart"]` from `result.cart`, remove/refetch preview, invalidate `["orders"]`, `["notifications"]`; navigate to confirmation.
- `createAddress` in checkout: await it (or handle in parallel with order but update/invalidate `["addresses"]`), and surface failure without blocking the order if the inline address is valid.
- Quick-account flow: await address creation before invoking `onAuthenticated` when a location suggestion exists, so one-click order sees the saved address; or pass the built address explicitly into the order.
- Order placement must never be retried automatically without the explicit idempotency key; on network timeout, the UI should reconcile (e.g., check recent orders) rather than blindly re-POST.

#### Phase 4 — Account, notifications, orders, and cross-tab sync

- Collapse unread count/list fetches into `["notifications"]` + `["notifications","unread-count"]`; replace `bazar:notification-sync` with query invalidation (or keep the event only as a trigger to invalidate both keys). On foreground push, invalidate relevant keys (all notifications, plus `["order", id]`/`["orders"]` if payload references an order). Add low-frequency polling for unread count and active order detail when push permission is unavailable or the tab is visible (e.g., 30–60 s, pause when hidden).
- Wishlist: use `["wishlist"]` list (or a lightweight ids query) so `ProductPurchase` doesn't fetch the full enriched wishlist per product; optimistic toggles with rollback.
- Addresses/profile/follows: mutation hooks update or invalidate their keys; profile save updates the session user and `["me"]`.
- Cross-tab: `BroadcastChannel("bazar-sync")` messages for `logout`, `area-changed`, `cart-mutated`, `notifications-read`, `order-updated`; listeners invalidate/clear caches accordingly. Also listen to `storage` events for token/area/guest-cart keys as a fallback.
- Logout/user switch: `queryClient.clear()` (or remove private keys) and clear any persisted private cache; keep public catalog cache (optionally) but re-key if personalization affects results (it does not for public catalog). Ensure in-flight requests for the old user are cancelled (`queryClient.cancelQueries`) to avoid writing old-user data after logout.

#### Phase 5 — Background, offline, and observability

- Optional: persist public catalog queries + categories/areas to IndexedDB (`@tanstack/query-persist-client-core` + idb-keyval) with max age and `buster` versioning; show a subtle offline indicator and serve cached reads; keep mutations online-only. Do not persist cart/orders/addresses/wishlist/notifications unless a clear device-security model is agreed.
- Analytics: persist the event queue in IndexedDB/localStorage with bounded size and retry on `online`/next load; keep current batching; do not let cache clearing remove visitor/session IDs unexpectedly.
- Prefetch strategy: on area select prefetch home page 1; on quick-view open prefetch product detail; on catalogue render prefetch next page after data caching exists; limit Next `<Link>` prefetch on dynamic pages if backend load increases; measure.
- Observability: instrument API client with request timing/status/retry counts and cache hit/miss/refetch counters (dev console or a lightweight endpoint); track backend latency for catalog endpoints; set budgets (e.g., first meaningful product list < X s, duplicate requests per navigation = 0 for cached keys).
- Rollout: feature-flag the query layer per surface (catalog first, then cart, then account), monitor error rates and order anomalies, keep a kill switch to fall back to direct fetches.

### 13.3 Recommended cache configuration summary

| Surface | Strategy | Server/HTTP | Client cache | Invalidation |
| --- | --- | --- | --- | --- |
| Categories, areas, meta payment/delivery | Cache-first + background revalidate | Public cache 5–60 min; `cacheTag("catalog:categories")` etc. | staleTime 5–15 min (meta 1 h) | TTL; `discoverArea` → invalidate areas |
| Product list (home/category/catalogue/store) | SWR, area/query-keyed | Public cache 30–120 s keyed by query; ISR for category/product where possible | staleTime 30–60 s; keep previous data while fetching; prefetch next page on intent | TTL; area change changes key; no direct seller mutation invalidation (TTL) |
| Product detail/reviews | SWR | Public cache 60–300 s | staleTime 60 s (content), stock refetch on focus | TTL; review delete invalidates reviews |
| Store profile | SWR | Public cache 60–120 s | staleTime 60–120 s | Follow toggle updates follower count locally + invalidate store |
| Cart | Network-first, server-authoritative | `no-store` | staleTime 0, gcTime short; mutations update cache from response | Every cart mutation, login/logout, order success |
| Checkout preview / vouchers | Network-first, debounced | `no-store` | no long caching; placeholder data while fetching | Cart mutation, delivery/voucher change |
| Orders list/detail | Network-first + SWR + push/poll | `no-store` | staleTime 30–60 s; refetch on focus/online; poll active order if no push | Order create/cancel; push order events |
| Notifications/unread | Network-first + SWR + push/poll | `no-store` | staleTime 30 s | Mark read/all/delete; foreground push; focus |
| Wishlist/follows/addresses/profile/reviews-mine | SWR + optimistic mutations | `no-store` | staleTime 1–5 min; user-scoped | Mutations; logout clears |
| Guest cart | Local persistence | — | localStorage (or IDB) | Add/update/remove; merge/discard on login; clear on logout |
| Analytics | Background queue | Public ingest | memory/IDB queue | Flush on interval/threshold/hide |

### 13.4 Suggested invalidation map (mutation → affected keys)

| Mutation | Update/seed | Invalidate |
| --- | --- | --- |
| `POST/PATCH/DELETE /cart/items*`, `PATCH /cart/select`, `DELETE /cart/items` | `["cart"]` with returned cart view | `["vouchers","eligible"]`, `["checkout-preview"]` |
| `POST /orders` (success) | `["cart"]` from `result.cart`; optionally seed `["order", id]` | `["orders"]`, `["notifications"]`, `["notifications","unread-count"]`, `["checkout-preview"]`, `["recently-viewed"]` |
| `POST /orders/:id/cancel` (future UI) | `["order", id]`, `["orders"]` | `["notifications"]` |
| `POST /addresses`, `PATCH/DELETE /addresses/:id`, `POST /addresses/:id/default` | `["addresses"]` (from response where available) | `["checkout-preview"]` not needed (address not in preview input) |
| `POST /wishlist/items`, `DELETE /wishlist/items/:productId` | `["wishlist"]` with `{items}` | `["wishlist","saved"]` derived selector; `["product", id]` not required |
| `POST/DELETE /stores/:id/follow` | `["follow", storeId]`, `["follows"]` | `["store", id]` (follower count) |
| `POST /reviews`, `DELETE /reviews/:id` | `["reviews","mine"]` | `["product-reviews", productId]`, `["product", productId]` (rating) |
| `PATCH /auth/me` | `["me"]`, session user | — |
| `POST /notifications/:id/read`, `/read-all`, `DELETE /notifications/:id` | `["notifications"]`, `["notifications","unread-count"]` | — |
| `POST /auth/quick-account`, login, register, logout | clear user-scoped caches; seed `["me"]`/`["cart"]` after auth; clear all private on logout | all private keys |
| Area select/discover | update area cache/context | all `["products", ...]` keys (or rely on new area key; remove stale area pages if memory bound) |
| Push event | — | `["notifications"]`, `["notifications","unread-count"]`, `["orders"]`, `["order", id]` if order id present |

### 13.5 Validation plan for the future implementation

- **Scenario tests:** first visit with blocked area modal → select → home products; returning visit with saved token/area; area switch during in-flight home fetch (assert no cross-area render); search → category filter → pagination; add/update/remove cart from quick view, mini cart, cart page, product detail; checkout with saved address, new address, GPS, voucher, delivery change; place order and confirm cart cleared/redirect; order status update via seller action reflected after push/poll; notifications mark read/all/delete and header badge; wishlist toggle consistency; logout clears private caches and does not show prior user data; offline read-only fallback if implemented.
- **Network instrumentation:** count requests per navigation before/after; verify no duplicate metadata/page calls; verify cache hits do not hit backend; verify mutations invalidate exactly the intended keys.
- **Data safety:** verify no private response is cached at shared layers (`Cache-Control: private/no-store`, no `Vary` mistakes); verify `costPrice` absent from public JSON; verify order idempotency across retries and double clicks.
- **Performance budgets:** home first product paint, catalogue navigation latency, checkout preview latency, backend request volume per session.

---

## Appendix A — Quick Reference: Client Storage Keys

| Key | Type | Purpose |
| --- | --- | --- |
| `bazar.auth.token` | localStorage | Opaque bearer session token. |
| `bazar.area-shopping.v1` | localStorage | Selected area `{name, slug, pendingDiscovery?}`. |
| `bazar.language.v1` | localStorage | `bn` / `en`. |
| `bazar.guest_cart.v1` | localStorage | Guest cart lines. |
| `bazar.cached_gps.v1` | localStorage | Cached reverse-geocoded location suggestion. |
| `bazar.push.token` | localStorage | FCM device token. |
| `bazar.analytics.visitor.v1` | localStorage | Analytics visitor id. |
| `bazar.analytics.session.v1` | sessionStorage | Analytics session id + last activity. |
| `bazar.analytics.source.v1` | sessionStorage | Acquisition source. |

## Appendix B — Key Client Functions / Components Index

| Concern | Location | Symbols |
| --- | --- | --- |
| HTTP client, envelope, errors, timeout, token | `src/lib/api/client.ts` | `ApiClient`, `ApiError`, `ApiEnvelope`, `RequestOptions`, `buildQuery`, `createServerClient`, `getBrowserClient`, `onUnauthorized` |
| Endpoint methods | `src/lib/api/bazar-api.ts` | `BazarApi`, `getBrowserApi`, `serverApi` |
| Config | `src/lib/config.ts` | `apiBaseUrl`, `siteUrl`, `requestTimeoutMs`, `catalogRevalidateSeconds` |
| Auth/session | `src/components/session-provider.tsx` | `SessionProvider`, `adoptSession`, `quickAccount`, `refresh`, `logout`, `clearSession` |
| Area | `src/components/area-provider.tsx` | `AreaProvider`, `selectKnownArea`, `submitTypedArea`, `openSelector`, `matchAreaTokens`, `areaSlug` |
| Language | `src/components/language-provider.tsx` | `LanguageProvider`, `useLanguage`, `TRANSLATIONS` |
| Quick account / GPS | `src/components/quick-account.tsx`, `src/lib/geocode.ts` | `QuickAccountProvider`, `QuickAccountForm`, `prefetchLocation`, `detectAddress`, `resolveMapsCoordinates` |
| Quick commerce | `src/components/quick-commerce.tsx` | `QuickCommerceProvider`, `addProductToCart`, `updateLineQuantity`, `buyNowProduct`, `buyNowMiniCart`, `executeOneClickOrder`, `buildOrderAddress` |
| Home listing | `src/components/home-area-shopping.tsx` | `HomeAreaShopping` |
| Product detail actions | `src/components/product-purchase.tsx` | `ProductPurchase`, `commitPurchase`, `toggleWishlist` |
| Cart view | `src/app/cart/cart-view.tsx` | `CartView`, `mutate`, `removeLine` |
| Checkout | `src/app/checkout/checkout-view.tsx` | `CheckoutView`, `placeOrder`, `useMyLocation`, `UnavailablePaymentModal` |
| Order detail | `src/app/account/orders/[id]/order-detail.tsx` | `OrderDetail` |
| Notifications | `src/app/account/notifications/page.tsx`, `src/components/header.tsx`, `src/components/push-message-bridge.tsx` | `markRead`, `markAll`, `remove`, `enablePush`, `listenForBrowserMessages` |
| Analytics | `src/lib/analytics.ts`, `src/components/analytics-tracker.tsx` | `trackEvent`, `beginProductView`, `endProductView`, `flushAnalytics`, `initAnalytics` |
| Shared pricing/delivery | `src/lib/shared/*.ts` | `effectivePrice`, `computeCartTotals`, `quoteDelivery`, `lineAvailability`, `deriveOrderStatus` |

## Appendix C — Open Questions to Confirm Before Implementation

1. Fresh production build route classification and runtime cache behavior for `/`, `/categories`, `/catalogue`, `/category/[id]`, `/product/[id]`, `/store/[id]`, `/sitemap.xml` (inspected `.next` may be stale).
2. Whether Next 16.5.3 `fetch(..., { cache: "force-cache", next: { revalidate } })` stores a response that carries `Cache-Control: no-store` from the backend; test in isolation before relying on it.
3. Whether the backend analytics ingest updates recently-viewed (the web never calls `POST /recently-viewed` but `/account` displays recently viewed items).
4. Whether any external consumers/admin flows rely on `costPrice` being present in public product JSON (to avoid breaking clients when removing it).
5. Exact intended behavior of one-click "Buy Now" for authenticated users with existing cart lines.
6. Whether push notification data payloads include order ids for all order status events (needed for targeted invalidation).
7. Production environment values for `NEXT_PUBLIC_SITE_URL` and CORS allow-list; whether the backend and web share a registrable domain (affects cookie-auth/SSR personalization options).
8. Static asset caching headers served by the hosting platform (Vercel/other) for `/_next/static/*` and `/public/*`.
