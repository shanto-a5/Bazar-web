import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { BazarApi } from "@/lib/api/bazar-api";
import {
  GUEST_CART_KEY,
  addGuestCartLine,
  buildGuestCartMergePlan,
  clearGuestCart,
  migrateGuestCart,
  readGuestCart,
  writeGuestCart,
} from "@/lib/guest-cart";
import { OrderAttemptKeys, createIdempotencyKey, orderAttemptFingerprint } from "@/lib/idempotency";
import { decodeAreaCookie, encodeAreaCookie, readAreaCookie, writeAreaCookie } from "@/lib/area-cookie";
import { SYNC_CHANNEL_NAME, TAB_ID, broadcastSync, resetSyncChannelForTests, subscribeToSync } from "@/lib/queries/sync";
import { extractPushOrderId, pushTargetPath } from "@/lib/queries/push";
import { useDebouncedValue } from "@/lib/queries/use-debounced-value";

beforeEach(() => {
  clearGuestCart();
  resetSyncChannelForTests();
});

describe("guest cart and migration", () => {
  it("stores guest lines under bazar.guest_cart.v1 and merges duplicate variants", () => {
    addGuestCartLine({ productId: "p1", name: "Lamp", unitPrice: 500, quantity: 1 });
    addGuestCartLine({ productId: "p1", name: "Lamp", unitPrice: 500, quantity: 2 });
    addGuestCartLine({ productId: "p1", name: "Lamp", unitPrice: 500, variantId: "v2", quantity: 1 });
    const stored = JSON.parse(window.localStorage.getItem(GUEST_CART_KEY) ?? "[]");
    expect(stored).toHaveLength(2);
    const base = stored.find((line: { variantId?: string }) => !line.variantId);
    expect(base.quantity).toBe(3);
    expect(readGuestCart().find((line) => line.variantId === "v2")?.quantity).toBe(1);
  });

  it("sends only productId, variantId and quantity when building a merge plan", () => {
    writeGuestCart([
      { id: "g1", productId: "p1", name: "Secret Name", image: "img", unitPrice: 9999, quantity: 2, variantId: "v1" },
      { id: "g2", productId: "p2", name: "Another", unitPrice: 10, quantity: 1 },
      { id: "g3", productId: "p1", name: "Dup", unitPrice: 1, quantity: 1, variantId: "v1" },
    ]);
    const plan = buildGuestCartMergePlan(readGuestCart());
    expect(plan).toEqual([
      { productId: "p1", variantId: "v1", quantity: 3 },
      { productId: "p2", quantity: 1 },
    ]);
    for (const line of plan) {
      expect(Object.keys(line).sort()).toEqual(line.variantId ? ["productId", "quantity", "variantId"] : ["productId", "quantity"]);
      expect(JSON.stringify(line)).not.toContain("9999");
      expect(JSON.stringify(line)).not.toContain("Secret Name");
    }
  });

  it("removes only accepted lines on partial failure and never resends merged lines", async () => {
    writeGuestCart([
      { id: "g1", productId: "ok-1", name: "A", unitPrice: 100, quantity: 1 },
      { id: "g2", productId: "fail-2", name: "B", unitPrice: 200, quantity: 2 },
      { id: "g3", productId: "ok-3", name: "C", unitPrice: 300, quantity: 1 },
    ]);
    const addCartItem = vi.fn(async (line: { productId: string }) => {
      if (line.productId === "fail-2") throw new Error("out of stock");
      return { cart: {} };
    });
    const api = { addCartItem } as unknown as BazarApi;

    const result = await migrateGuestCart(api, "user-1");
    expect(result).toEqual({ merged: 2, failed: 1, remaining: 1 });
    expect(readGuestCart().map((line) => line.productId)).toEqual(["fail-2"]);
    expect(addCartItem).toHaveBeenCalledTimes(3);
    for (const [sent] of addCartItem.mock.calls) {
      expect(Object.keys(sent).sort()).toEqual(["productId", "quantity"]);
    }

    // A retry only sends the failed line; already merged lines are not duplicated.
    addCartItem.mockClear();
    addCartItem.mockResolvedValue({ cart: {} });
    const retry = await migrateGuestCart(api, "user-1");
    expect(retry).toEqual({ merged: 1, failed: 0, remaining: 0 });
    expect(addCartItem).toHaveBeenCalledTimes(1);
    expect(addCartItem).toHaveBeenCalledWith({ productId: "fail-2", quantity: 2 });
    expect(readGuestCart()).toEqual([]);
  });

  it("deduplicates concurrent migrations for the same user", async () => {
    writeGuestCart([{ id: "g1", productId: "p1", name: "A", unitPrice: 1, quantity: 1 }]);
    let resolveAdd: (value: unknown) => void = () => undefined;
    const addCartItem = vi.fn(() => new Promise((resolve) => (resolveAdd = resolve)));
    const api = { addCartItem } as unknown as BazarApi;

    const first = migrateGuestCart(api, "user-2");
    const second = migrateGuestCart(api, "user-2");
    expect(addCartItem).toHaveBeenCalledTimes(1);
    resolveAdd({ cart: {} });
    await Promise.all([first, second]);
    expect(addCartItem).toHaveBeenCalledTimes(1);
  });
});

