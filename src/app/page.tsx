import type { Metadata } from "next";
import { siteDescription } from "@/lib/config";
import { HomeAreaShopping } from "@/components/home-area-shopping";

export const metadata: Metadata = {
  title: "Shop online in Bangladesh",
  description: siteDescription,
  alternates: { canonical: "/" },
};

export default function HomePage() {
  // The product feed is area-aware and query-cached on the client; the old
  // server fetch (no area, never used for the selected area) was wasted work.
  return (
    <section className="container-page py-6">
      <HomeAreaShopping />
    </section>
  );
}
