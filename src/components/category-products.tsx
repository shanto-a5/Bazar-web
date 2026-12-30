"use client";

import Link from "next/link";
import { useArea } from "@/components/area-provider";
import { ProductGrid } from "@/components/product-card";
import { EmptyState } from "@/components/ui";
import { useProductsQuery } from "@/lib/queries/catalog";
import type { ProductPage } from "@/lib/types";

/** Category product listing with area-aware caching and background refresh. */
export function CategoryProducts({
  categoryId,
  page,
  pageSize,
  initialPage,
  initialAreaSlug,
}: {
  categoryId: string;
  page: number;
  pageSize: number;
  initialPage: ProductPage | null;
  initialAreaSlug: string | null;
}) {
  const { hydrated, area } = useArea();
  const activeAreaSlug = hydrated ? area?.slug ?? null : initialAreaSlug;
  const areaMatchesInitial = activeAreaSlug === (initialAreaSlug ?? null);
  const query = useProductsQuery(
    { area: activeAreaSlug, categoryId, page, pageSize },
    {
      enabled: hydrated,
      initialData: initialPage && areaMatchesInitial ? initialPage : undefined,
    },
  );

  const products = query.data;
  const totalPages = products ? Math.max(1, Math.ceil(products.total / products.pageSize)) : 1;

  return (
    <>
      {products && (
        <p className="mt-1 flex items-center gap-2 text-sm text-ink-muted">
          <span>{products.total.toLocaleString()} products</span>
          {query.isFetching && (
            <span className="text-xs font-medium text-ink-faint" role="status">
              Updating…
            </span>
          )}
        </p>
      )}

      <div className="mt-6">
        {query.isPending && !products ? (
          <p className="py-12 text-center text-sm text-ink-muted">Loading products…</p>
        ) : products && products.items.length > 0 ? (
          <ProductGrid products={products.items} />
        ) : query.isError && !products ? (
          <EmptyState
            title="Could not load products"
            description="Please check your connection and try again."
            action={
              <button
                type="button"
                onClick={() => void query.refetch()}
                className="text-sm font-semibold text-brand-600 hover:underline"
              >
                Try again
              </button>
            }
          />
        ) : (
          <EmptyState title="No products in this category" description="Please check back soon." />
        )}
      </div>

      {products && totalPages > 1 && (
        <nav aria-label="Pagination" className="mt-8 flex items-center justify-center gap-3 text-sm">
          {page > 1 && (
            <Link
              href={`/category/${categoryId}?page=${page - 1}`}
              className="rounded-full border border-line bg-surface px-4 py-2 font-medium hover:border-brand-400 hover:text-brand-600"
            >
              Previous
            </Link>
          )}
          <span className="text-ink-muted">
            Page {page} of {totalPages}
          </span>
          {page < totalPages && (
            <Link
              href={`/category/${categoryId}?page=${page + 1}`}
              className="rounded-full border border-line bg-surface px-4 py-2 font-medium hover:border-brand-400 hover:text-brand-600"
            >
              Next
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
