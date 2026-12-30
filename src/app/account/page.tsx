"use client";

import Link from "next/link";
import { ProductGrid } from "@/components/product-card";
import { useSession } from "@/components/session-provider";
import { useAddressesQuery, useRecentlyViewedQuery, useWishlistQuery } from "@/lib/queries/account";
import { useUnreadCountQuery } from "@/lib/queries/notifications";
import { useOrdersQuery } from "@/lib/queries/orders";
import { useAuthUserId } from "@/lib/queries/use-auth";

export default function AccountOverviewPage() {
  const { user } = useSession();
  const userId = useAuthUserId();

  const ordersQuery = useOrdersQuery(userId);
  const wishlistQuery = useWishlistQuery(userId);
  const addressesQuery = useAddressesQuery(userId);
  const unreadQuery = useUnreadCountQuery(userId);
  const recentQuery = useRecentlyViewedQuery(userId, 8);

  const ready =
    !ordersQuery.isPending &&
    !wishlistQuery.isPending &&
    !addressesQuery.isPending &&
    !unreadQuery.isPending;
  const counts = {
    orders: ordersQuery.data?.orders.length ?? 0,
    wishlist: wishlistQuery.data?.items.length ?? 0,
    addresses: addressesQuery.data?.addresses.length ?? 0,
    unread: unreadQuery.data?.unreadCount ?? 0,
  };
  const recentProducts = (recentQuery.data?.items ?? []).map((item) => item.product).filter(Boolean);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold text-ink">Hello{user ? `, ${user.name.split(" ")[0]}` : ""}</h1>
        <p className="text-sm text-ink-muted">Manage your orders, saved items and account details.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard href="/account/orders" label="Orders" value={counts.orders} ready={ready} />
        <StatCard href="/account/wishlist" label="Wishlist" value={counts.wishlist} ready={ready} />
        <StatCard href="/account/addresses" label="Addresses" value={counts.addresses} ready={ready} />
        <StatCard href="/account/notifications" label="Unread" value={counts.unread} ready={ready} />
      </div>

      {recentProducts.length > 0 && (
        <section>
          <h2 className="mb-3 font-bold text-ink">Recently viewed</h2>
          <ProductGrid products={recentProducts} />
        </section>
      )}
    </div>
  );
}

function StatCard({ href, label, value, ready }: { href: string; label: string; value: number; ready: boolean }) {
  return (
    <Link href={href} className="rounded-[var(--radius-card)] border border-line bg-surface p-4 transition-colors hover:border-brand-300">
      <p className="text-2xl font-extrabold text-brand-600">{ready ? value.toLocaleString() : "—"}</p>
      <p className="text-xs font-medium uppercase tracking-wide text-ink-faint">{label}</p>
    </Link>
  );
}
