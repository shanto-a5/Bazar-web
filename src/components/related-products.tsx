"use client";

import { useMemo } from "react";
import { useArea } from "@/components/area-provider";
import { ProductGrid } from "@/components/product-card";
import { useProductsQuery } from "@/lib/queries/catalog";
import type { ProductPage } from "@/lib/types";

/**
 * "You may also like" related products, keyed by area + category. Server data
 * (for the cookie area) is reused when it matches the client area; changing
 * area fetches the new area's related products without showing old-area items.
 */
export function RelatedProducts({
  productId,
  categoryId,
  initialPage,
  initialAreaSlug,
}: {
  productId: string;
  categoryId: string;
  initialPage: ProductPage | null;
  initialAreaSlug: string | null;
}) {
  const { hydrated, area } = useArea();
  const activeAreaSlug = hydrated ? area?.slug ?? null : initialAreaSlug;
  const areaMatchesInitial = activeAreaSlug === (initialAreaSlug ?? null);
  const query = useProductsQuery(
    { area: activeAreaSlug, categoryId, page: 1, pageSize: 12 },
    {
      enabled: hydrated,
      initialData: initialPage && areaMatchesInitial ? initialPage : undefined,
    },
  );

  const related = useMemo(
    () => (query.data?.items ?? []).filter((item) => item.id !== productId).slice(0, 8),
    [productId, query.data],
  );

  if (related.length === 0) return null;

  return (
    <section className="mt-12">
      <h2 className="mb-4 text-lg font-bold text-ink">You may also like</h2>
      <ProductGrid products={related} />
    </section>
  );
}
