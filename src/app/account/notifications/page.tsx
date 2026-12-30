"use client";

import { useState } from "react";
import { Badge, Button, EmptyState, Spinner, cn } from "@/components/ui";
import { getBrowserApi } from "@/lib/api/bazar-api";
import { formatRelative } from "@/lib/format";
import { useAuthUserId } from "@/lib/queries/use-auth";
import { useNotificationMutations, useNotificationsQuery } from "@/lib/queries/notifications";
import { requestBrowserPushToken } from "@/lib/firebase-messaging";

export default function NotificationsPage() {
  const api = getBrowserApi();
  const userId = useAuthUserId();
  const notificationsQuery = useNotificationsQuery(userId);
  const mutations = useNotificationMutations(userId);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const items = notificationsQuery.data?.notifications ?? null;
  const loadingError = notificationsQuery.isError && !items;

  async function enablePush() {
    setPushBusy(true);
    setPushMessage(null);
    try {
      const token = await requestBrowserPushToken();
      await api.registerPushDevice(token);
      setPushMessage("Browser notifications are enabled on this device.");
    } catch (cause) {
      setPushMessage(cause instanceof Error ? cause.message : "Browser notifications could not be enabled.");
    } finally {
      setPushBusy(false);
    }
  }

  function markRead(id: string, wasUnread: boolean) {
    setActionError(null);
    mutations.markRead.mutate(
      { id, wasUnread },
      { onError: () => setActionError("Could not update the notification. Please try again.") },
    );
  }

  function markAll() {
    setActionError(null);
    mutations.markAll.mutate(undefined, {
      onError: () => setActionError("Could not update notifications."),
    });
  }

  function remove(id: string) {
    setActionError(null);
    mutations.remove.mutate(id, {
      onError: () => setActionError("Could not delete the notification."),
    });
  }

  if (loadingError) {
    return (
      <EmptyState
        title="Something went wrong"
        description="Could not load your notifications."
        action={
          <Button variant="outline" size="sm" onClick={() => void notificationsQuery.refetch()}>
            Try again
          </Button>
        }
      />
    );
  }
  if (!items) {
    return (
      <div className="flex justify-center py-20">
        <Spinner className="text-brand-500" />
      </div>
    );
  }

  const hasUnread = items.some((n) => !n.read);
  const busy = pushBusy || mutations.markAll.isPending || mutations.remove.isPending;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-ink">Notifications</h1>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={busy} onClick={enablePush}>Enable browser notifications</Button>
          {hasUnread && <Button variant="outline" size="sm" disabled={busy} onClick={markAll}>Mark all read</Button>}
        </div>
      </div>
      {pushMessage && <p className="text-sm text-ink-muted" role="status">{pushMessage}</p>}
      {actionError && <p className="text-sm text-danger" role="alert">{actionError}</p>}
      {notificationsQuery.isFetching && items.length > 0 && (
        <p className="text-xs text-ink-faint" role="status">Refreshing…</p>
      )}

      {items.length === 0 ? (
        <EmptyState title="No notifications" description="Order updates and offers will appear here." />
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((notification) => (
            <li key={notification.id}>
              <div className={cn("flex items-start gap-3 rounded-[var(--radius-card)] border p-4", notification.read ? "border-line bg-surface" : "border-brand-200 bg-brand-50/40")}>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className={cn("text-sm text-ink", !notification.read && "font-semibold")}>{notification.title}</p>
                    {!notification.read && <Badge tone="brand">New</Badge>}
                  </div>
                  <p className="mt-0.5 text-sm text-ink-muted">{notification.body}</p>
                  <p className="mt-1 text-xs text-ink-faint">{formatRelative(notification.createdAt)}</p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  {!notification.read && (
                    <button
                      type="button"
                      className="text-xs font-medium text-brand-600 hover:underline disabled:opacity-50"
                      disabled={mutations.markRead.isPending}
                      onClick={() => markRead(notification.id, true)}
                    >
                      Mark read
                    </button>
                  )}
                  <button
                    type="button"
                    className="text-xs font-medium text-ink-faint hover:text-danger disabled:opacity-50"
                    disabled={mutations.remove.isPending}
                    onClick={() => remove(notification.id)}
                  >
                    Delete
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
