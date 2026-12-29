"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { initAnalytics, trackEvent, endProductView, flushAnalytics } from "@/lib/analytics";

/**
 * Mounted once in the root layout. Emits page views on client-side navigation
 * (App Router pathname changes), product-listing and category views, and wires
 * the analytics lifecycle. Product view/active-time tracking lives in
 * ProductPurchase because it knows the product id and category.
 */
export function AnalyticsTracker() {
  const pathname = usePathname();
  const lastKeyRef = useRef<string>("");

  useEffect(() => {
    initAnalytics();
    return () => {
      endProductView();
      flushAnalytics();
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const key = `${pathname}${window.location.search}`;
    if (lastKeyRef.current === key) return;
    lastKeyRef.current = key;

    const search = new URLSearchParams(window.location.search);
    trackEvent("page_view");

    if (pathname.startsWith("/category/")) {
      const categoryId = decodeURIComponent(pathname.slice("/category/".length).split("/")[0] ?? "");
      if (categoryId) trackEvent("category_view", { categoryId, metadata: { categoryId } });
    } else if (pathname === "/catalogue") {
      const searchTerm = search.get("search") ?? "";
      const categoryId = search.get("categoryId") ?? "";
      trackEvent("product_listing_view", {
        categoryId: categoryId || undefined,
        metadata: { search: searchTerm || undefined, categoryId: categoryId || undefined },
      });
    } else if (pathname.startsWith("/store/")) {
      const storeId = decodeURIComponent(pathname.slice("/store/".length).split("/")[0] ?? "");
      if (storeId) trackEvent("product_listing_view", { metadata: { storeId } });
    }
  }, [pathname]);

  return null;
}
