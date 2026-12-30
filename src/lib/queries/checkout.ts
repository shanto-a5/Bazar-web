"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getBrowserApi } from "@/lib/api/bazar-api";
import type { CheckoutInput, DeliveryMethodId, OrderReceiptDto } from "@/lib/types";
import { queryKeys } from "./keys";
import { cachePolicy } from "./policies";
import { applyOrderReceipt } from "./mutations";
import { shouldRetryQuery } from "./query-client";

export function useEligibleVouchersQuery(userId: string | null) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").vouchers(),
    queryFn: ({ signal }) => api.eligibleVouchers({ signal }),
    ...cachePolicy.vouchers,
    enabled: Boolean(userId),
  });
}

/**
 * Server-authoritative checkout preview for exact inputs. The query key
 * contains delivery method, voucher code and the cart stamp (canonical cart
 * data version + selected line fingerprint), so a preview computed for an older
 * cart or older inputs can never be mistaken for the current calculation.
 */
export function useCheckoutPreviewQuery(
  userId: string | null,
  params: { deliveryMethod: DeliveryMethodId; voucherCode?: string; cartStamp: string },
  options: { enabled?: boolean } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").checkoutPreview(params),
    queryFn: ({ signal }) =>
      api.checkoutPreview({ deliveryMethod: params.deliveryMethod, voucherCode: params.voucherCode }, { signal }),
    ...cachePolicy.checkoutPreview,
    enabled: Boolean(userId) && params.cartStamp !== "none" && (options.enabled ?? true),
    retry: (failureCount, error) => failureCount < 1 && shouldRetryQuery(failureCount, error),
    refetchOnWindowFocus: false,
  });
}

export function useCreateOrderMutation(userId: string | null) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  return useMutation<OrderReceiptDto, unknown, CheckoutInput>({
    mutationKey: ["order-create", userId],
    mutationFn: (input) => api.createOrder(input),
    onSuccess: (receipt) => {
      if (userId) applyOrderReceipt(queryClient, userId, receipt);
    },
  });
}
