/** Helpers for parsing push payloads (foreground FCM messages and SW postMessages). */

export function extractPushOrderId(data?: Record<string, string> | null): string | null {
  if (!data) return null;
  const candidate = data.orderId || data.order_id || "";
  const trimmed = String(candidate).trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
}

/** Same navigation contract as the service worker: order (with optional return) or notifications. */
export function pushTargetPath(data?: Record<string, string> | null): string {
  const orderId = extractPushOrderId(data);
  const returnId = data?.returnId ? String(data.returnId) : "";
  if (returnId && orderId) {
    return `/account/orders/${encodeURIComponent(orderId)}?return=${encodeURIComponent(returnId)}`;
  }
  if (orderId) return `/account/orders/${encodeURIComponent(orderId)}`;
  return "/account/notifications";
}
