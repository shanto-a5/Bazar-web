/**
 * Shared cache mutations + invalidation helpers.
 *
 * Mutations update the shared cache from the server's authoritative response
 * (never from guessed prices/stock) and invalidate only the queries affected by
 * that mutation.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { OrderDetailDto, OrderReceiptDto, PricedCart } from "@/lib/types";
import { canonicalCartKey, isCanonicalCartKey, isUserQueryKey, queryKeys } from "./keys";
import { broadcastSync } from "./sync";

/** Cancel + remove every private query entry (optionally keeping one user's). */
export function clearPrivateCache(queryClient: QueryClient, keepUserId?: string | null): void {
  const shouldDrop = (queryKey: readonly unknown[]) =>
    isUserQueryKey(queryKey) && (keepUserId == null || queryKey[1] !== keepUserId);
  void queryClient.cancelQueries({ predicate: (query) => shouldDrop(query.queryKey) });
  queryClient.removeQueries({ predicate: (query) => shouldDrop(query.queryKey) });
}

/** Cancel all in-flight private queries (e.g. while logging out). */
export async function cancelPrivateQueries(queryClient: QueryClient): Promise<void> {
  await queryClient.cancelQueries({ predicate: (query) => isUserQueryKey(query.queryKey) });
}

/**
 * Apply a server-returned cart snapshot to the canonical cart entry and
 * invalidate every differently-priced cart variant (express/voucher), the
 * checkout previews and voucher quotes. Never merges snapshots priced with
 * different delivery/voucher inputs into the same key.
 */
export function applyCartSnapshot(queryClient: QueryClient, userId: string, cart: PricedCart): void {
  const keys = queryKeys.user(userId);
  queryClient.setQueryData(canonicalCartKey(userId), cart);
  void queryClient.invalidateQueries({
    queryKey: keys.cartRoot(),
    predicate: (query) => !isCanonicalCartKey(query.queryKey, userId),
  });
  void queryClient.invalidateQueries({ queryKey: keys.checkoutRoot() });
  void queryClient.invalidateQueries({ queryKey: keys.vouchers() });
}

/** Mark cart data stale without overwriting it (e.g. after a cross-tab change). */
export function invalidateCart(queryClient: QueryClient, userId: string): void {
  const keys = queryKeys.user(userId);
  void queryClient.invalidateQueries({ queryKey: keys.cartRoot() });
  void queryClient.invalidateQueries({ queryKey: keys.checkoutRoot() });
  void queryClient.invalidateQueries({ queryKey: keys.vouchers() });
}

/**
 * Order placement succeeded on the server: seed the order detail from the
 * receipt, sync the shared cart from the receipt's live cart snapshot,
 * invalidate the orders list and notifications, and notify other tabs.
 */
export function applyOrderReceipt(queryClient: QueryClient, userId: string, receipt: OrderReceiptDto): void {
  const keys = queryKeys.user(userId);
  if (receipt.cart) {
    applyCartSnapshot(queryClient, userId, receipt.cart);
    broadcastSync({ type: "cart-mutated", userId });
  } else {
    invalidateCart(queryClient, userId);
  }
  const detail: OrderDetailDto = {
    order: receipt.order,
    sellerOrders: receipt.sellerOrders,
    payment: receipt.payment ? [receipt.payment] : [],
  };
  queryClient.setQueryData(keys.order(receipt.order.id), detail);
  void queryClient.invalidateQueries({ queryKey: keys.orders() });
  void queryClient.invalidateQueries({ queryKey: keys.notificationsRoot() });
  broadcastSync({ type: "order-updated", userId, orderId: receipt.order.id });
  broadcastSync({ type: "notifications-changed", userId });
}
