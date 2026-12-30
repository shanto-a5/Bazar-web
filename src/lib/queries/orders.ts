"use client";

import { useQuery } from "@tanstack/react-query";
import { getBrowserApi } from "@/lib/api/bazar-api";
import { queryKeys } from "./keys";
import { ACTIVE_ORDER_POLL_INTERVAL_MS, cachePolicy } from "./policies";

const TERMINAL_ORDER_STATUSES = new Set([
  "delivered",
  "cancelled",
  "returned",
  "refunded",
  "partially_returned",
]);

export function isActiveOrderStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return !TERMINAL_ORDER_STATUSES.has(status);
}

function pushPermissionGranted(): boolean {
  if (typeof window === "undefined" || !("Notification" in window)) return false;
  return Notification.permission === "granted";
}

export function useOrdersQuery(userId: string | null) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").orders(),
    queryFn: ({ signal }) => api.orders({ signal }),
    ...cachePolicy.orders,
    enabled: Boolean(userId),
  });
}

/**
 * Order detail with a controlled polling fallback: while viewing an active
 * order and browser push is NOT granted, the query refetches every 45s only
 * while the tab is visible; it stops for terminal statuses. With push granted,
 * push invalidation + focus refetch keep it current without polling.
 */
export function useOrderDetailQuery(
  userId: string | null,
  id: string,
  options: { enabled?: boolean; initialData?: import("@/lib/types").OrderDetailDto } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").order(id),
    queryFn: ({ signal }) => api.order(id, { signal }),
    ...cachePolicy.order,
    enabled: Boolean(userId) && Boolean(id) && (options.enabled ?? true),
    ...(options.initialData ? { initialData: options.initialData } : {}),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      if (!isActiveOrderStatus(data.order.status)) return false;
      if (pushPermissionGranted()) return false;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
      return ACTIVE_ORDER_POLL_INTERVAL_MS;
    },
    refetchIntervalInBackground: false,
  });
}
