"use client";

import { useEffect } from "react";
import Link from "next/link";
import { SafeImage } from "@/components/safe-image";
import { Badge, EmptyState, Spinner } from "@/components/ui";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import { orderStatusLabel, orderStatusTone, paymentMethodLabel, paymentStatusLabel } from "@/lib/labels";
import { useOrderDetailQuery } from "@/lib/queries/orders";
import { useAuthUserId } from "@/lib/queries/use-auth";

export function OrderDetail({ id, placed }: { id: string; placed: boolean }) {
  const userId = useAuthUserId();
  const detailQuery = useOrderDetailQuery(userId, id);
  const data = detailQuery.data ?? null;

  useEffect(() => {
    if (!placed) return;
    document.body.classList.add("order-confirmation-mode");
    return () => document.body.classList.remove("order-confirmation-mode");
  }, [placed]);

  if (detailQuery.isError && !data) {
    return (
      <EmptyState
        title="Order not found"
        description="We could not find this order."
        action={
          <Link href="/account/orders" className="text-sm font-semibold text-brand-600 hover:underline">
            Back to orders
          </Link>
        }
      />
    );
  }
  if (!data) {
    return (
      <div className="flex justify-center py-20">
        <Spinner className="text-brand-500" />
      </div>
    );
  }

  const { order, sellerOrders, payment } = data;
  const shippingText = [order.shippingAddress?.addressLine, order.shippingAddress?.area, order.shippingAddress?.district, order.shippingAddress?.division, order.shippingAddress?.postalCode].filter(Boolean).join(", ");

  if (placed) return (
    <div className="order-confirmation-page mx-auto flex w-full max-w-2xl flex-col gap-5 py-2 sm:py-8">
      <section className="rounded-3xl border border-success/30 bg-success-soft p-5 sm:p-8">
        <div aria-hidden="true" className="mb-4 grid h-14 w-14 place-items-center rounded-full bg-white text-3xl font-bold text-success">✓</div>
        <p className="text-sm font-bold uppercase tracking-wider text-success">Order confirmed</p>
        <h1 className="mt-2 text-3xl font-extrabold leading-tight text-ink sm:text-4xl">Thank you!</h1>
        <p className="mt-2 text-lg leading-relaxed text-ink">Your order was placed successfully.</p>
        <p className="mt-4 break-all rounded-xl bg-white/80 p-3 text-base font-semibold text-ink">Order #{order.orderCode}</p>
        <p className="mt-2 text-base text-ink-muted">Placed {formatDate(order.placedAt)}</p>
      </section>
      <section className="rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <h2 className="text-lg font-bold text-ink">Order summary</h2>
        <ul className="mt-3 divide-y divide-line">
          {sellerOrders.flatMap((sellerOrder) => sellerOrder.items).map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-4 py-3 text-base">
              <span className="min-w-0 break-words text-ink">{item.productName} <span className="text-ink-muted">× {item.quantity}</span></span>
              <span className="shrink-0 font-semibold text-ink">{formatMoney(item.subtotal)}</span>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex items-center justify-between border-t border-line pt-4 text-lg font-bold text-ink">
          <span>Total</span><span>{formatMoney(order.total)}</span>
        </div>
        <p className="mt-2 text-base text-ink-muted">{paymentMethodLabel(order.paymentMethod)} · {paymentStatusLabel(order.paymentStatus)}</p>
      </section>
      <section className="rounded-2xl border border-line bg-surface p-5 sm:p-6">
        <h2 className="text-lg font-bold text-ink">Delivery address</h2>
        {order.shippingAddress ? <>
          <p className="mt-2 text-base font-medium text-ink">{order.shippingAddress.recipientName}</p>
          <p className="text-base text-ink-muted">{order.shippingAddress.phone}</p>
          <p className="break-words text-base text-ink-muted">{shippingText || (typeof order.shippingAddress.latitude === "number" && typeof order.shippingAddress.longitude === "number" ? `Coordinates: ${order.shippingAddress.latitude}, ${order.shippingAddress.longitude}` : "Location details unavailable")}</p>
        </> : <p className="mt-2 text-base text-ink-muted">Location details unavailable</p>}
      </section>
      <Link href={`/account/orders/${order.id}`} className="inline-flex min-h-14 w-full items-center justify-center rounded-full bg-brand-500 px-6 text-lg font-bold text-white hover:bg-brand-600">View order details</Link>
      <Link href="/" className="py-2 text-center text-base font-semibold text-brand-600 underline">Continue shopping</Link>
    </div>
  );

  return (
    <div className="order-confirmation flex min-w-0 flex-col gap-5 sm:gap-6">
      {placed && (
        <section className="flex min-w-0 flex-col gap-4 rounded-2xl border border-success/30 bg-success-soft p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div className="flex min-w-0 items-start gap-3 sm:gap-4">
            <span aria-hidden="true" className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-white text-2xl font-bold text-success">✓</span>
            <div className="min-w-0">
              <p className="text-sm font-bold uppercase tracking-wide text-success">Order confirmed</p>
              <h1 className="mt-1 text-xl font-bold leading-tight text-ink sm:text-2xl">Thank you. Your order was placed successfully.</h1>
              <p className="mt-1 text-sm text-ink-muted">We&apos;ll keep you updated as your order moves forward.</p>
              <p className="mt-2 break-all text-base font-semibold text-ink">Order #{order.orderCode}</p>
            </div>
          </div>
          <Link href="/account/orders" className="inline-flex h-11 w-full shrink-0 items-center justify-center rounded-full bg-success px-5 text-sm font-semibold text-white hover:brightness-95 sm:w-auto">
            View my orders
          </Link>
        </section>
      )}

      <div>
        <Link href="/account/orders" className="text-sm text-ink-muted hover:text-brand-600">← Back to orders</Link>
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2 sm:gap-3">
          <h1 className="break-all text-xl font-bold text-ink sm:text-2xl">Order #{order.orderCode}</h1>
          <Badge tone={orderStatusTone(order.status)}>{orderStatusLabel(order.status)}</Badge>
          {detailQuery.isFetching && (
            <span className="text-xs font-medium text-ink-faint" role="status">
              Updating…
            </span>
          )}
        </div>
        <p className="text-base text-ink-muted sm:text-sm">Placed {formatDate(order.placedAt)}</p>
      </div>

      {sellerOrders.map((sellerOrder) => (
        <section key={sellerOrder.id} className="min-w-0 rounded-[var(--radius-card)] border border-line bg-surface p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Link href={`/store/${sellerOrder.storeId}`} className="font-semibold text-ink hover:text-brand-600">
              {sellerOrder.storeName}
            </Link>
            <Badge tone={orderStatusTone(sellerOrder.status)}>{orderStatusLabel(sellerOrder.status)}</Badge>
          </div>

          {(sellerOrder.carrier || sellerOrder.trackingNumber) && (
            <p className="mt-1 text-sm text-ink-muted">
              {sellerOrder.carrier && <>Carrier: {sellerOrder.carrier}. </>}
              {sellerOrder.trackingNumber && <>Tracking: {sellerOrder.trackingNumber}</>}
            </p>
          )}

          <ul className="mt-3 divide-y divide-line">
            {sellerOrder.items.map((item) => (
              <li key={item.id} className="flex min-w-0 gap-3 py-3">
                <Link href={`/product/${item.productId}`} className="h-20 w-20 shrink-0 overflow-hidden rounded-lg border border-line bg-surface-muted sm:h-16 sm:w-16">
                  <SafeImage src={item.image} alt={item.productName} className="h-full w-full" />
                </Link>
                <div className="min-w-0 flex-1">
                  <Link href={`/product/${item.productId}`} className="line-clamp-2 text-base font-medium text-ink hover:text-brand-600 sm:line-clamp-1 sm:text-sm">
                    {item.productName}
                  </Link>
                  {item.variantAttributes && Object.keys(item.variantAttributes).length > 0 && (
                    <p className="text-xs text-ink-faint">
                      {Object.entries(item.variantAttributes).map(([key, value]) => `${key}: ${value}`).join(", ")}
                    </p>
                  )}
                  <p className="text-base text-ink-muted sm:text-sm">
                    {formatMoney(item.unitPrice)} × {item.quantity}
                  </p>
                </div>
                <span className="max-w-[42%] shrink-0 break-words text-right text-base font-semibold text-ink sm:text-sm">{formatMoney(item.subtotal)}</span>
              </li>
            ))}
          </ul>

          {sellerOrder.timeline.length > 0 && (
            <ol className="mt-3 flex flex-col gap-1 border-t border-line pt-3 text-sm">
              {sellerOrder.timeline.map((event, index) => (
                <li key={index} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="text-ink-muted">{orderStatusLabel(event.status)}</span>
                  <span className="text-xs text-ink-faint">{formatDateTime(event.at)}</span>
                </li>
              ))}
            </ol>
          )}

          <dl className="mt-3 space-y-1 border-t border-line pt-3 text-sm">
            <Row label="Subtotal" value={formatMoney(sellerOrder.subtotal)} />
            <Row label="Shipping" value={formatMoney(sellerOrder.shippingFee)} />
            {sellerOrder.vouchersDiscount > 0 && <Row label="Discount" value={`− ${formatMoney(sellerOrder.vouchersDiscount)}`} />}
            <Row label="Total" value={formatMoney(sellerOrder.total)} strong />
          </dl>
        </section>
      ))}

      <section className="grid min-w-0 gap-4 sm:grid-cols-2 sm:gap-4">
        <div className="min-w-0 break-words rounded-[var(--radius-card)] border border-line bg-surface p-3 sm:p-4">
          <h2 className="text-base font-semibold text-ink sm:text-sm">Delivery address</h2>
          {order.shippingAddress ? (
            <address className="mt-2 text-base not-italic leading-relaxed text-ink-muted sm:text-sm">
              <p className="font-medium text-ink">{order.shippingAddress.recipientName}</p>
              <p>{order.shippingAddress.phone}</p>
              <p>{shippingText || (typeof order.shippingAddress.latitude === "number" && typeof order.shippingAddress.longitude === "number" ? `Coordinates: ${order.shippingAddress.latitude}, ${order.shippingAddress.longitude}` : "Location details unavailable")}</p>
            </address>
          ) : (
            <p className="mt-2 text-sm text-ink-muted">No address on file.</p>
          )}
        </div>
        <div className="min-w-0 break-words rounded-[var(--radius-card)] border border-line bg-surface p-3 sm:p-4">
          <h2 className="text-base font-semibold text-ink sm:text-sm">Payment</h2>
          <dl className="mt-2 space-y-1 text-base sm:text-sm">
            <Row label="Method" value={paymentMethodLabel(order.paymentMethod)} />
            <Row label="Status" value={paymentStatusLabel(order.paymentStatus)} />
            <Row label="Total" value={formatMoney(order.total)} strong />
          </dl>
          {payment.length > 0 && payment[0].reference && (
            <p className="mt-1 text-xs text-ink-faint">Reference: {payment[0].reference}</p>
          )}
        </div>
      </section>
    </div>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <dt className="text-ink-muted">{label}</dt>
      <dd className={strong ? "font-bold text-ink" : "font-medium text-ink"}>{value}</dd>
    </div>
  );
}
