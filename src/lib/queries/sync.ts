/**
 * Cross-tab synchronization.
 *
 * Uses `BroadcastChannel("bazar-sync")` when available and falls back to a
 * timestamped `localStorage` event. Every message carries the originating tab id
 * so a tab never reacts to its own broadcast (no feedback loops).
 */
export const SYNC_CHANNEL_NAME = "bazar-sync";
const FALLBACK_STORAGE_KEY = "bazar.sync.event.v1";

export interface AreaSyncPayload {
  name: string;
  slug: string;
}

export type SyncMessage =
  | { type: "logout"; tabId: string }
  | { type: "session-changed"; tabId: string; userId: string | null }
  | { type: "area-changed"; tabId: string; area: AreaSyncPayload }
  | { type: "cart-mutated"; tabId: string; userId: string }
  | { type: "notifications-changed"; tabId: string; userId: string }
  | { type: "order-updated"; tabId: string; userId: string; orderId: string }
  | { type: "account-changed"; tabId: string; userId: string };

export type SyncMessageInput =
  | { type: "logout" }
  | { type: "session-changed"; userId: string | null }
  | { type: "area-changed"; area: AreaSyncPayload }
  | { type: "cart-mutated"; userId: string }
  | { type: "notifications-changed"; userId: string }
  | { type: "order-updated"; userId: string; orderId: string }
  | { type: "account-changed"; userId: string };

function createTabId(): string {
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export const TAB_ID = createTabId();

let channel: BroadcastChannel | null | undefined;

function getChannel(): BroadcastChannel | null {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
  if (channel === undefined) {
    try {
      channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
    } catch {
      channel = null;
    }
  }
  return channel ?? null;
}

/** For tests: drop the cached channel so a new one is created lazily. */
export function resetSyncChannelForTests(): void {
  try {
    channel?.close();
  } catch {
    /* ignore */
  }
  channel = undefined;
}

export function broadcastSync(input: SyncMessageInput): void {
  if (typeof window === "undefined") return;
  const message = { ...input, tabId: TAB_ID } as SyncMessage;
  const bus = getChannel();
  if (bus) {
    try {
      bus.postMessage(message);
      return;
    } catch {
      /* fall through to storage */
    }
  }
  try {
    window.localStorage.setItem(
      FALLBACK_STORAGE_KEY,
      JSON.stringify({ ...message, nonce: `${Date.now()}_${Math.random()}` }),
    );
  } catch {
    /* storage unavailable: same-tab state still updates */
  }
}

export function subscribeToSync(handler: (message: SyncMessage) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onMessage = (event: MessageEvent) => {
    const message = event.data as SyncMessage | null;
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.tabId === TAB_ID) return;
    handler(message);
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== FALLBACK_STORAGE_KEY || !event.newValue) return;
    try {
      const message = JSON.parse(event.newValue) as SyncMessage;
      if (!message || message.tabId === TAB_ID) return;
      handler(message);
    } catch {
      /* ignore malformed event */
    }
  };
  const bus = getChannel();
  if (bus) bus.addEventListener("message", onMessage);
  window.addEventListener("storage", onStorage);
  return () => {
    if (bus) bus.removeEventListener("message", onMessage);
    window.removeEventListener("storage", onStorage);
  };
}
