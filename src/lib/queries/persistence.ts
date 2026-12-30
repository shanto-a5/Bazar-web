/**
 * Safe local persistence for PUBLIC catalogue data only.
 *
 * IndexedDB holds dehydrated successful queries whose keys match an explicit
 * public allowlist (`catalog` / `meta`). Private keys (`["user", ...]`) are
 * never persisted — not even transiently — and no tokens are stored here.
 * Entries carry a schema/db version and a cache buster; stale entries expire by
 * per-class max age and are filtered out on restore. After hydration all
 * restored queries are marked stale so the app revalidates in the background.
 * Every storage error (quota, blocked IDB, private mode) is swallowed: caching
 * is an optimisation, never a requirement.
 */
import { dehydrate, hydrate, type QueryClient } from "@tanstack/react-query";
import { isUserQueryKey } from "./keys";
import { MINUTE } from "./policies";

export const CACHE_DB_NAME = "bazar-web-cache";
export const CACHE_DB_VERSION = 1;
export const CACHE_STORE_NAME = "kv";
export const CACHE_RECORD_KEY = "public-query-cache";
export const CACHE_BUSTER = "bazar-web-public-v1";

const PUBLIC_ROOT_ALLOWLIST = new Set(["catalog", "meta"]);

const PUBLIC_MAX_AGE: Record<string, number> = {
  categories: 24 * 60 * MINUTE,
  areas: 24 * 60 * MINUTE,
  meta: 24 * 60 * MINUTE,
  products: 30 * MINUTE,
  product: 30 * MINUTE,
  store: 30 * MINUTE,
  reviews: 30 * MINUTE,
  summary: 30 * MINUTE,
};

/** Explicit allowlist: public prefixes only, never `["user", ...]`. */
export function isPublicCacheKey(queryKey: readonly unknown[]): boolean {
  if (!Array.isArray(queryKey) || queryKey.length === 0) return false;
  if (isUserQueryKey(queryKey)) return false;
  const root = queryKey[0];
  if (typeof root !== "string" || !PUBLIC_ROOT_ALLOWLIST.has(root)) return false;
  // Belt and braces: no auth token or private marker may sneak into a public key.
  return !queryKey.some((part) => typeof part === "string" && part.startsWith("user:"));
}

export function maxAgeForQueryKey(queryKey: readonly unknown[]): number {
  if (!isPublicCacheKey(queryKey)) return 0;
  const root = queryKey[0];
  if (root === "meta") return PUBLIC_MAX_AGE.meta;
  const leaf = queryKey[1];
  if (typeof leaf === "string" && leaf in PUBLIC_MAX_AGE) return PUBLIC_MAX_AGE[leaf];
  return 30 * MINUTE;
}

interface StoredCacheRecord {
  buster: string;
  savedAt: number;
  state: { queries: StoredQuery[]; mutations: [] };
}

interface StoredQuery {
  queryKey: unknown[];
  queryHash?: string;
  state?: { dataUpdatedAt?: number; status?: string; data?: unknown };
}

function isBrowserWithIdb(): boolean {
  return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isBrowserWithIdb()) {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) db.createObjectStore(CACHE_STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open cache database"));
    request.onblocked = () => reject(new Error("Cache database blocked"));
  });
}

async function readRecord(): Promise<StoredCacheRecord | null> {
  if (!isBrowserWithIdb()) return null;
  const db = await openDb();
  try {
    return await new Promise<StoredCacheRecord | null>((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE_NAME, "readonly");
      const request = tx.objectStore(CACHE_STORE_NAME).get(CACHE_RECORD_KEY);
      request.onsuccess = () => resolve((request.result as StoredCacheRecord | undefined) ?? null);
      request.onerror = () => reject(request.error ?? new Error("Cache read failed"));
    });
  } finally {
    db.close();
  }
}

async function writeRecord(record: StoredCacheRecord): Promise<void> {
  if (!isBrowserWithIdb()) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
      const store = tx.objectStore(CACHE_STORE_NAME);
      store.put(record, CACHE_RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Cache write failed"));
      tx.onabort = () => reject(tx.error ?? new Error("Cache write aborted"));
    });
  } finally {
    db.close();
  }
}

async function deleteRecord(): Promise<void> {
  if (!isBrowserWithIdb()) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
      tx.objectStore(CACHE_STORE_NAME).delete(CACHE_RECORD_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}

export async function clearPersistedPublicCache(): Promise<void> {
  try {
    await deleteRecord();
  } catch {
    /* best effort */
  }
}

export function buildPersistableState(queryClient: QueryClient, now = Date.now()): StoredCacheRecord {
  const dehydrated = dehydrate(queryClient, {
    shouldDehydrateQuery: (query) =>
      query.state.status === "success" &&
      query.state.data !== undefined &&
      isPublicCacheKey(query.queryKey) &&
      now - query.state.dataUpdatedAt <= maxAgeForQueryKey(query.queryKey),
  });
  return {
    buster: CACHE_BUSTER,
    savedAt: now,
    state: { queries: dehydrated.queries as unknown as StoredQuery[], mutations: [] },
  };
}

/**
 * Restore persisted public queries into the client and mark them stale so they
 * are revalidated after hydration. Never throws.
 */
export async function restorePublicCache(queryClient: QueryClient, now = Date.now()): Promise<number> {
  try {
    const record = await readRecord();
    if (!record || record.buster !== CACHE_BUSTER || !Array.isArray(record.state?.queries)) return 0;
    const fresh = record.state.queries.filter((query) => {
      if (!Array.isArray(query?.queryKey) || !isPublicCacheKey(query.queryKey)) return false;
      const updatedAt = Number(query.state?.dataUpdatedAt ?? 0);
      if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false;
      if (now - updatedAt > maxAgeForQueryKey(query.queryKey)) return false;
      if (record.savedAt && now - record.savedAt > PUBLIC_MAX_AGE.categories) return false;
      return true;
    });
    if (fresh.length === 0) return 0;
    hydrate(queryClient, { queries: fresh as never[], mutations: [] });
    // Revalidate everything restored: cached content renders immediately and is
    // replaced when the background request succeeds.
    await queryClient.invalidateQueries({ predicate: (query) => isPublicCacheKey(query.queryKey) });
    return fresh.length;
  } catch {
    return 0;
  }
}

/**
 * Persist public queries whenever the public part of the cache changes.
 * Debounced; quota errors drop the stored record instead of throwing.
 */
export function startPublicCachePersistence(queryClient: QueryClient, debounceMs = 800): () => void {
  if (!isBrowserWithIdb()) return () => undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const flush = async () => {
    timer = null;
    if (stopped) return;
    try {
      const record = buildPersistableState(queryClient);
      if (record.state.queries.length === 0) return;
      await writeRecord(record);
    } catch {
      try {
        await deleteRecord();
      } catch {
        /* ignore */
      }
    }
  };

  const schedule = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void flush(), debounceMs);
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") schedule();
    else if (event.type === "removed") schedule();
  });

  const onHidden = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") void flush();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onHidden);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    unsubscribe();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onHidden);
  };
}
