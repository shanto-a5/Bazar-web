/**
 * First-party analytics for the customer web app.
 *
 * Lightweight, privacy-conscious and non-blocking: events are batched and sent
 * to the platform's own ingestion endpoint (`POST /api/v1/analytics/events`).
 * No fingerprinting, no keystroke capture, no third-party scripts. A random
 * visitor id lives in localStorage and a per-tab session id lives in
 * sessionStorage (new session after 30 minutes of inactivity).
 *
 * Everything here is a no-op when the API base URL is not configured or when
 * running on the server, so analytics can never break shopping flows.
 */
import { apiBaseUrl } from "@/lib/config";

export type AnalyticsEventType =
  | "session_started"
  | "session_end"
  | "page_view"
  | "product_listing_view"
  | "product_view"
  | "product_view_end"
  | "search_performed"
  | "category_view"
  | "product_added_to_cart"
  | "product_removed_from_cart"
  | "checkout_initiated"
  | "order_placed"
  | "order_cancelled";

export interface TrackPayload {
  productId?: string;
  categoryId?: string;
  orderId?: string;
  durationMs?: number;
  metadata?: Record<string, unknown>;
}

const VISITOR_KEY = "bazar.analytics.visitor.v1";
const SESSION_KEY = "bazar.analytics.session.v1";
const SOURCE_KEY = "bazar.analytics.source.v1";
const AREA_STORAGE_KEY = "bazar.area-shopping.v1";

const SESSION_IDLE_MS = 30 * 60 * 1000;
const FLUSH_DELAY_MS = 4000;
const FLUSH_INTERVAL_MS = 5000;
const MAX_BATCH = 50;
const MAX_QUEUE = 120;
/** Product views shorter than this are recorded but not counted as engaged views (server enforces too). */
export const MIN_ENGAGEMENT_MS = 1500;

interface SessionRecord {
  id: string;
  startedAt: number;
  lastSeenAt: number;
}

interface ActiveView {
  viewId: string;
  productId: string;
  categoryId?: string;
  activeMs: number;
  visibleSince: number | null;
}

const endpoint = (): string => {
  const explicit = (process.env.NEXT_PUBLIC_ANALYTICS_URL ?? "").trim();
  if (explicit) return explicit;
  return apiBaseUrl ? `${apiBaseUrl}/api/v1/analytics/events` : "";
};

const enabled = (): boolean => typeof window !== "undefined" && Boolean(endpoint());

