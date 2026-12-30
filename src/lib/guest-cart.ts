/**
 * Guest cart storage + safe migration into the authenticated server cart.
 *
 * Guest lines are display-only snapshots: they carry a price so the mini-cart
 * can render before login, but migration NEVER sends prices, names or images to
 * the server. Only `productId`, optional `variantId` and `quantity` are sent;
 * the backend re-resolves availability and prices every line.
 */
import type { BazarApi } from "@/lib/api/bazar-api";
import type { BuyNowItemInput } from "@/lib/types";

export const GUEST_CART_KEY = "bazar.guest_cart.v1";
export const GUEST_CART_EVENT = "bazar:guest-cart-changed";

export interface GuestCartLine {
  id: string;
  productId: string;
  name: string;
  image?: string;
  unitPrice: number;
  quantity: number;
  variantId?: string;
}

function isBrowser(): boolean {
  return typeof window !== "undefined";
}

function notifyGuestCartChanged(): void {
  if (!isBrowser()) return;
  try {
    window.dispatchEvent(new Event(GUEST_CART_EVENT));
  } catch {
    /* no-op */
  }
}

function sanitizeLines(input: unknown): GuestCartLine[] {
  if (!Array.isArray(input)) return [];
  const lines: GuestCartLine[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const productId = typeof item.productId === "string" ? item.productId.trim() : "";
    if (!productId) continue;
    const quantity = Math.min(99, Math.max(1, Math.floor(Number(item.quantity) || 0)));
    const variantId = typeof item.variantId === "string" && item.variantId.trim() ? item.variantId.trim() : undefined;
    const unitPrice = Number.isFinite(Number(item.unitPrice)) ? Number(item.unitPrice) : 0;
    lines.push({
      id: typeof item.id === "string" && item.id ? item.id : `guest_${productId}_${variantId ?? "base"}`,
      productId,
      name: typeof item.name === "string" ? item.name : "",
      image: typeof item.image === "string" ? item.image : undefined,
      unitPrice,
      quantity,
      variantId,
    });
  }
  return mergeDuplicateLines(lines);
}

function lineKey(line: { productId: string; variantId?: string }): string {
  return `${line.productId}:${line.variantId ?? "base"}`;
}

function mergeDuplicateLines(lines: GuestCartLine[]): GuestCartLine[] {
  const map = new Map<string, GuestCartLine>();
  for (const line of lines) {
    const key = lineKey(line);
    const existing = map.get(key);
    if (existing) {
      existing.quantity = Math.min(99, existing.quantity + line.quantity);
    } else {
      map.set(key, { ...line });
    }
  }
  return [...map.values()];
}

export function readGuestCart(): GuestCartLine[] {
  if (!isBrowser()) return [];
  try {
    const raw = window.localStorage.getItem(GUEST_CART_KEY);
    if (!raw) return [];
    return sanitizeLines(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function writeGuestCart(lines: GuestCartLine[]): void {
  if (!isBrowser()) return;
  try {
    const normalized = sanitizeLines(lines);
    if (normalized.length === 0) window.localStorage.removeItem(GUEST_CART_KEY);
    else window.localStorage.setItem(GUEST_CART_KEY, JSON.stringify(normalized));
  } catch {
    /* storage unavailable: memory state still works for this tab */
  }
  notifyGuestCartChanged();
}

export function addGuestCartLine(
  input: { productId: string; name: string; image?: string; unitPrice: number; variantId?: string; quantity?: number },
): GuestCartLine[] {
  const current = readGuestCart();
  const key = lineKey(input);
  const existing = current.find((line) => lineKey(line) === key);
  const next = existing
    ? current.map((line) => (lineKey(line) === key ? { ...line, quantity: Math.min(99, line.quantity + (input.quantity ?? 1)) } : line))
    : [
        ...current,
        {
          id: `guest_${input.productId}_${input.variantId ?? "base"}`,
          productId: input.productId,
          name: input.name,
          image: input.image,
          unitPrice: input.unitPrice,
          quantity: Math.min(99, Math.max(1, input.quantity ?? 1)),
          variantId: input.variantId,
        },
      ];
  writeGuestCart(next);
  return next;
}

export function updateGuestCartLine(id: string, quantity: number): GuestCartLine[] {
  const current = readGuestCart();
  const next = quantity <= 0 ? current.filter((line) => line.id !== id) : current.map((line) => (line.id === id ? { ...line, quantity: Math.min(99, quantity) } : line));
  writeGuestCart(next);
  return next;
}

export function clearGuestCart(): void {
  writeGuestCart([]);
}

export function hasGuestCartItems(): boolean {
  return readGuestCart().length > 0;
}

/** Only ids, variants and quantities ever leave the browser during migration. */
export function buildGuestCartMergePlan(lines: readonly GuestCartLine[]): BuyNowItemInput[] {
  return mergeDuplicateLines(sanitizeLines(lines)).map((line) => ({
    productId: line.productId,
    ...(line.variantId ? { variantId: line.variantId } : {}),
    quantity: Math.min(99, Math.max(1, line.quantity)),
  }));
}

export interface GuestMigrationResult {
  merged: number;
  remaining: number;
  failed: number;
}

let migrationInFlight: { userId: string; promise: Promise<GuestMigrationResult> } | null = null;

/**
 * Merge the guest cart into the authenticated cart. Lines are removed from
 * guest storage one by one as the server accepts them, so a partial failure
 * keeps only the failed lines for a later retry and a duplicate invocation can
 * never re-add already-merged lines.
 */
export function migrateGuestCart(api: BazarApi, userId: string): Promise<GuestMigrationResult> {
  if (!isBrowser()) return Promise.resolve({ merged: 0, remaining: 0, failed: 0 });
  if (migrationInFlight?.userId === userId) return migrationInFlight.promise;
  const promise = (async () => {
    const plan = buildGuestCartMergePlan(readGuestCart());
    let merged = 0;
    let failed = 0;
    for (const line of plan) {
      try {
        await api.addCartItem(line);
        merged += 1;
        // Remove every stored line matching this product+variant key.
        const key = lineKey(line);
        const remaining = readGuestCart().filter((stored) => lineKey(stored) !== key);
        writeGuestCart(remaining);
      } catch {
        failed += 1;
      }
    }
    const remaining = readGuestCart().length;
    return { merged, remaining, failed };
  })();
  migrationInFlight = { userId, promise };
  void promise.finally(() => {
    if (migrationInFlight?.promise === promise) migrationInFlight = null;
  });
  return promise;
}

export function isGuestCartMigrationInFlight(): boolean {
  return migrationInFlight !== null;
}

/**
 * Quick "buy now" for a guest authenticates the account but must NOT migrate
 * the guest cart before the buy-now order runs (otherwise purchased lines would
 * be added to the server cart). This short-lived suppression is consumed by the
 * session provider's automatic migration and cleared when the flow finishes.
 */
let suppressUntil = 0;

export function suppressGuestCartMigration(durationMs = 120_000): void {
  suppressUntil = Date.now() + durationMs;
}

export function clearGuestCartMigrationSuppression(): void {
  suppressUntil = 0;
}

export function isGuestCartMigrationSuppressed(): boolean {
  return Date.now() < suppressUntil;
}
