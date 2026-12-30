"use client";

import { useMemo, useState } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useArea } from "@/components/area-provider";
import { useLanguage } from "@/components/language-provider";
import { ProductGrid } from "@/components/product-card";
import { getBrowserApi } from "@/lib/api/bazar-api";
import { queryKeys } from "@/lib/queries/keys";
import { cachePolicy } from "@/lib/queries/policies";
import { useOnlineStatus } from "@/lib/queries/use-online";
import type { Product } from "@/lib/types";

const PAGE_SIZE = 24;

/**
 * Area-aware home product feed.
 *
 * Each page is its own area-keyed query (`["catalog","products",{area,page,…}]`)
 * so pages are cached individually, reused when navigating back, cancelled when
 * the area changes (the inner feed is keyed by area slug, and AreaProvider
 * cancels obsolete area queries), and only one bounded page is fetched at a
 * time. The old area's products can never render under the new area because the
 * feed is remounted per area and never shows data from another key.
 */
export function HomeAreaShopping() {
  const { hydrated, area, openSelector } = useArea();
  const { t } = useLanguage();

  if (!hydrated || !area) {
    return <p className="py-12 text-center text-sm text-ink-muted">{t("loadingProducts")}</p>;
  }

  return <AreaProductFeed key={area.slug} areaSlug={area.slug} openSelector={openSelector} />;
}

function AreaProductFeed({
  areaSlug,
  openSelector,
}: {
  areaSlug: string;
  openSelector: () => void;
}) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  const { t } = useLanguage();
  const online = useOnlineStatus();
  const [pagesLoaded, setPagesLoaded] = useState(1);

  const pageNumbers = useMemo(
    () => Array.from({ length: pagesLoaded }, (_, index) => index + 1),
    [pagesLoaded],
  );

  const pageQueries = useQueries({
    queries: pageNumbers.map((page) => ({
      queryKey: queryKeys.catalog.products({ area: areaSlug, page, pageSize: PAGE_SIZE }),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.products({ area: areaSlug, page, pageSize: PAGE_SIZE }, { signal }),
      ...cachePolicy.products,
    })),
  });

  const products = useMemo(() => {
    const seen = new Set<string>();
    const list: Product[] = [];
    for (const query of pageQueries) {
      for (const item of query.data?.items ?? []) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          list.push(item);
        }
      }
    }
    return list;
  }, [pageQueries]);

  const first = pageQueries[0];
  const total = first?.data?.total ?? 0;
  const loadedCount = pageQueries.reduce((sum, query) => sum + (query.data?.items.length ?? 0), 0);
  const hasMore = Boolean(first?.data) && loadedCount < total;
  const loadingFirst = (first?.isPending ?? true) && products.length === 0;
  const failedQuery = pageQueries.find((query) => query.isError);
  const backgroundRefreshing = pageQueries.some((query) => query.isFetching && !query.isPending);

  const prefetchNextPage = () => {
    if (!hasMore || failedQuery) return;
    const nextPage = pagesLoaded + 1;
    void queryClient.prefetchQuery({
      queryKey: queryKeys.catalog.products({ area: areaSlug, page: nextPage, pageSize: PAGE_SIZE }),
      queryFn: ({ signal }) => api.products({ area: areaSlug, page: nextPage, pageSize: PAGE_SIZE }, { signal }),
      ...cachePolicy.products,
    });
  };

  if (loadingFirst) {
    return <p className="py-12 text-center text-sm text-ink-muted">{t("loadingProducts")}</p>;
  }

  if (products.length === 0 && failedQuery) {
    return (
      <div className="rounded-3xl border border-dashed border-line bg-surface px-6 py-12 text-center">
        <p className="text-base font-bold text-ink">
          {online ? "We couldn't load products right now." : "You're offline."}
        </p>
        <p className="mt-1 text-sm text-ink-muted">
          {online ? "Check your connection and try again." : "Reconnect to load products for your area."}
        </p>
        <button
          type="button"
          onClick={() => void failedQuery.refetch()}
          disabled={!online}
          className="mt-5 inline-flex items-center gap-2 rounded-full bg-brand-500 px-5 py-2.5 text-sm font-bold text-white hover:bg-brand-600 disabled:opacity-50"
        >
          Try again
        </button>
      </div>
    );
  }

  if (products.length === 0) {
    return (
      <div className="rounded-3xl border border-dashed border-line bg-surface px-6 py-12 text-center">
        <p className="text-base font-bold text-ink">{t("emptyAreaPrimary")}</p>
        <p className="mt-1 text-sm text-ink-muted">{t("emptyAreaSecondary")}</p>
        <button
          type="button"
          onClick={openSelector}
          className="mt-5 inline-flex items-center gap-2 rounded-full bg-brand-500 px-5 py-2.5 text-sm font-bold text-white hover:bg-brand-600"
        >
          {t("chooseAnotherArea")}
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <ProductGrid products={products} />

      <div className="flex flex-col items-center gap-2">
        {failedQuery ? (
          <>
            <p className="text-sm font-medium text-danger" role="status">
              {online ? "We couldn't load more products." : "You're offline — reconnect to load more."}
            </p>
            <button
              type="button"
              onClick={() => void failedQuery.refetch()}
              disabled={!online}
              className="rounded-full border border-line bg-surface px-5 py-2 text-sm font-semibold text-ink hover:border-brand-400 hover:text-brand-600 disabled:opacity-50"
            >
              Try again
            </button>
          </>
        ) : hasMore ? (
          <>
            <p className="text-xs text-ink-faint" role="status">
              {backgroundRefreshing ? "Refreshing products…" : `Showing ${products.length} of ${total.toLocaleString()}`}
            </p>
            <button
              type="button"
              onClick={() => setPagesLoaded((count) => count + 1)}
              onMouseEnter={prefetchNextPage}
              onFocus={prefetchNextPage}
              disabled={!online}
              className="rounded-full border border-line bg-surface px-6 py-2.5 text-sm font-bold text-ink hover:border-brand-400 hover:text-brand-600 disabled:opacity-50"
            >
              Load more
            </button>
          </>
        ) : (
          <p className="text-xs text-ink-faint">
            {backgroundRefreshing ? "Refreshing products…" : "You've seen all products in this area."}
          </p>
        )}
      </div>
    </div>
  );
}