describe("order attempt idempotency", () => {
  it("reuses one key per attempt fingerprint and rotates on change or reset", () => {
    const keys = new OrderAttemptKeys();
    const fingerprint = orderAttemptFingerprint({ address: "a", paymentMethod: "cod", cart: "stamp-1" });
    const first = keys.keyFor(fingerprint);
    const retry = keys.keyFor(fingerprint);
    expect(first.reused).toBe(false);
    expect(retry.reused).toBe(true);
    expect(retry.key).toBe(first.key);
    expect(first.key.startsWith("web_")).toBe(true);

    const changed = keys.keyFor(orderAttemptFingerprint({ address: "a", paymentMethod: "cod", cart: "stamp-2" }));
    expect(changed.key).not.toBe(first.key);
    expect(changed.reused).toBe(false);

    keys.reset();
    const afterReset = keys.keyFor(orderAttemptFingerprint({ address: "a", paymentMethod: "cod", cart: "stamp-2" }));
    expect(afterReset.key).not.toBe(changed.key);
    expect(createIdempotencyKey()).not.toBe(createIdempotencyKey());
  });
});

describe("area cookie", () => {
  it("round-trips canonical slugs including Bangla and spaces", () => {
    expect(decodeAreaCookie(encodeAreaCookie("dhanmondi"))).toBe("dhanmondi");
    expect(decodeAreaCookie(encodeAreaCookie("নজরপুর"))).toBe("নজরপুর");
    expect(decodeAreaCookie(encodeAreaCookie("  uttara  "))).toBe("uttara");
    expect(decodeAreaCookie("%E0%A4%A")).toBeNull();
    expect(decodeAreaCookie("x".repeat(121))).toBeNull();
    expect(decodeAreaCookie(undefined)).toBeNull();
  });

  it("writes and clears the non-sensitive area cookie", () => {
    writeAreaCookie("dhanmondi");
    expect(readAreaCookie()).toBe("dhanmondi");
    expect(document.cookie).toContain("bazar.area=dhanmondi");
    writeAreaCookie(null);
    expect(readAreaCookie()).toBeNull();
  });
});

describe("cross-tab sync", () => {
  it("delivers messages from other tabs and ignores its own tab", () => {
    const received: unknown[] = [];
    const unsubscribe = subscribeToSync((message) => received.push(message));

    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "bazar.sync.event.v1",
        newValue: JSON.stringify({ type: "logout", tabId: "other-tab", nonce: "1" }),
      }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "bazar.sync.event.v1",
        newValue: JSON.stringify({ type: "logout", tabId: TAB_ID, nonce: "2" }),
      }),
    );
    unsubscribe();

    expect(received).toEqual([{ type: "logout", tabId: "other-tab", nonce: "1" }]);
  });

  it("falls back to localStorage events carrying the tab id when BroadcastChannel is unavailable", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    resetSyncChannelForTests();
    try {
      broadcastSync({ type: "area-changed", area: { name: "Dhanmondi", slug: "dhanmondi" } });
      const raw = window.localStorage.getItem("bazar.sync.event.v1");
      expect(raw).toBeTruthy();
      const message = JSON.parse(raw as string);
      expect(message.type).toBe("area-changed");
      expect(message.tabId).toBe(TAB_ID);
      expect(message.area).toEqual({ name: "Dhanmondi", slug: "dhanmondi" });
      expect(SYNC_CHANNEL_NAME).toBe("bazar-sync");
    } finally {
      vi.unstubAllGlobals();
      resetSyncChannelForTests();
    }
  });
});

describe("push payload helpers", () => {
  it("extracts order ids from both field spellings and builds the navigation path", () => {
    expect(extractPushOrderId({ orderId: "o1" })).toBe("o1");
    expect(extractPushOrderId({ order_id: "o2" })).toBe("o2");
    expect(extractPushOrderId({ orderId: "   " })).toBeNull();
    expect(extractPushOrderId(null)).toBeNull();
    expect(pushTargetPath({ orderId: "o1" })).toBe("/account/orders/o1");
    expect(pushTargetPath({ orderId: "o1", returnId: "r1" })).toBe("/account/orders/o1?return=r1");
    expect(pushTargetPath({})).toBe("/account/notifications");
  });
});

describe("debounced value", () => {
  it("only updates after the value stays stable for the delay", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ value }) => useDebouncedValue(value, 300), {
      initialProps: { value: "standard" },
    });
    expect(result.current).toBe("standard");

    rerender({ value: "express" });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current).toBe("standard");

    rerender({ value: "standard" });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(result.current).toBe("standard");

    rerender({ value: "express" });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.current).toBe("express");
  });
});
