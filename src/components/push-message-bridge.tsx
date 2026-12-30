"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/components/session-provider";
import { listenForBrowserMessages } from "@/lib/firebase-messaging";
import { queryKeys } from "@/lib/queries/keys";
import { extractPushOrderId, pushTargetPath } from "@/lib/queries/push";
import { broadcastSync } from "@/lib/queries/sync";

interface BrowserPushMessage {
  title?: string;
  body?: string;
  data?: Record<string, string>;
}

/**
 * Push → cache bridge.
 *
 * A foreground FCM message (or a background message forwarded by the existing
 * Firebase service worker) invalidates the affected order + orders list and the
 * notifications queries for the signed-in customer, and notifies other tabs.
 * Clicking the browser notification keeps the original navigation contract:
 * order details (with optional return) or the notifications page.
 */
export function PushMessageBridge() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { status, user } = useSession();
  const userId = status === "authenticated" && user ? user.id : null;

  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;

    const handlePush = (message: BrowserPushMessage) => {
      if (!active) return;
      const data = message.data ?? {};
      const orderId = extractPushOrderId(data);

      if (userId) {
        const keys = queryKeys.user(userId);
        void queryClient.invalidateQueries({ queryKey: keys.notificationsRoot() });
        if (orderId) {
          void queryClient.invalidateQueries({ queryKey: keys.order(orderId) });
          void queryClient.invalidateQueries({ queryKey: keys.orders() });
          broadcastSync({ type: "order-updated", userId, orderId });
        } else {
          broadcastSync({ type: "notifications-changed", userId });
        }
      }

      if ("Notification" in window && Notification.permission === "granted") {
        const notice = new Notification(message.title || "Bazar update", {
          body: message.body || "You have a new notification.",
        });
        notice.onclick = () => {
          window.focus();
          router.push(pushTargetPath(data));
          notice.close();
        };
      }
    };

    void listenForBrowserMessages((message) => handlePush(message))
      .then((unsubscribe) => {
        stop = unsubscribe;
      })
      .catch(() => undefined);

    // Background pushes handled by /firebase-messaging-sw.js are forwarded to
    // open tabs so their caches refresh immediately.
    const onServiceWorkerMessage = (event: MessageEvent) => {
      const payload = event.data as { type?: string; title?: string; body?: string; data?: Record<string, string> } | null;
      if (!payload || payload.type !== "bazar:push") return;
      handlePush({ title: payload.title, body: payload.body, data: payload.data });
    };
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", onServiceWorkerMessage);
    }

    return () => {
      active = false;
      stop?.();
      if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", onServiceWorkerMessage);
      }
    };
  }, [queryClient, router, userId]);

  return null;
}
