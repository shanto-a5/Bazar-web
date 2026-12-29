/** Public runtime configuration. Only `NEXT_PUBLIC_*` values are available in the browser. */

// NEXT_PUBLIC_API_BASE_URL is the API origin (e.g. http://localhost:8000 or
// https://bazar-dukan-backend.onrender.com). Endpoint paths already include the
// /api/v1 prefix, so a stray trailing slash or /api/v1 suffix is stripped here.
const rawApiBase = (process.env.NEXT_PUBLIC_API_BASE_URL ?? "").trim();

// When the app is opened from another device (e.g. an iPhone via
// http://192.168.1.10:3000), a localhost API base would point at that device,
// not the laptop running the backend. Keep the configured port and swap in the
// page's hostname for loopback configs. Production URLs are left untouched.
function resolveApiBaseUrl(raw: string): string {
  const base = raw.replace(/\/+$/, "").replace(/\/api\/v1$/i, "");
  if (!base || typeof window === "undefined") return base;

  try {
    const configured = new URL(base);
    const configuredHost = configured.hostname;
    const pageHost = window.location.hostname;
    const configuredIsLoopback = configuredHost === "localhost" || configuredHost === "127.0.0.1";
    const pageIsLoopback = pageHost === "localhost" || pageHost === "127.0.0.1";

    if (configuredIsLoopback && !pageIsLoopback && pageHost) {
      configured.hostname = pageHost;
      return configured.origin;
    }
  } catch {
    // Keep the configured value if it is not a valid absolute URL.
  }

  return base;
}

/** Base URL of the Bazar API, without a trailing slash. Empty means "not configured". */
export const apiBaseUrl = resolveApiBaseUrl(rawApiBase);

/** Public origin of this website, without a trailing slash. */
export const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");

/** Abort a request after this many milliseconds. */
export const requestTimeoutMs = 15_000;

/** Default revalidation window (seconds) for public catalogue reads. */
export const catalogRevalidateSeconds = 60;

/** Site name used in titles, Open Graph and structured data. */
export const siteName = "Bazar";

/** Default meta description. */
export const siteDescription =
  "Shop thousands of products from trusted sellers across Bangladesh. Fast delivery, secure checkout and cash on delivery.";
