/**
 * Selected shopping area cookie.
 *
 * The selected area is non-sensitive and must be readable by server components
 * so catalogue/category/search SSR renders the same area the browser shows.
 * The canonical slug is the only value stored; `AreaProvider` keeps the display
 * name in localStorage and syncs it with the server area list.
 */
export const AREA_COOKIE_NAME = "bazar.area";
export const AREA_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

export function encodeAreaCookie(slug: string): string {
  return encodeURIComponent(slug.trim());
}

export function decodeAreaCookie(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const decoded = decodeURIComponent(value).trim();
    if (!decoded || decoded.length > 120) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function writeAreaCookie(slug: string | null): void {
  if (typeof document === "undefined") return;
  try {
    if (slug) {
      document.cookie = `${AREA_COOKIE_NAME}=${encodeAreaCookie(slug)}; path=/; max-age=${AREA_COOKIE_MAX_AGE}; SameSite=Lax`;
    } else {
      document.cookie = `${AREA_COOKIE_NAME}=; path=/; max-age=0; SameSite=Lax`;
    }
  } catch {
    /* cookies unavailable (private mode / embedded webview): memory state still works */
  }
}

export function readAreaCookie(): string | null {
  if (typeof document === "undefined") return null;
  try {
    const prefix = `${AREA_COOKIE_NAME}=`;
    const entry = document.cookie.split("; ").find((part) => part.startsWith(prefix));
    if (!entry) return null;
    return decodeAreaCookie(entry.slice(prefix.length));
  } catch {
    return null;
  }
}
