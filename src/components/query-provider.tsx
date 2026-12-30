"use client";

import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { createQueryClient } from "@/lib/queries/query-client";
import { restorePublicCache, startPublicCachePersistence } from "@/lib/queries/persistence";
import { preloadPublicCatalogue } from "@/lib/queries/catalog";

/**
 * The single browser QueryClient. Created lazily per browser session (never
 * shared across server requests). On mount it restores allowlisted public
 * catalogue data from IndexedDB, starts persisting public updates, and preloads
 * reference data + the first product page for the selected area in the
 * background. Rendering is never blocked on any of this.
 */
export function QueryProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => createQueryClient());

  useEffect(() => {
    let active = true;
    let stopPersistence: (() => void) | undefined;
    void (async () => {
      try {
        await restorePublicCache(queryClient);
        if (!active) return;
        stopPersistence = startPublicCachePersistence(queryClient);
        void preloadPublicCatalogue(queryClient);
      } catch {
        /* persistence/preload are best-effort */
      }
    })();
    return () => {
      active = false;
      stopPersistence?.();
    };
  }, [queryClient]);

  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
