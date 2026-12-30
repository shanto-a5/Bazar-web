"use client";

/**
 * Session provider.
 *
 * The server holds sessions; the browser only stores the opaque bearer token.
 * The token lives in `localStorage` (not a cookie) because the API is consumed
 * with an `Authorization` header, exactly like the mobile app. This provider is
 * the single writer of that token and keeps the shared API client in sync.
 *
 * Session restoration is failure-tolerant: only an explicit HTTP 401 clears the
 * token and private cache. Transient failures (network error, timeout, 429,
 * 5xx) keep the token, never count as authenticated, and enter a bounded
 * "reconnecting" recovery loop with backoff + online/visibility retries.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getBrowserClient, onUnauthorized } from "@/lib/api/client";
import { ApiError } from "@/lib/api/client";
import { BazarApi } from "@/lib/api/bazar-api";
import type { ApiUser, AuthResult } from "@/lib/types";
import { BROWSER_PUSH_TOKEN_KEY, getGrantedBrowserPushToken } from "@/lib/firebase-messaging";
import { queryKeys } from "@/lib/queries/keys";
import { clearPrivateCache } from "@/lib/queries/mutations";
import { broadcastSync, subscribeToSync } from "@/lib/queries/sync";
import {
  isGuestCartMigrationSuppressed,
  migrateGuestCart,
} from "@/lib/guest-cart";

const TOKEN_KEY = "bazar.auth.token";
const MAX_RECOVERY_ATTEMPTS = 4;

export type SessionStatus = "loading" | "reconnecting" | "authenticated" | "anonymous";

interface SessionValue {
  status: SessionStatus;
  user: ApiUser | null;
  /** Adopt a session returned by login/register/quick-account. */
  adoptSession: (result: AuthResult) => void;
  /**
   * Frictionless guest ordering: create (or resume) an account from a phone
   * number alone, then adopt the session. Returns the created user.
   */
  quickAccount: (phone: string) => Promise<ApiUser>;
  /** Replace the cached user after a profile update. */
  setUser: (user: ApiUser) => void;
  /** Reload the user from the server. */
  refresh: () => Promise<void>;
  /** End the session. `everywhere` revokes every device's token. */
  logout: (everywhere?: boolean) => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

function readStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage unavailable; the in-memory token still works for this tab */
  }
}

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<SessionStatus>("loading");
  const [user, setUserState] = useState<ApiUser | null>(null);
  const [api] = useState(() => {
    const client = getBrowserClient();
    client.setToken(readStoredToken());
    return new BazarApi(client);
  });

  const statusRef = useRef<SessionStatus>(status);
  const userRef = useRef<ApiUser | null>(user);
  // Keep refs in lockstep with state: an `online` event arriving right after a
  // commit must observe the new status even before passive effects flush.
  const updateStatus = useCallback((next: SessionStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);
  const updateUser = useCallback((next: ApiUser | null) => {
    userRef.current = next;
    setUserState(next);
  }, []);
  const mountedRef = useRef(true);
  const verifyingRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef(0);
  const verifyRef = useRef<() => Promise<void>>(async () => undefined);

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    retryCountRef.current = 0;
  }, []);

  const clearSession = useCallback(
    (options: { broadcast?: boolean } = {}) => {
      clearRetry();
      getBrowserClient().setToken(null);
      writeStoredToken(null);
      updateUser(null);
      updateStatus("anonymous");
      clearPrivateCache(queryClient);
      if (options.broadcast) broadcastSync({ type: "logout" });
    },
    [clearRetry, queryClient, updateStatus, updateUser],
  );

  const adoptSession = useCallback(
    (result: AuthResult) => {
      clearRetry();
      getBrowserClient().setToken(result.token);
      writeStoredToken(result.token);
      updateUser(result.user);
      updateStatus("authenticated");
      clearPrivateCache(queryClient, result.user.id);
      broadcastSync({ type: "session-changed", userId: result.user.id });
    },
    [clearRetry, queryClient, updateStatus, updateUser],
  );

  const quickAccount = useCallback(
    async (phone: string) => {
      const result = await api.quickAccount({ phone });
      adoptSession(result);
      return result.user;
    },
    [api, adoptSession],
  );

  const scheduleRetry = useCallback(() => {
    if (retryTimerRef.current) return;
    if (retryCountRef.current >= MAX_RECOVERY_ATTEMPTS) return;
    const delay = Math.min(1000 * 2 ** retryCountRef.current, 15_000) + Math.floor(Math.random() * 250);
    retryCountRef.current += 1;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void verifyRef.current();
    }, delay);
  }, []);

  const verifySession = useCallback(async () => {
    if (!getBrowserClient().hasToken()) {
      updateUser(null);
      updateStatus("anonymous");
      return;
    }
    if (verifyingRef.current) return;
    verifyingRef.current = true;
    try {
      const current = await api.me();
      if (!mountedRef.current) return;
      clearRetry();
      updateUser(current);
      updateStatus("authenticated");
      clearPrivateCache(queryClient, current.id);
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.isUnauthorized) {
        // Explicit 401: the token is no longer valid → clear everything private.
        clearSession({ broadcast: true });
        return;
      }
      // Transient / non-401 failure: keep the token, do NOT count as authenticated.
      updateUser(null);
      updateStatus("reconnecting");
      scheduleRetry();
    } finally {
      verifyingRef.current = false;
    }
  }, [api, clearRetry, clearSession, queryClient, scheduleRetry, updateStatus, updateUser]);

  useEffect(() => {
    verifyRef.current = verifySession;
  }, [updateStatus, updateUser, verifySession]);

  // Push device registration for authenticated sessions.
  useEffect(() => {
    if (status !== "authenticated" || !user) return;
    let active = true;
    void getGrantedBrowserPushToken()
      .then((token) => {
        if (active && token) return api.registerPushDevice(token);
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, status, user]);

  // Session restoration on mount + bounded retries on reconnect/online.
  useEffect(() => {
    mountedRef.current = true;
    verifyRef.current = verifySession;
    if (!getBrowserClient().hasToken()) {
      void Promise.resolve().then(() => {
        if (!mountedRef.current) return;
        updateUser(null);
        updateStatus("anonymous");
      });
    } else {
      void Promise.resolve().then(() => verifyRef.current());
    }
    const onOnline = () => {
      if (statusRef.current === "reconnecting") {
        retryCountRef.current = 0;
        void verifyRef.current();
      }
    };
    const onVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible" && statusRef.current === "reconnecting") {
        void verifyRef.current();
      }
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [updateStatus, updateUser, verifySession]);

  // 401 from any authenticated request clears the session + private cache.
  useEffect(() => {
    onUnauthorized(() => clearSession({ broadcast: true }));
  }, [clearSession]);

  // Cross-tab session changes: logout in one tab clears others immediately.
  useEffect(() => {
    const unsubscribe = subscribeToSync((message) => {
      if (message.type === "logout") {
        clearSession();
        return;
      }
      if (message.type !== "session-changed") return;
      if (message.userId === null) {
        if (statusRef.current !== "anonymous") clearSession();
        return;
      }
      if (message.userId !== (userRef.current?.id ?? null)) {
        const stored = readStoredToken();
        if (stored) {
          getBrowserClient().setToken(stored);
          retryCountRef.current = 0;
          void verifyRef.current();
        } else {
          clearSession();
        }
      }
    });
    const onStorage = (event: StorageEvent) => {
      if (event.key !== TOKEN_KEY) return;
      if (!event.newValue) {
        if (statusRef.current !== "anonymous") clearSession();
        return;
      }
      getBrowserClient().setToken(event.newValue);
      retryCountRef.current = 0;
      void verifyRef.current();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener("storage", onStorage);
    };
  }, [clearSession]);

  // Safe guest-cart migration when a session becomes authenticated.
  useEffect(() => {
    if (status !== "authenticated" || !user) return;
    if (isGuestCartMigrationSuppressed()) return;
    const userId = user.id;
    void migrateGuestCart(api, userId)
      .then((result) => {
        if (!mountedRef.current || result.merged === 0) return;
        const keys = queryKeys.user(userId);
        void queryClient.invalidateQueries({ queryKey: keys.cartRoot() });
        void queryClient.invalidateQueries({ queryKey: keys.checkoutRoot() });
        void queryClient.invalidateQueries({ queryKey: keys.vouchers() });
        broadcastSync({ type: "cart-mutated", userId });
      })
      .catch(() => undefined);
  }, [api, queryClient, status, user]);

  const refresh = useCallback(async () => {
    clearRetry();
    await verifySession();
  }, [clearRetry, verifySession]);

  const logout = useCallback(
    async (everywhere = false) => {
      try {
        const token = window.localStorage.getItem(BROWSER_PUSH_TOKEN_KEY) || (await getGrantedBrowserPushToken());
        if (everywhere) await api.unregisterPushDevice();
        else if (token) await api.unregisterPushToken(token);
        window.localStorage.removeItem(BROWSER_PUSH_TOKEN_KEY);
      } catch {
        /* push cleanup must not block sign out */
      }
      try {
        if (everywhere) await api.logoutEverywhere();
        else await api.logout();
      } catch {
        /* clearing the local session is what matters to the user */
      }
      clearSession({ broadcast: true });
    },
    [api, clearSession],
  );

  const value = useMemo<SessionValue>(
    () => ({ status, user, adoptSession, quickAccount, setUser: updateUser, refresh, logout }),
    [status, user, adoptSession, quickAccount, updateUser, refresh, logout],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used within a SessionProvider");
  return value;
}
