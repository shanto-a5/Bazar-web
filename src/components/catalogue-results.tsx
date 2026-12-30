"use client";

import Link from "next/link";
import { useArea } from "@/components/area-provider";
import { ProductGrid } from "@/components/product-card";
import { EmptyState } from "@/components/ui";
import { useProductsQuery } from "@/lib/queries/catalog";
import type { ProductPage } from "@/lib/types";

function buildCatalogueHref({
  search,
  categoryId,
  page,
}: {
  search?: string;
  categoryId?: string;
  page?: number;
}): string {
  const query = new URLSearchParams();
  if (search) query.set("search", search);
  if (categoryId) query.set("categoryId", categoryId);
  if (page && page > 1) query.set("page", String(page));
  const qs = query.toString();
  return qs ? `/catalogue?${qs}` : "/catalogue";
}

/**
 * Catalogue results with area-aware, filter-keyed caching. Server-rendered
 * first page (for the area in the cookie) is used as initial data when it
 * matches the client's selected area; switching area starts a fresh query and
 * never shows the previous area's products under the new area.
 */
export function CatalogueResults({
  search,
  categoryId,
  page,
  pageSize,
  initialPage,
  initialAreaSlug,
}: {
  search: string;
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
    {
      area: activeAreaSlug,
      categoryId: categoryId || undefined,
      search: search || undefined,
      page,
      pageSize,
    },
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
          <span>{products.total.toLocaleString()} products found</span>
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
          <EmptyState
            title="No products found"
            description={
              search
                ? `We could not find anything for “${search}”. Try a different search term.`
                : "There are no products to show right now. Please check back soon."
            }
            action={
              <Link href="/catalogue" className="text-sm font-semibold text-brand-600 hover:underline">
                Clear filters
              </Link>
            }
          />
        )}
      </div>

      {products && totalPages > 1 && (
        <nav aria-label="Pagination" className="mt-8 flex items-center justify-center gap-2">
          <PageLink href={buildCatalogueHref({ search, categoryId, page: page - 1 })} disabled={page <= 1}>
            Previous
          </PageLink>
          <span className="px-3 text-sm text-ink-muted">
            Page {page} of {totalPages}
          </span>
          <PageLink href={buildCatalogueHref({ search, categoryId, page: page + 1 })} disabled={page >= totalPages}>
            Next
          </PageLink>
        </nav>
      )}
    </>
  );
}

function PageLink({
  href,
  disabled,
  children,
}: {
  href: string;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  if (disabled) {
    return (
      <span className="rounded-full border border-line px-4 py-2 text-sm text-ink-faint opacity-60">
        {children}
      </span>
    );
  }
  return (
    <Link
      href={href}
      className="rounded-full border border-line bg-surface px-4 py-2 text-sm font-medium text-ink hover:border-brand-400 hover:text-brand-600"
    >
      {children}
    </Link>
  );
}
