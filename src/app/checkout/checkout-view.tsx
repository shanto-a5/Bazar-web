"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Alert, Badge, Button, Field, Input, Spinner, Textarea, cn } from "@/components/ui";
import { useSession } from "@/components/session-provider";
import { SafeImage } from "@/components/safe-image";
import { ApiError } from "@/lib/api/client";
import { formatMoney } from "@/lib/format";
import { detectAddress } from "@/lib/geocode";
import { flushAnalytics, trackEvent } from "@/lib/analytics";
import { OrderAttemptKeys, orderAttemptFingerprint } from "@/lib/idempotency";
import { useAddressMutations, useAddressesQuery } from "@/lib/queries/account";
import { useAuthUserId } from "@/lib/queries/use-auth";
import { useCartQuery } from "@/lib/queries/cart";
import {
  useCheckoutPreviewQuery,
  useCreateOrderMutation,
  useEligibleVouchersQuery,
} from "@/lib/queries/checkout";
import { usePaymentMethodsQuery } from "@/lib/queries/catalog";
import { CHECKOUT_PREVIEW_DEBOUNCE_MS } from "@/lib/queries/policies";
import { useDebouncedValue } from "@/lib/queries/use-debounced-value";
import { useOnlineStatus } from "@/lib/queries/use-online";
import type { AddressDto, AddressInput, DeliveryMethodId, PaymentMethod } from "@/lib/types";

const emptyForm = (name: string, phone: string): AddressInput => ({
  label: "Home",
  recipientName: name,
  phone,
  division: "",
  district: "",
  area: "",
  addressLine: "",
  postalCode: "",
  instructions: "",
  latitude: null,
  longitude: null,
});

function toInput(address: AddressDto): AddressInput {
  return {
    label: address.label,
    recipientName: address.recipientName,
    phone: address.phone,
    division: address.division,
    district: address.district,
    area: address.area,
    addressLine: address.addressLine,
    postalCode: address.postalCode,
    instructions: address.instructions ?? "",
    latitude: address.latitude ?? null,
    longitude: address.longitude ?? null,
  };
}

function UnavailablePaymentModal({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        className="absolute inset-0 bg-ink/50 backdrop-blur-sm"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="unavailable-payment-title"
        className="relative w-full max-w-sm rounded-2xl border border-line bg-surface p-6 shadow-xl"
      >
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className="absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-full text-ink-muted hover:bg-surface-muted"
        >
          ✕
        </button>
        <h2 id="unavailable-payment-title" className="text-lg font-bold text-ink">
          Online Payment Unavailable
        </h2>
        <p className="mt-2 text-sm text-ink-muted">
          This service is unavailable right now. We will implement that very soon.
        </p>
        <Button size="lg" fullWidth className="mt-6" onClick={onClose}>
          Got It
        </Button>
      </div>
    </div>
  );
}

