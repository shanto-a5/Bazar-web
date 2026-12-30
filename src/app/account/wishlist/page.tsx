"use client";

import { useState } from "react";
import Link from "next/link";
import { SafeImage } from "@/components/safe-image";
import { Button, EmptyState, Spinner } from "@/components/ui";
import { effectivePrice, formatMoney } from "@/lib/format";
import { useAuthUserId } from "@/lib/queries/use-auth";
import { useWishlistMutations, useWishlistQuery } from "@/lib/queries/account";

export default function WishlistPage() {
  const userId = useAuthUserId();
  const wishlistQuery = useWishlistQuery(userId);
  const mutations = useWishlistMutations(userId);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const items = wishlistQuery.data?.items ?? null;

  async function remove(productId: string) {
    setBusyId(productId);
    setError(null);
    try {
      await mutations.remove.mutateAsync(productId);
    } catch {
      setError("Could not remove the item. Please try again.");
    } finally {
      setBusyId(null);
    }
  }

  if (wishlistQuery.isError && !items) {
    return (
      <EmptyState
        title="Something went wrong"
        description="Could not load your wishlist."
        action={
          <Button variant="outline" size="sm" onClick={() => void wishlistQuery.refetch()}>
            Try again
          </Button>
        }
      />
    );
  }
  if (!items) {
    return (
      <div className="flex justify-center py-20">
        <Spinner className="text-brand-500" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <h1 className="text-2xl font-bold text-ink">Wishlist</h1>
      {error && <p className="text-sm text-danger">{error}</p>}
      {wishlistQuery.isFetching && items.length > 0 && (
        <p className="text-xs text-ink-faint" role="status">Refreshing…</p>
      )}
      {items.length === 0 ? (
        <EmptyState
          title="Your wishlist is empty"
          description="Save products you love and find them here."
          action={<Link href="/catalogue" className="text-sm font-semibold text-brand-600 hover:underline">Browse products</Link>}
        />
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {items.map((item) => (
            <div key={item.productId} className="flex flex-col overflow-hidden rounded-[var(--radius-card)] border border-line bg-surface">
              <Link href={`/product/${item.productId}`} className="aspect-square overflow-hidden bg-surface-muted">
                <SafeImage src={item.product?.images?.[0] ?? null} alt={item.product?.name ?? ""} className="h-full w-full" />
              </Link>
              <div className="flex flex-1 flex-col gap-1 p-3">
                <Link href={`/product/${item.productId}`} className="line-clamp-2 text-sm font-medium text-ink hover:text-brand-600">
                  {item.product?.name ?? ""}
                </Link>
                {item.product && <p className="text-sm font-semibold text-brand-600">{formatMoney(effectivePrice(item.product))}</p>}
                {!item.available && <p className="text-xs font-medium text-danger">Currently unavailable</p>}
                <Button variant="outline" size="sm" className="mt-2" disabled={busyId === item.productId} onClick={() => remove(item.productId)}>
                  Remove
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
