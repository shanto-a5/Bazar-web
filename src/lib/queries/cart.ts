"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getBrowserApi } from "@/lib/api/bazar-api";
import type { DeliveryMethodId, PricedCart } from "@/lib/types";
import { canonicalCartKey, queryKeys } from "./keys";
import { cachePolicy } from "./policies";
import { applyCartSnapshot, invalidateCart } from "./mutations";
import { broadcastSync } from "./sync";

export function useCartQuery(
  userId: string | null,
  params: { deliveryMethod?: DeliveryMethodId; voucher?: string } = {},
  options: { enabled?: boolean; keepPreviousData?: boolean } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").cart({
      deliveryMethod: params.deliveryMethod ?? "standard",
      voucher: params.voucher,
    }),
    queryFn: ({ signal }) => api.cart(params.deliveryMethod ?? "standard", params.voucher, { signal }),
    ...cachePolicy.cart,
    enabled: Boolean(userId) && (options.enabled ?? true),
    ...(options.keepPreviousData ? { placeholderData: keepPreviousData } : {}),
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
}

/**
 * Cart mutations. All cart mutations for one customer share a mutation `scope`
 * so TanStack Query serializes them: a slower earlier request can never
 * overwrite the result of a newer one. Every success replaces the canonical
 * cart snapshot with the server's response and invalidates priced variants,
 * checkout previews and voucher quotes.
 */
export function useCartMutations(userId: string | null) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  const scope = { id: `cart-${userId ?? "anonymous"}` };

  const onSuccess = (updated: PricedCart) => {
    if (!userId) return;
    applyCartSnapshot(queryClient, userId, updated);
    broadcastSync({ type: "cart-mutated", userId });
  };

  const onError = () => {
    if (!userId) return;
    invalidateCart(queryClient, userId);
  };

  const addItem = useMutation({
    scope,
    mutationFn: (input: { productId: string; quantity?: number; variantId?: string }) => api.addCartItem(input),
    onSuccess,
    onError,
  });

  const updateItem = useMutation({
    scope,
    mutationFn: (input: { itemId: string; quantity?: number; selected?: boolean }) =>
      api.patchCartItem(input.itemId, { quantity: input.quantity, selected: input.selected }),
    onSuccess,
    onError,
  });

  const removeItem = useMutation({
    scope,
    mutationFn: (itemId: string) => api.removeCartItem(itemId),
    onSuccess,
    onError,
  });

  const clearCart = useMutation({
    scope,
    mutationFn: () => api.clearCart(),
    onSuccess,
    onError,
  });

  const selectLines = useMutation({
    scope,
    mutationFn: (input: { selected: boolean; sellerId?: string }) => api.selectCartLines(input),
    onSuccess,
    onError,
  });

  return { addItem, updateItem, removeItem, clearCart, selectLines };
}

/** Optimistically refresh the canonical cart when entering the cart/mini-cart. */
export function refreshCart(queryClient: ReturnType<typeof useQueryClient>, userId: string | null): void {
  if (!userId) return;
  void queryClient.invalidateQueries({ queryKey: canonicalCartKey(userId) });
}
