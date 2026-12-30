import type { Metadata } from "next";
import { cache } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CategoryProducts } from "@/components/category-products";
import { BazarApi } from "@/lib/api/bazar-api";
import { createServerClient } from "@/lib/api/client";
import { getServerAreaSlug } from "@/lib/area-server";
import type { ProductPage } from "@/lib/types";

type Params = Promise<{ id: string }>;
type SearchParams = Promise<{ page?: string }>;
const PAGE_SIZE = 20;

const getCategories = cache(async () => {
  const api = new BazarApi(createServerClient());
  return api.categories().catch(() => ({ categories: [] }));
});

const getCategory = cache(async (id: string) => {
  const api = new BazarApi(createServerClient());
  const [{ categories }, products] = await Promise.all([
    getCategories(),
    api.products({ page: 1, pageSize: 1, categoryId: id }).catch(() => null),
  ]);
  const category = categories.find((c) => c.id === id) ?? null;
  return { category, known: categories.length === 0 || category !== null, productCount: products?.total ?? 0 };
});

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { id } = await params;
  const { category } = await getCategory(id);
  if (!category) return { title: "Category" };
  return {
    title: category.name,
    description: `Shop ${category.name} on Bazar. Compare prices and order with cash on delivery.`,
    alternates: { canonical: `/category/${category.id}` },
  };
}

export default async function CategoryPage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  const { id } = await params;
  const { page: pageParam } = await searchParams;
  const page = Math.max(1, Number.parseInt(pageParam ?? "1", 10) || 1);
  const initialAreaSlug = (await getServerAreaSlug()) ?? null;

  const api = new BazarApi(createServerClient());
  const [categoriesResult, productsResult] = await Promise.allSettled([
    getCategories(),
    api.products({
      page,
      pageSize: PAGE_SIZE,
      categoryId: id,
      area: initialAreaSlug ?? undefined,
    }),
  ]);

  const categories = categoriesResult.status === "fulfilled" ? categoriesResult.value.categories : [];
  const category = categories.find((c) => c.id === id);
  if (categories.length > 0 && !category) notFound();

  const products: ProductPage | null = productsResult.status === "fulfilled" ? productsResult.value : null;

  return (
    <div className="container-page py-6">
      <nav aria-label="Breadcrumb" className="mb-3 text-sm text-ink-muted">
        <Link href="/" className="hover:text-brand-600">Home</Link>
        <span className="px-1.5">/</span>
        <Link href="/categories" className="hover:text-brand-600">Categories</Link>
        <span className="px-1.5">/</span>
        <span className="text-ink">{category?.name ?? "Category"}</span>
      </nav>

      <h1 className="text-2xl font-bold text-ink">{category?.name ?? "Category"}</h1>

      <CategoryProducts
        categoryId={id}
        page={page}
        pageSize={PAGE_SIZE}
        initialPage={products}
        initialAreaSlug={initialAreaSlug}
      />
    </div>
  );
}
