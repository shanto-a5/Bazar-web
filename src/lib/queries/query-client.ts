import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "@/lib/api/client";

/**
 * Retry policy for reads: only transient transport/server failures, bounded to
 * 2 retries (3 attempts total) with exponential backoff and jitter. 401/403/400/
 * 404/409/422 and deliberate cancellations are never retried. Mutations never
 * retry automatically and never queue while offline — order placement must be
 * an explicit, idempotency-keyed attempt.
 */
export const MAX_QUERY_RETRIES = 2;

export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_QUERY_RETRIES) return false;
  return error instanceof ApiError && error.isRetryable;
}

export function queryRetryDelay(attemptIndex: number): number {
  const base = Math.min(1000 * 2 ** attemptIndex, 8000);
  return base + Math.floor(Math.random() * 250);
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 5 * 60_000,
        retry: shouldRetryQuery,
        retryDelay: queryRetryDelay,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        refetchOnMount: true,
        networkMode: "online",
      },
      mutations: {
        retry: false,
        networkMode: "always",
      },
    },
  });
}
