"use client";

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/components/session-provider";
import { queryKeys } from "@/lib/queries/keys";
import { subscribeToSync } from "@/lib/queries/sync";

/**
 * Applies cross-tab sync messages from other tabs to this tab's query cache.
 * Session/logout and area messages are handled by SessionProvider and
 * AreaProvider respectively; this bridge handles data invalidation.
 */
export function SyncBridge() {
  const queryClient = useQueryClient();
  const { status, user } = useSession();
  const userId = status === "authenticated" && user ? user.id : null;

  useEffect(() => {
    return subscribeToSync((message) => {
      if (!userId) return;
      const keys = queryKeys.user(userId);
      switch (message.type) {
        case "cart-mutated":
          if (message.userId !== userId) return;
          void queryClient.invalidateQueries({ queryKey: keys.cartRoot() });
          void queryClient.invalidateQueries({ queryKey: keys.checkoutRoot() });
          void queryClient.invalidateQueries({ queryKey: keys.vouchers() });
          break;
        case "notifications-changed":
          if (message.userId !== userId) return;
          void queryClient.invalidateQueries({ queryKey: keys.notificationsRoot() });
          break;
        case "order-updated":
          if (message.userId !== userId) return;
          void queryClient.invalidateQueries({ queryKey: keys.order(message.orderId) });
          void queryClient.invalidateQueries({ queryKey: keys.orders() });
          void queryClient.invalidateQueries({ queryKey: keys.notificationsRoot() });
          break;
        case "account-changed":
          if (message.userId !== userId) return;
          void queryClient.invalidateQueries({ queryKey: keys.follows() });
          void queryClient.invalidateQueries({ queryKey: keys.addresses() });
          void queryClient.invalidateQueries({ queryKey: keys.wishlist() });
          break;
        default:
          break;
      }
    });
  }, [queryClient, userId]);

  return null;
}