export function CheckoutView() {
  const router = useRouter();
  const { user } = useSession();
  const userId = useAuthUserId();
  const online = useOnlineStatus();

  const cartQuery = useCartQuery(userId);
  const addressesQuery = useAddressesQuery(userId);
  const paymentQuery = usePaymentMethodsQuery();
  const vouchersQuery = useEligibleVouchersQuery(userId);
  const addressMutations = useAddressMutations(userId);
  const createOrder = useCreateOrderMutation(userId);

  const cart = cartQuery.data ?? null;
  const addresses = useMemo(() => addressesQuery.data?.addresses ?? [], [addressesQuery.data]);
  const payments = paymentQuery.data?.methods ?? [];
  const paymentNote = paymentQuery.data?.note ?? "";
  const vouchers = vouchersQuery.data?.quotes ?? [];

  const [useForm, setUseForm] = useState(false);
  const [selectedAddressId, setSelectedAddressId] = useState<string>("");
  const [form, setForm] = useState<AddressInput>(() => emptyForm(user?.name ?? "", user?.phone ?? ""));

  const [deliveryMethod, setDeliveryMethod] = useState<DeliveryMethodId>("standard");
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("cod");
  const [voucherCode, setVoucherCode] = useState<string | undefined>(undefined);
  const [showUnavailablePaymentModal, setShowUnavailablePaymentModal] = useState(false);

  const [busy, setBusy] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locationNote, setLocationNote] = useState<string | null>(null);

  const attemptKeysRef = useRef(new OrderAttemptKeys());
  const reconcileRef = useRef<string | null>(null);
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (reconcileTimerRef.current) clearTimeout(reconcileTimerRef.current);
    };
  }, []);

  // The default address is derived while the shopper has not picked one yet,
  // so the address book is usable on the very first render without an effect.
  const defaultAddressId = useMemo(
    () => (addresses.find((address) => address.isDefault) ?? addresses[0])?.id ?? "",
    [addresses],
  );
  const activeSelectedAddressId = selectedAddressId || defaultAddressId;
  const showAddressForm = useForm || addresses.length === 0;

  // Cart fingerprint: changes whenever a line/quantity/selection or cart data version changes.
  const cartStamp = useMemo(() => {
    if (!cartQuery.data) return "none";
    const lines = cartQuery.data.items
      .map((line) => `${line.id}:${line.quantity}:${line.selected ? 1 : 0}`)
      .sort()
      .join(",");
    return `${cartQuery.dataUpdatedAt}:${lines}`;
  }, [cartQuery.data, cartQuery.dataUpdatedAt]);

  const debouncedDelivery = useDebouncedValue(deliveryMethod, CHECKOUT_PREVIEW_DEBOUNCE_MS);
  const debouncedVoucher = useDebouncedValue(voucherCode, CHECKOUT_PREVIEW_DEBOUNCE_MS);
  const hasSelectedLines = Boolean(cart && cart.items.some((line) => line.selected));
  const previewQuery = useCheckoutPreviewQuery(
    userId,
    { deliveryMethod: debouncedDelivery, voucherCode: debouncedVoucher, cartStamp },
    { enabled: hasSelectedLines },
  );

  const inputsSettled =
    debouncedDelivery === deliveryMethod && (debouncedVoucher ?? "") === (voucherCode ?? "");
  // Placement is only allowed when the server-verified preview matches the
  // exact current inputs + cart state and is not refreshing or failed.
  const verified =
    previewQuery.isSuccess &&
    !previewQuery.isFetching &&
    !previewQuery.isPlaceholderData &&
    !previewQuery.isError &&
    inputsSettled &&
    Boolean(previewQuery.data);
  const previewFailed = previewQuery.isError && inputsSettled && hasSelectedLines;

  const checkoutTracked = useRef(false);
  useEffect(() => {
    if (checkoutTracked.current || !cart || cart.items.length === 0) return;
    checkoutTracked.current = true;
    trackEvent("checkout_initiated", {
      metadata: {
        itemCount: cart.itemCount,
        selectedItems: cart.items.filter((line) => line.selected).length,
        total: cart.grandTotal,
      },
    });
  }, [cart]);

  const selectedAddress = useMemo(
    () => addresses.find((address) => address.id === activeSelectedAddressId) ?? null,
    [addresses, activeSelectedAddressId],
  );

  const effectiveAddress: AddressInput | null = showAddressForm
    ? form
    : selectedAddress
      ? toInput(selectedAddress)
      : null;

  function update<K extends keyof AddressInput>(key: K, value: AddressInput[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  async function useMyLocation() {
    setLocating(true);
    setLocationNote(null);
    const result = await detectAddress();
    setLocating(false);
    if (result.ok) {
      setUseForm(true);
      setForm((prev) => ({
        ...prev,
        division: result.suggestion.division || prev.division,
        district: result.suggestion.district || prev.district,
        area: result.suggestion.area || prev.area,
        addressLine: result.suggestion.addressLine || prev.addressLine,
        latitude: result.suggestion.latitude ?? prev.latitude,
        longitude: result.suggestion.longitude ?? prev.longitude,
      }));
      setLocationNote("We filled what we could — please check and complete the address.");
    } else {
      setLocationNote(
        result.reason === "denied"
          ? "Location permission was denied. Please enter your address manually."
          : "We could not detect your location. Please enter your address manually.",
      );
    }
  }

  async function submitOrder(options: { reconcile?: boolean } = {}) {
    if (!effectiveAddress) {
      setError("Please choose or add a delivery address.");
      return;
    }
    if (!verified) {
      setError(
        previewFailed
          ? "We could not verify your order totals. Please retry the calculation first."
          : "Please wait until your order totals are verified.",
      );
      return;
    }
    if (!online) {
      setError("You're offline. Reconnect to place your order.");
      return;
    }
    const hasValidCoordinates =
      typeof effectiveAddress.latitude === "number" &&
      typeof effectiveAddress.longitude === "number" &&
      Number.isFinite(effectiveAddress.latitude) &&
      effectiveAddress.latitude >= -90 &&
      effectiveAddress.latitude <= 90 &&
      Number.isFinite(effectiveAddress.longitude) &&
      effectiveAddress.longitude >= -180 &&
      effectiveAddress.longitude <= 180;
    if (
      !effectiveAddress.recipientName.trim() ||
      !effectiveAddress.phone.trim() ||
      (!hasValidCoordinates && (!effectiveAddress.division.trim() || !effectiveAddress.district.trim()))
    ) {
      setError(
        hasValidCoordinates
          ? "Please enter the recipient name and phone number."
          : "Please enter the recipient, phone, division, and district, or provide valid coordinates.",
      );
      return;
    }

    const fingerprint = orderAttemptFingerprint({
      address: effectiveAddress,
      paymentMethod,
      deliveryMethod,
      voucherCode: voucherCode ?? null,
      cartStamp,
    });
    const { key } = attemptKeysRef.current.keyFor(fingerprint);

    setError(null);
    if (!options.reconcile) setBusy(true);

    try {
      if (showAddressForm && !options.reconcile) {
        // Persist the address before ordering so it is available immediately in
        // the address book and the confirmation screen; a failed save never
        // blocks the order because the order carries the address itself.
        await addressMutations.create.mutateAsync(effectiveAddress).catch(() => undefined);
      }
      const receipt = await createOrder.mutateAsync({
        address: effectiveAddress,
        paymentMethod,
        deliveryMethod,
        voucherCode,
        idempotencyKey: key,
      });
      attemptKeysRef.current.reset();
      reconcileRef.current = null;
      setReconciling(false);
      trackEvent("order_placed", {
        orderId: receipt.order.id,
        metadata: {
          paymentMethod,
          deliveryMethod,
          itemCount: cart?.itemCount ?? null,
        },
      });
      flushAnalytics();
      router.push(`/account/orders/${receipt.order.id}?placed=1`);
    } catch (err) {
      if (!aliveRef.current) return;
      const apiError = err instanceof ApiError ? err : null;
      const definiteFailure =
        apiError !== null &&
        apiError.status >= 400 &&
        apiError.status < 500 &&
        apiError.status !== 408 &&
        apiError.status !== 409 &&
        apiError.status !== 429;
      if (definiteFailure) {
        attemptKeysRef.current.reset();
        reconcileRef.current = null;
        setBusy(false);
        setReconciling(false);
        setError(apiError?.message ?? "Could not place your order. Please try again.");
        return;
      }
      // Ambiguous outcome (network/timeout/5xx/conflict): keep the same
      // idempotency key and reconcile once automatically; the server replays
      // the original receipt if the first attempt reached it.
      if (reconcileRef.current !== key) {
        reconcileRef.current = key;
        setBusy(true);
        setReconciling(true);
        setError(null);
        reconcileTimerRef.current = setTimeout(() => {
          reconcileTimerRef.current = null;
          if (aliveRef.current) void submitOrder({ reconcile: true });
        }, 1500);
        return;
      }
      setBusy(false);
      setReconciling(false);
      setError("We couldn't confirm your order. Please try again — it is safe and won't create a duplicate order.");
    }
  }

  if ((cartQuery.isPending && !cart) || (addressesQuery.isPending && !addressesQuery.data)) {
    return (
      <div className="flex justify-center py-20">
        <Spinner className="text-brand-500" />
      </div>
    );
  }

  if (!cart) {
    return (
      <Alert>
        {cartQuery.error instanceof ApiError ? cartQuery.error.message : "Could not load your cart."}{" "}
        <button type="button" className="font-semibold underline" onClick={() => void cartQuery.refetch()}>
          Try again
        </button>
      </Alert>
    );
  }

  if (cart.items.length === 0) {
    return (
      <Alert tone="info">
        Your cart is empty.{" "}
        <Link href="/catalogue" className="underline">Start shopping</Link>.
      </Alert>
    );
  }

  if (!hasSelectedLines) {
    return (
      <Alert tone="info">
        None of your cart items are selected.{" "}
        <Link href="/cart" className="underline">Select items in your cart</Link> to check out.
      </Alert>
    );
  }

  const previewTotals = verified && previewQuery.data ? previewQuery.data.totals : null;
  const totals = previewTotals
    ? {
        subtotal: previewTotals.subtotal,
        shipping: previewTotals.shippingTotal,
        discount: previewTotals.voucherDiscount,
        total: previewTotals.grandTotal,
      }
    : {
        subtotal: cart.subtotal,
        shipping: cart.shippingTotal,
        discount: cart.voucherDiscount,
        total: cart.grandTotal,
      };
  const shippingLabel = deliveryMethod === "express" ? "Express delivery" : "Standard delivery";
  const placeDisabled = busy || !verified || !online || !hasSelectedLines;

  return (
    <div className="grid gap-8 lg:grid-cols-[1fr_20rem]">
      <div className="flex flex-col gap-5">
        {error && <Alert>{error}</Alert>}
        {cartQuery.isError && (
          <Alert tone="info">
            Could not refresh your cart — showing the last known items.{" "}
            <button type="button" className="font-semibold underline" onClick={() => void cartQuery.refetch()}>
              Retry
            </button>
          </Alert>
        )}

        <section className="rounded-[var(--radius-card)] border border-line bg-surface p-5">
          <div className="flex items-center justify-between">
            <h2 className="font-bold text-ink">Delivery address</h2>
            <button type="button" className="text-sm font-medium text-brand-600 hover:underline disabled:opacity-50" onClick={useMyLocation} disabled={locating}>
              {locating ? "Detecting…" : "Use my location"}
            </button>
          </div>
          {locationNote && <p className="mt-2 text-xs text-ink-muted">{locationNote}</p>}

          {addresses.length > 0 && !showAddressForm && (
            <div className="mt-3 flex flex-col gap-2">
              {addresses.map((address) => (
                <label
                  key={address.id}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm",
                    activeSelectedAddressId === address.id ? "border-brand-400 bg-brand-50/40" : "border-line",
                  )}
                >
                  <input
                    type="radio"
                    name="address"
                    className="mt-0.5"
                    checked={activeSelectedAddressId === address.id}
                    onChange={() => { setUseForm(false); setSelectedAddressId(address.id); }}
                  />
                  <span>
                    <span className="font-semibold text-ink">{address.recipientName}</span>
                    {address.isDefault && <Badge tone="brand" className="ml-2">Default</Badge>}
                    <span className="block text-ink-muted">{address.phone}</span>
                    <span className="block break-words text-ink-muted">
                      {[address.addressLine, address.area, address.district, address.division, address.postalCode].filter(Boolean).join(", ") ||
                        (typeof address.latitude === "number" && typeof address.longitude === "number"
                          ? `Coordinates: ${address.latitude}, ${address.longitude}`
                          : "Location saved")}
                    </span>
                  </span>
                </label>
              ))}
              <button type="button" className="self-start text-sm font-medium text-brand-600 hover:underline" onClick={() => setUseForm(true)}>
                + Add a new address
              </button>
            </div>
          )}

          {showAddressForm && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="Full name" htmlFor="recipientName">
                <Input id="recipientName" value={form.recipientName} onChange={(e) => update("recipientName", e.target.value)} />
              </Field>
              <Field label="Mobile number" htmlFor="phone">
                <Input id="phone" inputMode="numeric" value={form.phone} onChange={(e) => update("phone", e.target.value)} />
              </Field>
              <Field label="Division" htmlFor="division">
                <Input id="division" value={form.division} onChange={(e) => update("division", e.target.value)} placeholder="e.g. Dhaka" />
              </Field>
              <Field label="District" htmlFor="district">
                <Input id="district" value={form.district} onChange={(e) => update("district", e.target.value)} placeholder="e.g. Dhaka" />
              </Field>
              <Field label="Area" htmlFor="area">
                <Input id="area" value={form.area ?? ""} onChange={(e) => update("area", e.target.value)} placeholder="Optional" />
              </Field>
              <Field label="Postal code" htmlFor="postalCode">
                <Input id="postalCode" value={form.postalCode ?? ""} onChange={(e) => update("postalCode", e.target.value)} placeholder="Optional" inputMode="numeric" />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Street address" htmlFor="addressLine">
                  <Input id="addressLine" value={form.addressLine} onChange={(e) => update("addressLine", e.target.value)} placeholder="House, road, landmark (optional)" />
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label="Delivery instructions" htmlFor="instructions">
                  <Textarea id="instructions" value={form.instructions ?? ""} onChange={(e) => update("instructions", e.target.value)} placeholder="Optional" />
                </Field>
              </div>
              {addresses.length > 0 && (
                <button type="button" className="self-start text-sm font-medium text-brand-600 hover:underline sm:col-span-2" onClick={() => setUseForm(false)}>
                  Use a saved address instead
                </button>
              )}
            </div>
          )}
        </section>

        <section className="rounded-[var(--radius-card)] border border-line bg-surface p-5">
          <h2 className="font-bold text-ink">Delivery method</h2>
          <div className="mt-3 flex flex-col gap-2">
            {(["standard", "express"] as DeliveryMethodId[]).map((method) => (
              <label key={method} className={cn("flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm", deliveryMethod === method ? "border-brand-400 bg-brand-50/40" : "border-line")}>
                <input type="radio" name="delivery" className="mt-0.5" checked={deliveryMethod === method} onChange={() => setDeliveryMethod(method)} />
                <span>
                  <span className="font-medium capitalize text-ink">{method}</span>
                  <span className="block text-xs text-ink-muted">
                    {method === "express" ? "Priority handling for faster arrival (1–2 days)" : "Store dispatch with tracking (2–5 days)"}
                  </span>
                </span>
              </label>
            ))}
          </div>
        </section>

        <section className="rounded-[var(--radius-card)] border border-line bg-surface p-5">
          <h2 className="font-bold text-ink">Payment method</h2>
          <div className="mt-3 flex flex-col gap-2">
            {payments.map((method) => {
              const isCod = method.id === "cod";
              return (
                <label
                  key={method.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm",
                    paymentMethod === method.id ? "border-brand-400 bg-brand-50/40" : "border-line",
                  )}
                  onClick={(e) => {
                    if (!isCod) {
                      e.preventDefault();
                      setShowUnavailablePaymentModal(true);
                    }
                  }}
                >
                  <input
                    type="radio"
                    name="payment"
                    checked={paymentMethod === method.id}
                    onChange={() => {
                      if (isCod) {
                        setPaymentMethod("cod");
                      } else {
                        setShowUnavailablePaymentModal(true);
                      }
                    }}
                  />
                  <span className="font-medium text-ink">{method.label}</span>
                </label>
              );
            })}
            {payments.length === 0 && <p className="text-sm text-ink-muted">Cash on delivery</p>}
            {paymentNote && <p className="text-xs text-ink-faint">{paymentNote}</p>}
          </div>
        </section>

        {vouchers.length > 0 && (
          <section className="rounded-[var(--radius-card)] border border-line bg-surface p-5">
            <h2 className="font-bold text-ink">Vouchers</h2>
            <div className="mt-3 flex flex-col gap-2">
              {vouchers.map((voucher) => (
                <button
                  key={voucher.id}
                  type="button"
                  disabled={!voucher.valid}
                  onClick={() => setVoucherCode(voucherCode === voucher.code ? undefined : voucher.code)}
                  className={cn(
                    "flex items-center justify-between rounded-lg border p-3 text-left text-sm disabled:opacity-50",
                    voucherCode === voucher.code ? "border-brand-400 bg-brand-50/40" : "border-line",
                  )}
                >
                  <span>
                    <span className="font-semibold text-ink">{voucher.title}</span>
                    <span className="block text-xs text-ink-muted">{voucher.description || voucher.code}</span>
                    {!voucher.valid && voucher.reason && <span className="block text-xs text-danger">{voucher.reason}</span>}
                  </span>
                  {voucher.discount > 0 && <Badge tone="success">− {formatMoney(voucher.discount)}</Badge>}
                </button>
              ))}
            </div>
          </section>
        )}
      </div>

      <aside className="lg:sticky lg:top-24 lg:self-start">
        <div className="rounded-[var(--radius-card)] border border-line bg-surface p-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-bold text-ink">Order summary</h2>
            {(previewQuery.isFetching || !inputsSettled) && !previewFailed && (
              <span className="text-xs font-medium text-ink-faint" role="status">
                Verifying totals…
              </span>
            )}
          </div>
          <ul className="mt-3 flex flex-col gap-2">
            {cart.items.filter((line) => line.selected).map((line) => (
              <li key={line.id} className="flex items-center gap-3 text-sm">
                <div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg border border-line bg-surface-muted">
                  <SafeImage src={line.image} alt="" className="h-full w-full" />
                </div>
                <span className="min-w-0 flex-1 truncate text-ink-muted">{line.name}</span>
                <span className="shrink-0 text-ink-muted">×{line.quantity}</span>
                <span className="shrink-0 font-medium text-ink">{formatMoney(line.subtotal)}</span>
              </li>
            ))}
          </ul>

          <dl className="mt-4 space-y-2 border-t border-line pt-4 text-sm">
            <Row label="Subtotal" value={formatMoney(totals.subtotal)} />
            <Row label={shippingLabel} value={formatMoney(totals.shipping)} />
            {totals.discount > 0 && <Row label="Voucher discount" value={`− ${formatMoney(totals.discount)}`} tone="success" />}
            <div className="border-t border-line pt-2">
              <Row label="Total" value={formatMoney(totals.total)} strong />
            </div>
          </dl>

          {previewFailed ? (
            <div className="mt-3 rounded-lg border border-danger/30 bg-danger-soft p-3 text-xs font-medium text-danger">
              <p>We couldn&apos;t verify your order totals, so ordering is paused. Your totals may have changed.</p>
              <button
                type="button"
                className="mt-1 font-bold underline"
                onClick={() => void previewQuery.refetch()}
              >
                Retry calculation
              </button>
            </div>
          ) : !verified ? (
            <p className="mt-3 text-xs font-medium text-ink-faint" role="status">
              {reconciling
                ? "Confirming your order…"
                : "Verifying the latest prices, stock and delivery total before you can place the order."}
            </p>
          ) : (
            <p className="mt-3 text-xs font-medium text-success" role="status">
              Totals verified with the server.
            </p>
          )}

          {!online && (
            <p className="mt-2 text-xs font-semibold text-danger" role="status">
              You&apos;re offline. Reconnect to place your order.
            </p>
          )}

          <Button size="lg" fullWidth className="mt-5" disabled={placeDisabled} onClick={() => void submitOrder()}>
            {busy ? (reconciling ? "Confirming order…" : "Placing order…") : "Place order"}
          </Button>
          <Link href="/cart" className="mt-3 block text-center text-sm font-medium text-brand-600 hover:underline">
            Back to cart
          </Link>
        </div>
      </aside>

      {showUnavailablePaymentModal && (
        <UnavailablePaymentModal onClose={() => setShowUnavailablePaymentModal(false)} />
      )}
    </div>
  );
}

function Row({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: "success" }) {
  return (
    <div className="flex items-center justify-between">
      <dt className={strong ? "font-semibold text-ink" : "text-ink-muted"}>{label}</dt>
      <dd className={strong ? "font-bold text-ink" : tone === "success" ? "font-medium text-success" : "font-medium text-ink"}>{value}</dd>
    </div>
  );
}
