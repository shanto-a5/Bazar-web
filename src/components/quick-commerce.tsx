"use client";

import { usePathname, useRouter } from "next/navigation";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useArea } from "@/components/area-provider";
import { useLanguage } from "@/components/language-provider";
import { useQuickAccount } from "@/components/quick-account";
import { SafeImage } from "@/components/safe-image";
import { useSession } from "@/components/session-provider";
import { getBrowserApi } from "@/lib/api/bazar-api";
import { ApiError } from "@/lib/api/client";
import { discountPercent, effectivePrice, formatMoney } from "@/lib/format";
import {
  addGuestCartLine,
  buildGuestCartMergePlan,
  clearGuestCart,
  clearGuestCartMigrationSuppression,
  GUEST_CART_EVENT,
  GUEST_CART_KEY,
  migrateGuestCart,
  readGuestCart,
  suppressGuestCartMigration,
  updateGuestCartLine,
  type GuestCartLine,
} from "@/lib/guest-cart";
import { OrderAttemptKeys, orderAttemptFingerprint } from "@/lib/idempotency";
import { useCartMutations, useCartQuery, refreshCart } from "@/lib/queries/cart";
import { useProductQuery } from "@/lib/queries/catalog";
import { queryKeys } from "@/lib/queries/keys";
import { applyOrderReceipt } from "@/lib/queries/mutations";
import { cachePolicy } from "@/lib/queries/policies";
import { broadcastSync } from "@/lib/queries/sync";
import type { AddressDto, AddressInput, BuyNowItemInput, PricedCartLine, Product, ProductDetail, ProductVariant } from "@/lib/types";

const SUCCESS_DURATION_MS = 1000;

interface MiniCartDisplayLine {
  id: string;
  productId: string;
  name: string;
  image?: string;
  unitPrice: number;
  quantity: number;
  subtotal: number;
  variantId?: string;
}

function buildOrderAddress(params: {
  cached?: AddressDto | null;
  areaName?: string;
  userName?: string;
  phone?: string;
}): AddressInput {
  const activeArea = (params.areaName ?? "").trim() || "Bangladesh";
  const rawRecipient = (params.cached?.recipientName || params.userName || params.phone || "Customer").trim();
  const recipientName = rawRecipient.length >= 2 ? rawRecipient : "Customer";
  const rawPhone = (params.cached?.phone || params.phone || "01700000000").trim();
  const phone = rawPhone.length >= 6 ? rawPhone : "01700000000";
  const rawDivision = (params.cached?.division || activeArea || "Bangladesh").trim();
  const division = rawDivision.length >= 2 ? rawDivision : "Bangladesh";
  const rawDistrict = (params.cached?.district || activeArea || "Bangladesh").trim();
  const district = rawDistrict.length >= 2 ? rawDistrict : "Bangladesh";
  const area = (params.cached?.area || activeArea).trim();

  const latitude = params.cached?.latitude;
  const longitude = params.cached?.longitude;
  const hasCoords =
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude);

  let addressLine = (params.cached?.addressLine || "").trim();
  if (addressLine.length < 4) {
    addressLine = hasCoords
      ? `GPS ${latitude.toFixed(5)}, ${longitude.toFixed(5)} (${activeArea})`
      : `${activeArea} Village Delivery`;
  }

  return {
    label: params.cached?.label || "1-Click Delivery",
    recipientName,
    phone,
    division,
    district,
    area,
    addressLine,
    postalCode: params.cached?.postalCode || "",
    isDefault: true,
    ...(hasCoords ? { latitude, longitude } : {}),
  };
}

function snapshotDetail(product: Product): ProductDetail {
  return {
    product,
    store: null,
    seller: null,
    effectivePrice: effectivePrice(product),
    availableStock: product.stock,
    visible: product.status === "active",
  };
}

interface QuickCommerceContextValue {
  cartCount: number;
  cartBouncing: boolean;
  openQuickView: (product: Product) => void;
  closeQuickView: () => void;
  openMiniCart: () => void;
  closeMiniCart: () => void;
  addProductToCart: (product: Product, options?: { variantId?: string; quantity?: number }) => Promise<void>;
  buyNowProduct: (product: Product, options?: { variantId?: string; quantity?: number }) => void;
  buyNowMiniCart: () => void;
}

