import { cookies } from "next/headers";
import { cache } from "react";
import { AREA_COOKIE_NAME, decodeAreaCookie } from "./area-cookie";

/**
 * Server-side read of the canonical selected area slug. Memoised per request
 * with React `cache` so metadata + page + nested server components share one
 * cookie read. Returns undefined when no area has been selected yet.
 */
export const getServerAreaSlug = cache(async (): Promise<string | undefined> => {
  try {
    const store = await cookies();
    return decodeAreaCookie(store.get(AREA_COOKIE_NAME)?.value) ?? undefined;
  } catch {
    return undefined;
  }
});
