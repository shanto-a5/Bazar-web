"use client";

import { useQuery, type QueryClient } from "@tanstack/react-query";
import { getBrowserApi } from "@/lib/api/bazar-api";
import { readAreaCookie } from "@/lib/area-cookie";
import type { ProductDetail, ProductPage, ProductReviews, StoreSummary } from "@/lib/types";
import { queryKeys, type ProductListFilters } from "./keys";
import { cachePolicy } from "./policies";

export function useCategoriesQuery(options: { enabled?: boolean } = {}) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.catalog.categories(),
    queryFn: ({ signal }) => api.categories({ signal }),
    ...cachePolicy.categories,
    enabled: options.enabled ?? true,
  });
}

export function useAreasQuery(options: { enabled?: boolean } = {}) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.catalog.areas(),
    queryFn: ({ signal }) => api.areas({ signal }),
    ...cachePolicy.areas,
    enabled: options.enabled ?? true,
  });
}

export function useProductsQuery(
  filters: ProductListFilters,
  options: { enabled?: boolean; initialData?: ProductPage; initialDataUpdatedAt?: number } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.catalog.products(filters),
    queryFn: ({ signal }) =>
      api.products(
        {
          page: filters.page,
          pageSize: filters.pageSize,
          area: filters.area ?? undefined,
          categoryId: filters.categoryId ?? undefined,
          search: filters.search ?? undefined,
          sellerId: filters.sellerId ?? undefined,
        },
        { signal },
      ),
    ...cachePolicy.products,
    enabled: options.enabled ?? true,
    ...(options.initialData ? { initialData: options.initialData } : {}),
    ...(options.initialDataUpdatedAt !== undefined ? { initialDataUpdatedAt: options.initialDataUpdatedAt } : {}),
  });
}

export function useProductQuery(
  id: string | null,
  options: { enabled?: boolean; initialData?: ProductDetail; initialDataUpdatedAt?: number } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.catalog.product(id ?? "__none__"),
    queryFn: ({ signal }) => api.product(id as string, { signal }),
    ...cachePolicy.product,
    enabled: Boolean(id) && (options.enabled ?? true),
    ...(options.initialData ? { initialData: options.initialData } : {}),
    ...(options.initialDataUpdatedAt !== undefined ? { initialDataUpdatedAt: options.initialDataUpdatedAt } : {}),
  });
}

export function useStoreQuery(
  id: string,
  options: { enabled?: boolean; initialData?: StoreSummary } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.catalog.store(id),
    queryFn: ({ signal }) => api.store(id, { includeProducts: false, signal }),
    ...cachePolicy.store,
    enabled: options.enabled ?? true,
    ...(options.initialData ? { initialData: options.initialData } : {}),
  });
}

export function useProductReviewsQuery(
  productId: string | null,
  page: { limit?: number; offset?: number } = {},
  options: { enabled?: boolean; initialData?: ProductReviews } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.catalog.reviews(productId ?? "__none__", page),
    queryFn: ({ signal }) => api.productReviews(productId as string, page, { signal }),
    ...cachePolicy.reviews,
    enabled: Boolean(productId) && (options.enabled ?? true),
    ...(options.initialData ? { initialData: options.initialData } : {}),
  });
}

export function usePaymentMethodsQuery() {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.meta.paymentMethods(),
    queryFn: ({ signal }) => api.paymentMethods({ signal }),
    ...cachePolicy.meta,
  });
}

export function useDeliveryMethodsQuery() {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.meta.deliveryMethods(),
    queryFn: ({ signal }) => api.deliveryMethods({ signal }),
    ...cachePolicy.meta,
  });
}

export function useCatalogSummaryQuery() {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.catalog.summary(),
    queryFn: ({ signal }) => api.summary({ signal }),
    ...cachePolicy.summary,
  });
}

/**
 * Startup preload with controlled concurrency: reference data first (areas and
 * categories in parallel), then payment/delivery metadata, then the first
 * product page for the area already selected by the shopper. Runs in the
 * background and never blocks rendering; `prefetchQuery` respects fresh cache
 * entries so persisted/visited data is not refetched redundantly.
 */
export async function preloadPublicCatalogue(queryClient: QueryClient): Promise<void> {
  const api = getBrowserApi();
  try {
    await Promise.all([
      queryClient.prefetchQuery({
        queryKey: queryKeys.catalog.areas(),
        queryFn: ({ signal }) => api.areas({ signal }),
        ...cachePolicy.areas,
      }),
      queryClient.prefetchQuery({
        queryKey: queryKeys.catalog.categories(),
        queryFn: ({ signal }) => api.categories({ signal }),
        ...cachePolicy.categories,
      }),
    ]);
    await Promise.all([
      queryClient.prefetchQuery({
        queryKey: queryKeys.meta.paymentMethods(),
        queryFn: ({ signal }) => api.paymentMethods({ signal }),
        ...cachePolicy.meta,
      }),
      queryClient.prefetchQuery({
        queryKey: queryKeys.meta.deliveryMethods(),
        queryFn: ({ signal }) => api.deliveryMethods({ signal }),
        ...cachePolicy.meta,
      }),
    ]);
    const areaSlug = readAreaCookie();
    if (areaSlug) {
      await queryClient.prefetchQuery({
        queryKey: queryKeys.catalog.products({ area: areaSlug, page: 1, pageSize: 24 }),
        queryFn: ({ signal }) => api.products({ area: areaSlug, page: 1, pageSize: 24 }, { signal }),
        ...cachePolicy.products,
      });
    }
  } catch {
    /* preload is an optimisation; failures are retried by the screens themselves */
  }
}