const QuickCommerceContext = createContext<QuickCommerceContextValue | null>(null);

export function useQuickCommerce(): QuickCommerceContextValue {
  const ctx = useContext(QuickCommerceContext);
  if (!ctx) throw new Error("useQuickCommerce must be used within QuickCommerceProvider");
  return ctx;
}

type PendingOrderTarget =
  | { kind: "buy-now-product"; product: Product; variantId?: string; quantity: number }
  | { kind: "buy-now-guest-cart"; guestSnapshot: GuestCartLine[] }
  | { kind: "cart" };

/** Buy-now lines sent to the server as ids + variants + quantities only. */
function buildBuyNowItemsForTarget(target: PendingOrderTarget): BuyNowItemInput[] | undefined {
  if (target.kind === "buy-now-product") {
    return [
      {
        productId: target.product.id,
        ...(target.variantId ? { variantId: target.variantId } : {}),
        quantity: Math.max(1, target.quantity),
      },
    ];
  }
  if (target.kind === "buy-now-guest-cart") return buildGuestCartMergePlan(target.guestSnapshot);
  return undefined;
}

export function QuickCommerceProvider({ children }: { children: ReactNode }) {
  const api = getBrowserApi();
  const router = useRouter();
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const { status, user } = useSession();
  const { present: presentQuickAccount } = useQuickAccount();
  const { area } = useArea();
  const areaName = area?.name;
  const { t } = useLanguage();

  const authenticated = status === "authenticated" && Boolean(user);
  const userId = authenticated && user ? user.id : null;
  const userRef = useRef(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const cartQuery = useCartQuery(userId);
  const cartMutations = useCartMutations(userId);
  const addItemMutation = cartMutations.addItem;
  const updateItemMutation = cartMutations.updateItem;
  const removeItemMutation = cartMutations.removeItem;

  const [quickViewProduct, setQuickViewProduct] = useState<Product | null>(null);
  const [variantSelectionState, setVariantSelectionState] = useState<{
    productId: string | null;
    values: Record<string, string>;
  }>({ productId: null, values: {} });
  const quickViewId = quickViewProduct?.id ?? null;
  const variantSelection = useMemo(
    () => (variantSelectionState.productId === quickViewId ? variantSelectionState.values : {}),
    [variantSelectionState, quickViewId],
  );
  const selectVariantAttribute = (name: string, value: string) => {
    setVariantSelectionState((prev) => ({
      productId: quickViewId,
      values: { ...(prev.productId === quickViewId ? prev.values : {}), [name]: value },
    }));
  };
  const [miniCartOpen, setMiniCartOpen] = useState(false);

  const [guestLines, setGuestLines] = useState<GuestCartLine[]>([]);
  const [cartBouncing, setCartBouncing] = useState(false);
  const [justAddedId, setJustAddedId] = useState<string | null>(null);

  const [placingOrder, setPlacingOrder] = useState(false);
  const [loadingStepIndex, setLoadingStepIndex] = useState(0);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [orderSuccessVisible, setOrderSuccessVisible] = useState(false);

  const attemptKeysRef = useRef(new OrderAttemptKeys());
  const successTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (successTimerRef.current) clearTimeout(successTimerRef.current);
    };
  }, []);

  const orderLoadingSteps = useMemo(
    () => [
      t("orderStepVerifyPhone"),
      t("orderStepConfirmLocation"),
      t("orderStepCalculateTotal"),
      t("orderStepPrepareOrder"),
    ],
    [t],
  );

  useEffect(() => {
    if (!placingOrder) return;
    const interval = setInterval(() => {
      setLoadingStepIndex((prev) => (prev < 3 ? prev + 1 : prev));
    }, 600);
    return () => clearInterval(interval);
  }, [placingOrder]);

  // Track whether we pushed a dummy history entry for back-button hijacking
  const historyPushedRef = useRef(false);
  const closingFromPopStateRef = useRef(false);

  const triggerBounce = useCallback(() => {
    setCartBouncing(false);
    setTimeout(() => setCartBouncing(true), 10);
    setTimeout(() => setCartBouncing(false), 500);
  }, []);

  // Guest cart hydration + live sync (same-tab custom event + cross-tab storage).
  useEffect(() => {
    const sync = () => setGuestLines(readGuestCart());
    sync();
    window.addEventListener(GUEST_CART_EVENT, sync);
    const onStorage = (event: StorageEvent) => {
      if (event.key === GUEST_CART_KEY) sync();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(GUEST_CART_EVENT, sync);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  // Quick view background revalidation: the list snapshot renders immediately,
  // then the fresh product detail replaces price/stock/variants when it lands.
  const quickViewDetailQuery = useProductQuery(quickViewProduct?.id ?? null, {
    enabled: Boolean(quickViewProduct),
    initialData: quickViewProduct ? snapshotDetail(quickViewProduct) : undefined,
    initialDataUpdatedAt: 0,
  });
  const viewProduct = quickViewDetailQuery.data?.product ?? quickViewProduct;
  const availableStock = quickViewDetailQuery.data?.availableStock ?? viewProduct?.stock ?? 0;

  const variantAttributeNames = useMemo(() => {
    if (!viewProduct?.hasVariants) return [];
    const names = new Set<string>();
    for (const variant of viewProduct.variants ?? []) {
      for (const key of Object.keys(variant.attributes ?? {})) names.add(key);
    }
    return [...names];
  }, [viewProduct]);

  const selectedVariant: ProductVariant | undefined = useMemo(() => {
    if (!viewProduct?.hasVariants) return undefined;
    const variants = viewProduct.variants ?? [];
    if (variants.length === 1) return variants[0];
    const complete = variantAttributeNames.every((name) => variantSelection[name]);
    if (!complete) return undefined;
    return variants.find((variant) =>
      variantAttributeNames.every((name) => variant.attributes?.[name] === variantSelection[name]),
    );
  }, [variantAttributeNames, variantSelection, viewProduct]);

  const variantReady = !viewProduct?.hasVariants || Boolean(selectedVariant);
  const viewUnitPrice = viewProduct
    ? selectedVariant?.price && selectedVariant.price > 0
      ? selectedVariant.price
      : effectivePrice(viewProduct)
    : 0;
  const viewStock = selectedVariant ? selectedVariant.stock : availableStock;
  const viewOutOfStock = viewStock <= 0;

  // STEP 3.2: Browser History Back-Button Hijacking (`window.history.pushState` + `popstate`)
  const pushModalHistory = useCallback(() => {
    if (typeof window === "undefined") return;
    if (!historyPushedRef.current) {
      window.history.pushState({ bazarQuickModal: true }, "");
      historyPushedRef.current = true;
    }
  }, []);

  const popModalHistoryIfNeeded = useCallback(() => {
    if (typeof window === "undefined") return;
    if (historyPushedRef.current && !closingFromPopStateRef.current) {
      historyPushedRef.current = false;
      window.history.back();
    } else {
      historyPushedRef.current = false;
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      if (quickViewProduct || miniCartOpen) {
        closingFromPopStateRef.current = true;
        historyPushedRef.current = false;
        setQuickViewProduct(null);
        setMiniCartOpen(false);
        setOrderError(null);
        closingFromPopStateRef.current = false;
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [quickViewProduct, miniCartOpen]);

  const openQuickView = useCallback(
    (product: Product) => {
      setOrderError(null);
      setMiniCartOpen(false);
      setQuickViewProduct(product);
      pushModalHistory();
    },
    [pushModalHistory],
  );

  const closeQuickView = useCallback(() => {
    setQuickViewProduct(null);
    setOrderError(null);
    popModalHistoryIfNeeded();
  }, [popModalHistoryIfNeeded]);

  const openMiniCart = useCallback(() => {
    setOrderError(null);
    setQuickViewProduct(null);
    setMiniCartOpen(true);
    if (authenticated) {
      refreshCart(queryClient, userId);
    } else {
      setGuestLines(readGuestCart());
    }
    pushModalHistory();
  }, [authenticated, pushModalHistory, queryClient, userId]);

  const closeMiniCart = useCallback(() => {
    setMiniCartOpen(false);
    setOrderError(null);
    popModalHistoryIfNeeded();
  }, [popModalHistoryIfNeeded]);

  const addProductToCart = useCallback(
    async (product: Product, options: { variantId?: string; quantity?: number } = {}) => {
      setOrderError(null);
      const quantity = Math.max(1, Math.floor(options.quantity ?? 1));
      const variantId =
        options.variantId ?? (product.hasVariants && product.variants?.length ? product.variants[0].id : undefined);
      triggerBounce();
      setJustAddedId(product.id);
      setTimeout(() => {
        setJustAddedId((curr) => (curr === product.id ? null : curr));
      }, 900);

      if (authenticated && userId) {
        try {
          await addItemMutation.mutateAsync({ productId: product.id, quantity, variantId });
        } catch (err) {
          setOrderError(err instanceof Error ? err.message : "Could not add to cart");
        }
      } else {
        const next = addGuestCartLine({
          productId: product.id,
          name: product.name,
          image: product.images?.[0],
          unitPrice: effectivePrice(product),
          variantId,
          quantity,
        });
        setGuestLines(next);
      }
    },
    [addItemMutation, authenticated, triggerBounce, userId],
  );

  const updateLineQuantity = useCallback(
    async (line: MiniCartDisplayLine, nextQty: number) => {
      if (authenticated && userId) {
        try {
          if (nextQty <= 0) await removeItemMutation.mutateAsync(line.id);
          else await updateItemMutation.mutateAsync({ itemId: line.id, quantity: nextQty });
        } catch {
          /* mutation onError invalidates the cart so the UI returns to server truth */
        }
      } else {
        const next = updateGuestCartLine(line.id, nextQty);
        setGuestLines(next);
      }
    },
    [authenticated, removeItemMutation, updateItemMutation, userId],
  );

  const triggerOrderSuccess = useCallback(() => {
    setPlacingOrder(false);
    setQuickViewProduct(null);
    setMiniCartOpen(false);
    setOrderError(null);
    historyPushedRef.current = false;
    setOrderSuccessVisible(true);

    successTimerRef.current = setTimeout(() => {
      setOrderSuccessVisible(false);
      if (pathname !== "/") {
        router.push("/");
      }
    }, SUCCESS_DURATION_MS);
  }, [pathname, router]);

  const executeOneClickOrder = useCallback(
    async (params: { target: PendingOrderTarget }) => {
      setLoadingStepIndex(0);
      setPlacingOrder(true);
      setOrderError(null);
      try {
        let activeUser = userRef.current;
        if (!activeUser) activeUser = await api.me().catch(() => null);
        const activeUserId = activeUser?.id ?? null;

        const buyNowItems = buildBuyNowItemsForTarget(params.target);
        if (params.target.kind === "buy-now-guest-cart" && (!buyNowItems || buyNowItems.length === 0)) {
          setPlacingOrder(false);
          setOrderError("Your cart is empty.");
          return;
        }

        let defaultAddress: AddressDto | null = null;
        try {
          const addressesResult = activeUserId
            ? await queryClient.fetchQuery({
                queryKey: queryKeys.user(activeUserId).addresses(),
                queryFn: ({ signal }) => api.addresses({ signal }),
                staleTime: cachePolicy.addresses.staleTime,
              })
            : await api.addresses();
          const addresses = addressesResult.addresses;
          defaultAddress = addresses.find((a) => a.isDefault) ?? addresses[0] ?? null;
        } catch {
          defaultAddress = null;
        }

        const orderAddress = buildOrderAddress({
          cached: defaultAddress,
          areaName,
          userName: activeUser?.name,
          phone: activeUser?.phone,
        });

        const fingerprint = orderAttemptFingerprint({
          userId: activeUserId,
          target: params.target.kind,
          buyNowItems: buyNowItems ?? "stored-cart",
          address: orderAddress,
          paymentMethod: "cod",
        });
        const { key } = attemptKeysRef.current.keyFor(fingerprint);

        const receipt = await api.createOrder({
          address: orderAddress,
          paymentMethod: "cod",
          idempotencyKey: key,
          ...(buyNowItems ? { buyNowItems } : {}),
        });

        attemptKeysRef.current.reset();
        if (activeUserId) applyOrderReceipt(queryClient, activeUserId, receipt);

        // Buy-now purchases never touch the stored cart; the guest snapshot is
        // consumed only after the server confirmed the order.
        if (params.target.kind === "buy-now-guest-cart") {
          clearGuestCart();
          setGuestLines([]);
        }
        clearGuestCartMigrationSuppression();
        if (activeUserId) {
          // Preserve any guest cart lines that were not part of this purchase.
          void migrateGuestCart(api, activeUserId)
            .then((result) => {
              if (result.merged > 0) {
                const keys = queryKeys.user(activeUserId);
                void queryClient.invalidateQueries({ queryKey: keys.cartRoot() });
                void queryClient.invalidateQueries({ queryKey: keys.checkoutRoot() });
                void queryClient.invalidateQueries({ queryKey: keys.vouchers() });
                broadcastSync({ type: "cart-mutated", userId: activeUserId });
              }
            })
            .catch(() => undefined);
        }
        triggerOrderSuccess();
      } catch (err) {
        if (!mountedRef.current) return;
        setPlacingOrder(false);
        if (err instanceof ApiError) {
          const definiteFailure =
            err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429 && err.code !== "conflict";
          if (definiteFailure) attemptKeysRef.current.reset();
        }
        setOrderError(err instanceof Error ? err.message : "Could not place order.");
      }
    },
    [api, areaName, queryClient, triggerOrderSuccess],
  );

  const promptGuestQuickAccount = useCallback(
    (target: PendingOrderTarget) => {
      setOrderError(null);
      // Do not migrate the guest cart before a guest buy-now order runs; the
      // order consumes the snapshot and only leftover lines are migrated.
      suppressGuestCartMigration();
      presentQuickAccount({
        skipGuestMigration: true,
        onDismiss: () => clearGuestCartMigrationSuppression(),
        onAuthenticated: () => {
          void executeOneClickOrder({ target });
        },
      });
    },
    [executeOneClickOrder, presentQuickAccount],
  );

  const buyNowProduct = useCallback(
    (product: Product, options: { variantId?: string; quantity?: number } = {}) => {
      const variantId =
        options.variantId ?? (product.hasVariants && product.variants?.length ? product.variants[0].id : undefined);
      const target: PendingOrderTarget = {
        kind: "buy-now-product",
        product,
        variantId,
        quantity: Math.max(1, options.quantity ?? 1),
      };
      if (authenticated && user) {
        void executeOneClickOrder({ target });
      } else {
        promptGuestQuickAccount(target);
      }
    },
    [authenticated, executeOneClickOrder, promptGuestQuickAccount, user],
  );

  const buyNowMiniCart = useCallback(() => {
    if (authenticated && user) {
      void executeOneClickOrder({ target: { kind: "cart" } });
      return;
    }
    const snapshot = readGuestCart();
    if (snapshot.length === 0) {
      setOrderError("Your cart is empty.");
      return;
    }
    promptGuestQuickAccount({ kind: "buy-now-guest-cart", guestSnapshot: snapshot });
  }, [authenticated, executeOneClickOrder, promptGuestQuickAccount, user]);

  const remoteLines: PricedCartLine[] = useMemo(
    () => (cartQuery.data?.groups ?? []).flatMap((group) => group.items),
    [cartQuery.data],
  );

  const displayLines: MiniCartDisplayLine[] = useMemo(() => {
    if (authenticated) {
      return remoteLines.map((line) => ({
        id: line.id,
        productId: line.productId,
        name: line.name,
        image: line.image,
        unitPrice: line.unitPrice,
        quantity: line.quantity,
        subtotal: line.subtotal,
        variantId: line.variantId,
      }));
    }
    return guestLines.map((line) => ({
      id: line.id,
      productId: line.productId,
      name: line.name,
      image: line.image,
      unitPrice: line.unitPrice,
      quantity: line.quantity,
      subtotal: line.unitPrice * line.quantity,
      variantId: line.variantId,
    }));
  }, [authenticated, guestLines, remoteLines]);

  const cartCount = useMemo(
    () => displayLines.reduce((sum, item) => sum + item.quantity, 0),
    [displayLines],
  );

  const miniCartSubtotal = useMemo(
    () => displayLines.reduce((sum, item) => sum + item.subtotal, 0),
    [displayLines],
  );

  const value = useMemo<QuickCommerceContextValue>(
    () => ({
      cartCount,
      cartBouncing,
      openQuickView,
      closeQuickView,
      openMiniCart,
      closeMiniCart,
      addProductToCart,
      buyNowProduct,
      buyNowMiniCart,
    }),
    [
      cartCount,
      cartBouncing,
      openQuickView,
      closeQuickView,
      openMiniCart,
      closeMiniCart,
      addProductToCart,
      buyNowProduct,
      buyNowMiniCart,
    ],
  );

  return (
    <QuickCommerceContext.Provider value={value}>
      {children}

      {/* STEP 3: Snappy Top-Left Quick View Popup (~80% screen) */}
      {quickViewProduct && viewProduct && (
        <div
          className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[2px]"
          onClick={closeQuickView}
          role="dialog"
          aria-modal="true"
          aria-label={viewProduct.name}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="fixed left-3 top-3 z-50 flex max-h-[82vh] w-[84vw] max-w-xl origin-top-left flex-col overflow-hidden rounded-3xl border border-line bg-surface shadow-2xl transition-all duration-150 sm:left-5 sm:top-5"
          >
            <div className="relative h-56 w-full shrink-0 bg-surface-muted sm:h-64">
              <SafeImage
                src={viewProduct.images?.[0]}
                alt={viewProduct.name}
                className="h-full w-full object-cover"
              />
              {discountPercent(viewProduct.regularPrice, viewProduct.salePrice) > 0 && (
                <span className="absolute left-3 top-3 rounded-full bg-brand-500 px-3 py-1 text-xs font-extrabold text-white shadow">
                  -{discountPercent(viewProduct.regularPrice, viewProduct.salePrice)}%
                </span>
              )}
              <button
                type="button"
                onClick={closeQuickView}
                aria-label={t("close")}
                className="absolute right-3 top-3 grid h-9 w-9 place-items-center rounded-full bg-black/65 text-sm font-bold text-white hover:bg-black/80"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-1 flex-col gap-2.5 overflow-y-auto p-5">
              {/* Priority 1: Exceptionally large Price font */}
              <div className="flex flex-wrap items-baseline gap-3">
                <span className="text-3xl font-black tracking-tight text-brand-600 sm:text-4xl">
                  {formatMoney(viewUnitPrice)}
                </span>
                {viewProduct.salePrice && viewProduct.salePrice < viewProduct.regularPrice && (
                  <span className="text-base font-semibold text-ink-faint line-through">
                    {formatMoney(viewProduct.regularPrice)}
                  </span>
                )}
                {viewOutOfStock && (
                  <span className="rounded-full bg-surface-muted px-2.5 py-0.5 text-xs font-bold text-danger">
                    {t("outOfStock")}
                  </span>
                )}
              </div>

              {/* Priority 2: Product Name */}
              <h2 className="text-lg font-extrabold leading-snug text-ink sm:text-xl">
                {viewProduct.name}
              </h2>

              {quickViewDetailQuery.isFetching && (
                <p className="text-[11px] font-medium text-ink-faint" role="status">
                  Checking latest price &amp; availability…
                </p>
              )}

              {viewProduct.hasVariants && variantAttributeNames.length > 0 && (
                <div className="flex flex-col gap-2 rounded-2xl border border-line bg-surface-muted px-3.5 py-2.5">
                  {variantAttributeNames.map((name) => (
                    <div key={name}>
                      <p className="mb-1 text-xs font-semibold text-ink">
                        {name}: <span className="font-normal text-ink-muted">{variantSelection[name] ?? "Choose"}</span>
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {[...new Set((viewProduct.variants ?? []).map((v) => v.attributes?.[name]).filter(Boolean))].map(
                          (value) => (
                            <button
                              key={value}
                              type="button"
                              onClick={() => {
                                setOrderError(null);
                                selectVariantAttribute(name, value as string);
                              }}
                              className={`rounded-lg border px-2.5 py-1 text-xs font-medium ${
                                variantSelection[name] === value
                                  ? "border-brand-500 bg-brand-50 text-brand-700"
                                  : "border-line bg-surface text-ink hover:border-brand-300"
                              }`}
                            >
                              {value}
                            </button>
                          ),
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Priority 3: Dynamic Product Description */}
              {viewProduct.description?.trim() && (
                <div className="mt-1 max-h-24 overflow-y-auto rounded-2xl border border-line bg-surface-muted px-3.5 py-2.5 text-xs leading-relaxed text-ink-muted">
                  <p className="whitespace-pre-line">{viewProduct.description.trim()}</p>
                </div>
              )}

              {orderError && <p className="text-xs font-semibold text-danger">{orderError}</p>}
            </div>

            {/* Bottom-Right Action Buttons */}
            <div className="flex items-center justify-end gap-2.5 border-t border-line bg-surface px-4 py-3.5">
              <button
                type="button"
                disabled={placingOrder || viewOutOfStock || !variantReady}
                onClick={() => {
                  if (!variantReady) {
                    setOrderError("Please choose all options first.");
                    return;
                  }
                  void addProductToCart(viewProduct, { variantId: selectedVariant?.id, quantity: 1 });
                }}
                className={`flex-1 rounded-full border px-5 py-3 text-sm font-bold transition disabled:opacity-50 sm:flex-none sm:px-6 ${
                  justAddedId === viewProduct.id
                    ? "border-brand-500 bg-brand-50 text-brand-700"
                    : "border-line bg-surface-muted text-ink hover:border-ink/30 hover:bg-line/50"
                }`}
              >
                {justAddedId === viewProduct.id ? `✓ ${t("addedToCart")}` : t("addToCart")}
              </button>
              <button
                type="button"
                disabled={placingOrder || viewOutOfStock || !variantReady}
                onClick={() => {
                  if (!variantReady) {
                    setOrderError("Please choose all options first.");
                    return;
                  }
                  buyNowProduct(viewProduct, { variantId: selectedVariant?.id, quantity: 1 });
                }}
                className="flex-1 rounded-full bg-ink px-6 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-ink/90 disabled:opacity-50 sm:flex-none"
              >
                {t("buyNow")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* STEP 4.1: Mini-Cart Popup */}
      {miniCartOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px]"
          onClick={closeMiniCart}
          role="dialog"
          aria-modal="true"
          aria-label={t("yourCart")}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="fixed right-3 top-16 z-50 flex max-h-[80vh] w-[92vw] max-w-md flex-col overflow-hidden rounded-3xl border border-line bg-surface p-5 shadow-2xl sm:right-6"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-extrabold text-ink">🛍️ {t("yourCart")}</h2>
              <button
                type="button"
                onClick={closeMiniCart}
                aria-label={t("close")}
                className="grid h-8 w-8 place-items-center rounded-full bg-surface-muted text-sm font-bold text-ink-muted hover:bg-line"
              >
                ✕
              </button>
            </div>

            {authenticated && cartQuery.isFetching && !cartQuery.data && (
              <p className="mb-2 text-[11px] font-medium text-ink-faint" role="status">
                Loading your cart…
              </p>
            )}

            {displayLines.length === 0 ? (
              <div className="py-10 text-center">
                <p className="text-base font-bold text-ink">{t("cartEmptyTitle")}</p>
                <p className="mt-1 text-xs text-ink-muted">{t("cartEmptyCaption")}</p>
              </div>
            ) : (
              <>
                <div className="flex-1 space-y-3 overflow-y-auto pr-1">
                  {displayLines.map((line) => (
                    <div
                      key={line.id}
                      className="flex items-center gap-3 border-b border-line pb-3 last:border-b-0"
                    >
                      <div className="h-12 w-12 shrink-0 overflow-hidden rounded-xl bg-surface-muted">
                        <SafeImage src={line.image} alt={line.name} className="h-full w-full object-cover" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-bold text-ink">{line.name}</p>
                        <p className="text-xs font-bold text-brand-600">
                          {formatMoney(line.unitPrice)} × {line.quantity} = {formatMoney(line.subtotal)}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void updateLineQuantity(line, line.quantity - 1)}
                          aria-label={t("remove")}
                          className="grid h-7 w-7 place-items-center rounded-lg border border-line bg-surface-muted text-sm font-bold text-ink hover:bg-line"
                        >
                          −
                        </button>
                        <span className="min-w-5 text-center text-xs font-bold text-ink">{line.quantity}</span>
                        <button
                          type="button"
                          onClick={() => void updateLineQuantity(line, line.quantity + 1)}
                          aria-label={t("addToCart")}
                          className="grid h-7 w-7 place-items-center rounded-lg border border-line bg-surface-muted text-sm font-bold text-ink hover:bg-line"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {orderError && <p className="mt-2 text-xs font-semibold text-danger">{orderError}</p>}

                <div className="mt-4 border-t border-line pt-4">
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-xs font-bold text-ink-muted">{t("subtotalExclDelivery")}</span>
                    <span className="text-xl font-black text-ink">{formatMoney(miniCartSubtotal)}</span>
                  </div>
                  <button
                    type="button"
                    disabled={placingOrder}
                    onClick={buyNowMiniCart}
                    className="w-full rounded-2xl bg-brand-500 px-5 py-3.5 text-sm font-extrabold text-white shadow-sm transition hover:bg-brand-600 disabled:opacity-50"
                  >
                    ⚡ {t("buyNow")} · {formatMoney(miniCartSubtotal)}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* STEP 3: "Agent-like" Progressive Loading Overlay */}
      {placingOrder && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4 backdrop-blur-xs"
          role="status"
          aria-live="polite"
        >
          <div className="flex w-full max-w-sm flex-col gap-3.5 rounded-3xl bg-surface p-7 shadow-2xl">
            {orderLoadingSteps.slice(0, loadingStepIndex + 1).map((stepText, idx) => {
              const isCurrent = idx === loadingStepIndex;
              return (
                <div key={stepText} className="flex items-center gap-3.5">
                  {isCurrent ? (
                    <span
                      aria-hidden
                      className="h-6 w-6 shrink-0 animate-spin rounded-full border-2 border-dashed border-brand-500"
                    />
                  ) : (
                    <span
                      aria-hidden
                      className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-emerald-600 text-xs font-black text-white"
                    >
                      ✓
                    </span>
                  )}
                  <span
                    className={
                      isCurrent
                        ? "text-sm font-extrabold text-ink"
                        : "text-sm font-semibold text-ink-muted"
                    }
                  >
                    {stepText}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* STEP 4.2: 1000ms Order Placed Success Overlay with visual timer */}
      {orderSuccessVisible && (
        <div
          className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-4 backdrop-blur-xs"
          role="status"
          aria-live="polite"
        >
          <div className="flex w-full max-w-sm flex-col items-center rounded-3xl bg-surface p-7 text-center shadow-2xl">
            <div className="mb-3 grid h-14 w-14 place-items-center rounded-full bg-emerald-600 text-2xl font-black text-white">
              ✓
            </div>
            <h3 className="text-xl font-extrabold text-ink">{t("orderPlaced")}</h3>
            <p className="mt-1 text-xs text-ink-muted">{t("orderPlacedSub")}</p>
            <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
              <div
                className="h-full bg-emerald-600 transition-all ease-linear"
                style={{
                  width: "100%",
                  animation: "bazarShrinkBar 1000ms linear forwards",
                }}
              />
            </div>
            <style>{`
              @keyframes bazarShrinkBar {
                from { width: 100%; }
                to { width: 0%; }
              }
            `}</style>
          </div>
        </div>
      )}
    </QuickCommerceContext.Provider>
  );
}
