"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, Badge, Button, cn } from "@/components/ui";
import { useQuickAccount } from "@/components/quick-account";
import { useQuickCommerce } from "@/components/quick-commerce";
import { useSession } from "@/components/session-provider";
import { ApiError } from "@/lib/api/client";
import { beginProductView, endProductView, trackEvent } from "@/lib/analytics";
import { effectivePrice, formatMoney } from "@/lib/format";
import { useWishlistMutations, useWishlistQuery } from "@/lib/queries/account";
import { useCartMutations } from "@/lib/queries/cart";
import { useAuthUserId } from "@/lib/queries/use-auth";
import type { Product, ProductVariant } from "@/lib/types";

export function ProductPurchase({
  product,
  availableStock,
}: {
  product: Product;
  availableStock: number;
}) {
  const router = useRouter();
  const { status, user } = useSession();
  const userId = useAuthUserId();
  const { present } = useQuickAccount();
  const { buyNowProduct } = useQuickCommerce();
  const cartMutations = useCartMutations(userId);
  const wishlistQuery = useWishlistQuery(userId);
  const wishlistMutations = useWishlistMutations(userId);

  const attributeNames = useMemo(() => {
    if (!product.hasVariants) return [];
    const names = new Set<string>();
    for (const variant of product.variants) {
      for (const key of Object.keys(variant.attributes ?? {})) names.add(key);
    }
    return [...names];
  }, [product]);

  const [selection, setSelection] = useState<Record<string, string>>({});
  const [quantity, setQuantity] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const selectedVariant: ProductVariant | undefined = useMemo(() => {
    if (!product.hasVariants) return undefined;
    const complete = attributeNames.every((name) => selection[name]);
    if (!complete) return undefined;
    return product.variants.find((variant) =>
      attributeNames.every((name) => variant.attributes?.[name] === selection[name]),
    );
  }, [attributeNames, product, selection]);

  const variantReady = !product.hasVariants || Boolean(selectedVariant);
  const unitPrice = selectedVariant?.price && selectedVariant.price > 0
    ? selectedVariant.price
    : effectivePrice(product);
  const variantStock = selectedVariant ? selectedVariant.stock : availableStock;
  const maxQuantity = Math.max(1, variantStock);
  const outOfStock = variantStock <= 0;
  const saved = status === "authenticated" && Boolean(wishlistQuery.data?.items.some((item) => item.productId === product.id));
  const wishlistBusy = wishlistMutations.add.isPending || wishlistMutations.remove.isPending;
  const sessionBusy = status === "loading" || status === "reconnecting";

  // Active product-view tracking: counts only while the page is visible and
  // ends exactly once on unmount/navigation.
  useEffect(() => {
    beginProductView(product.id, product.categoryId);
    return () => endProductView();
  }, [product.id, product.categoryId]);

  function requireAuth(): boolean {
    if (status === "authenticated") return true;
    router.push(`/login?next=${encodeURIComponent(`/product/${product.id}`)}`);
    return false;
  }

  /**
   * Adds the selected line to the cart (and nothing else). Runs after the
   * session exists — immediately for a signed-in shopper, or as the deferred
   * continuation of the phone-only prompt for a guest.
   */
  async function commitAddToCart() {
    setBusy(true);
    setError(null);
    try {
      await cartMutations.addItem.mutateAsync({
        productId: product.id,
        quantity,
        variantId: selectedVariant?.id,
      });
      trackEvent("product_added_to_cart", {
        productId: product.id,
        categoryId: product.categoryId,
        metadata: {
          quantity,
          variantId: selectedVariant?.id ?? null,
          source: "add_to_cart",
        },
      });
      setNotice("Added to cart.");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not add to cart.");
    } finally {
      setBusy(false);
    }
  }

  function addToCart() {
    setError(null);
    setNotice(null);
    if (product.hasVariants && !selectedVariant) {
      setError("Please choose all options first.");
      return;
    }
    if (sessionBusy) return;
    if (status === "authenticated") {
      void commitAddToCart();
      return;
    }
    present({ onAuthenticated: () => void commitAddToCart() });
  }

  /**
   * Buy Now purchases only the selected product/quantity through a dedicated
   * buy-now order (server-priced `buyNowItems`); it never adds to or clears the
   * customer's stored cart and never orders unrelated cart lines.
   */
  function buyNow() {
    setError(null);
    setNotice(null);
    if (product.hasVariants && !selectedVariant) {
      setError("Please choose all options first.");
      return;
    }
    if (outOfStock) return;
    if (sessionBusy) return;
    trackEvent("product_added_to_cart", {
      productId: product.id,
      categoryId: product.categoryId,
      metadata: {
        quantity,
        variantId: selectedVariant?.id ?? null,
        source: "buy_now",
      },
    });
    buyNowProduct(product, { variantId: selectedVariant?.id, quantity });
  }

  async function toggleWishlist() {
    if (!requireAuth()) return;
    setBusy(true);
    setError(null);
    try {
      if (saved) await wishlistMutations.remove.mutateAsync(product.id);
      else await wishlistMutations.add.mutateAsync(product.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not update wishlist.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {attributeNames.map((name) => (
        <div key={name}>
          <p className="mb-2 text-sm font-semibold text-ink">
            {name}: <span className="font-normal text-ink-muted">{selection[name] ?? "Choose"}</span>
          </p>
          <div className="flex flex-wrap gap-2">
            {[...new Set(product.variants.map((v) => v.attributes?.[name]).filter(Boolean))].map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setSelection((prev) => ({ ...prev, [name]: value as string }))}
                className={cn(
                  "rounded-lg border px-3 py-1.5 text-sm",
                  selection[name] === value
                    ? "border-brand-500 bg-brand-50 text-brand-700"
                    : "border-line bg-surface text-ink hover:border-brand-300",
                )}
              >
                {value}
              </button>
            ))}
          </div>
        </div>
      ))}

      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold text-ink">Price</span>
        <span className="text-2xl font-extrabold text-brand-600">{formatMoney(unitPrice)}</span>
      </div>

      <div className="flex items-center gap-3">
        <span className="text-sm font-semibold text-ink">Quantity</span>
        <div className="inline-flex items-center rounded-full border border-line">
          <button
            type="button"
            className="grid h-9 w-9 place-items-center text-lg text-ink-muted disabled:opacity-40"
            onClick={() => setQuantity((q) => Math.max(1, q - 1))}
            disabled={quantity <= 1}
            aria-label="Decrease quantity"
          >
            −
          </button>
          <span className="w-10 text-center text-sm font-semibold">{quantity}</span>
          <button
            type="button"
            className="grid h-9 w-9 place-items-center text-lg text-ink-muted disabled:opacity-40"
            onClick={() => setQuantity((q) => Math.min(maxQuantity, q + 1))}
            disabled={quantity >= maxQuantity}
            aria-label="Increase quantity"
          >
            +
          </button>
        </div>
        {!outOfStock && variantStock <= (product.lowStockThreshold || 5) && (
          <Badge tone="accent">Only {variantStock} left</Badge>
        )}
      </div>

      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          size="lg"
          fullWidth
          disabled={busy || outOfStock || !variantReady || sessionBusy}
          onClick={addToCart}
        >
          {busy ? "Adding…" : "Add to cart"}
        </Button>
        <Button
          size="lg"
          fullWidth
          variant="outline"
          disabled={busy || outOfStock || !variantReady || sessionBusy}
          onClick={buyNow}
        >
          Buy now
        </Button>
      </div>

      <Button variant="ghost" onClick={toggleWishlist} disabled={busy || wishlistBusy} className="self-start">
        {saved ? "♥ Saved to wishlist" : "♡ Save to wishlist"}
      </Button>

      {user && !user.hasPassword && (
        <Alert tone="info">
          You are signed in with a quick account. Set a password in{" "}
          <a href="/account" className="underline">your account</a> to secure it.
        </Alert>
      )}
    </div>
  );
}