function randomId(length = 20): string {
  try {
    const bytes = new Uint8Array(Math.ceil(length / 2));
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, length);
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`.slice(0, length);
  }
}

let memoryVisitorId: string | null = null;
let memorySession: SessionRecord | null = null;
let memorySource: string | null = null;

function getVisitorId(): string {
  if (memoryVisitorId) return memoryVisitorId;
  try {
    let id = window.localStorage.getItem(VISITOR_KEY);
    if (!id || id.length < 8) {
      id = randomId(24);
      window.localStorage.setItem(VISITOR_KEY, id);
    }
    memoryVisitorId = id;
    return id;
  } catch {
    memoryVisitorId = memoryVisitorId ?? randomId(24);
    return memoryVisitorId;
  }
}

function readSession(): SessionRecord | null {
  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SessionRecord>;
    if (!parsed?.id || typeof parsed.startedAt !== "number") return null;
    return { id: parsed.id, startedAt: parsed.startedAt, lastSeenAt: Number(parsed.lastSeenAt) || Date.now() };
  } catch {
    return null;
  }
}

function writeSession(session: SessionRecord): void {
  try {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* storage unavailable; in-memory session still works for this tab */
  }
}

let sessionState: SessionRecord | null = null;

function ensureSession(): { session: SessionRecord; isNew: boolean } {
  const now = Date.now();
  if (sessionState && now - sessionState.lastSeenAt <= SESSION_IDLE_MS) {
    sessionState.lastSeenAt = now;
    writeSession(sessionState);
    return { session: sessionState, isNew: false };
  }
  const existing = sessionState ?? readSession();
  if (existing && now - existing.lastSeenAt <= SESSION_IDLE_MS) {
    existing.lastSeenAt = now;
    sessionState = existing;
    writeSession(existing);
    return { session: existing, isNew: false };
  }
  const fresh: SessionRecord = { id: randomId(24), startedAt: now, lastSeenAt: now };
  sessionState = fresh;
  memorySession = fresh;
  writeSession(fresh);
  return { session: fresh, isNew: true };
}

function classifySource(): string {
  try {
    const stored = window.sessionStorage.getItem(SOURCE_KEY);
    if (stored) return stored;
  } catch {
    if (memorySource) return memorySource;
  }

  const params = new URLSearchParams(window.location.search);
  const utmMedium = (params.get("utm_medium") ?? "").toLowerCase();
  const utmSource = (params.get("utm_source") ?? "").toLowerCase();
  const referrer = document.referrer || "";
  let source = "direct";

  if (utmMedium && ["cpc", "ppc", "paid", "paidsearch", "display"].includes(utmMedium)) source = "paid";
  else if (utmMedium === "email" || utmSource === "email" || utmSource === "newsletter") source = "email";
  else if (["facebook", "instagram", "tiktok", "twitter", "x", "whatsapp", "youtube", "linkedin", "snapchat"].some((s) => utmSource.includes(s) || utmMedium.includes(s))) source = "social";
  else if (!referrer) source = "direct";
  else {
    try {
      const ref = new URL(referrer);
      if (ref.hostname === window.location.hostname) source = "internal";
      else if (/google|bing|yahoo|duckduckgo|yandex|baidu/i.test(ref.hostname)) source = "organic";
      else if (["facebook", "instagram", "tiktok", "twitter", "x.com", "whatsapp", "youtube", "linkedin"].some((s) => ref.hostname.includes(s))) source = "social";
      else source = "referral";
    } catch {
      source = "unknown";
    }
  }

  try {
    window.sessionStorage.setItem(SOURCE_KEY, source);
  } catch {
    memorySource = source;
  }
  return source;
}

function deviceType(): "desktop" | "mobile" | "tablet" | "unknown" {
  const width = window.innerWidth;
  if (!Number.isFinite(width) || width <= 0) return "unknown";
  if (width < 768) return "mobile";
  if (width < 1024) return "tablet";
  return "desktop";
}

function areaSlugFromStorage(): string {
  try {
    const raw = window.localStorage.getItem(AREA_STORAGE_KEY);
    if (!raw) return "";
    const parsed = JSON.parse(raw) as { slug?: string; area?: string; name?: string };
    const value = String(parsed.slug || parsed.area || parsed.name || "").trim().toLowerCase();
    if (value) return value.replace(/[^a-z0-9\u0980-\u09FF]+/g, "-").replace(/^-|-$/g, "").slice(0, 100);
  } catch {
    /* ignore */
  }
  return "";
}

// ------------------------------------------------------------------ queue & flush

let queue: Record<string, unknown>[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushInterval: ReturnType<typeof setInterval> | null = null;
let initialized = false;
let listenersAttached = false;

function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushAnalytics();
  }, FLUSH_DELAY_MS);
}

function sendBatch(events: Record<string, unknown>[], useBeacon: boolean): void {
  const url = endpoint();
  if (!url || events.length === 0) return;
  const body = JSON.stringify({ events });

  if (useBeacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    try {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon(url, blob)) return;
    } catch {
      /* fall through to fetch */
    }
  }

  try {
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
      credentials: "omit",
    }).catch(() => undefined);
  } catch {
    /* never let analytics break the app */
  }
}

export function flushAnalytics(useBeacon = false): void {
  if (typeof window === "undefined") return;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (queue.length === 0) return;
  const batch = queue.splice(0, MAX_BATCH);
  sendBatch(batch, useBeacon);
  if (queue.length > 0) scheduleFlush();
}

// ------------------------------------------------------------------ active time

let sessionActiveMs = 0;
let activeSince: number | null = null;
let currentView: ActiveView | null = null;
let pageEnded = false;

function startActiveClock(): void {
  if (activeSince === null && document.visibilityState === "visible") activeSince = Date.now();
}

function pauseActiveClock(): void {
  if (activeSince !== null) {
    sessionActiveMs += Date.now() - activeSince;
    activeSince = null;
  }
}

function currentSessionActiveMs(): number {
  return Math.round(sessionActiveMs + (activeSince !== null ? Date.now() - activeSince : 0));
}

// ------------------------------------------------------------------ public API

export function trackEvent(type: AnalyticsEventType, payload: TrackPayload = {}): void {
  if (!enabled()) return;
  const { session, isNew } = ensureSession();
  if (isNew) {
    // Emit session_started before the first event of a new session.
    queue.push({
      eventId: randomId(20),
      sessionId: session.id,
      visitorId: getVisitorId(),
      type: "session_started",
      occurredAt: new Date(session.startedAt).toISOString(),
      path: window.location.pathname,
      page: document.title,
      areaSlug: areaSlugFromStorage(),
      deviceType: deviceType(),
      trafficSource: classifySource(),
      referrer: document.referrer.slice(0, 500),
    });
  }

  queue.push({
    eventId: randomId(20),
    sessionId: session.id,
    visitorId: getVisitorId(),
    type,
    occurredAt: new Date().toISOString(),
    path: window.location.pathname,
    page: document.title.slice(0, 200),
    productId: payload.productId,
    categoryId: payload.categoryId,
    orderId: payload.orderId,
    durationMs: payload.durationMs,
    metadata: payload.metadata,
    areaSlug: areaSlugFromStorage(),
    deviceType: deviceType(),
    trafficSource: classifySource(),
    referrer: document.referrer.slice(0, 500),
  });

  if (queue.length > MAX_QUEUE) queue = queue.slice(-MAX_QUEUE);
  if (queue.length >= 15) flushAnalytics();
  else scheduleFlush();
}

/** Starts an active product view. Background-tab time is excluded from `activeMs`. */
export function beginProductView(productId: string, categoryId?: string): void {
  if (!enabled() || !productId) return;
  endProductView();
  currentView = {
    viewId: randomId(20),
    productId,
    categoryId: categoryId || undefined,
    activeMs: 0,
    visibleSince: document.visibilityState === "visible" ? performance.now() : null,
  };
  trackEvent("product_view", {
    productId,
    categoryId: categoryId || undefined,
    metadata: { viewId: currentView.viewId },
  });
}

/** Ends the current product view exactly once and sends the active duration. */
export function endProductView(): void {
  if (!currentView) return;
  const view = currentView;
  currentView = null;
  if (view.visibleSince !== null) {
    view.activeMs += Math.max(0, performance.now() - view.visibleSince);
    view.visibleSince = null;
  }
  const activeMs = Math.max(0, Math.round(view.activeMs));
  trackEvent("product_view_end", {
    productId: view.productId,
    categoryId: view.categoryId,
    durationMs: activeMs,
    metadata: { viewId: view.viewId, activeMs },
  });
  flushAnalytics();
}

function onVisibilityChange(): void {
  if (document.visibilityState === "hidden") {
    pauseActiveClock();
    if (currentView?.visibleSince !== null && currentView?.visibleSince !== undefined) {
      currentView.activeMs += Math.max(0, performance.now() - currentView.visibleSince);
      currentView.visibleSince = null;
    }
    flushAnalytics();
  } else {
    startActiveClock();
    if (currentView) currentView.visibleSince = performance.now();
  }
}

function onPageHide(): void {
  if (pageEnded) return;
  pageEnded = true;
  endProductView();
  pauseActiveClock();
  if (sessionState) {
    const durationMs = Math.max(0, Date.now() - sessionState.startedAt);
    trackEvent("session_end", {
      durationMs,
      metadata: { activeMs: currentSessionActiveMs() },
    });
  }
  flushAnalytics(true);
}

function onPageShow(): void {
  pageEnded = false;
  startActiveClock();
}

function attachListeners(): void {
  if (listenersAttached || typeof document === "undefined") return;
  listenersAttached = true;
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  if (!flushInterval) {
    flushInterval = setInterval(() => flushAnalytics(), FLUSH_INTERVAL_MS);
  }
}

/** Initialises session tracking and lifecycle listeners. Safe to call multiple times. */
export function initAnalytics(): void {
  if (!enabled() || initialized) return;
  initialized = true;
  startActiveClock();
  attachListeners();
  // ensureSession emits session_started on first track; call trackEvent with a
  // lightweight bootstrap only when a new session actually begins.
  const { isNew } = ensureSession();
  if (isNew) {
    queue.push({
      eventId: randomId(20),
      sessionId: sessionState!.id,
      visitorId: getVisitorId(),
      type: "session_started",
      occurredAt: new Date(sessionState!.startedAt).toISOString(),
      path: window.location.pathname,
      page: document.title,
      areaSlug: areaSlugFromStorage(),
      deviceType: deviceType(),
      trafficSource: classifySource(),
      referrer: document.referrer.slice(0, 500),
    });
    scheduleFlush();
  }
}

export { MIN_ENGAGEMENT_MS as ANALYTICS_MIN_ENGAGEMENT_MS };
