"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getBrowserApi } from "@/lib/api/bazar-api";
import type { NotificationDto } from "@/lib/types";
import { queryKeys } from "./keys";
import { cachePolicy, UNREAD_POLL_INTERVAL_MS } from "./policies";
import { broadcastSync } from "./sync";

export interface NotificationsResult {
  notifications: NotificationDto[];
  unreadCount: number;
}

export function useNotificationsQuery(
  userId: string | null,
  options: { limit?: number; unread?: boolean } = {},
) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").notifications({ limit: options.limit, unread: options.unread }),
    queryFn: ({ signal }) => api.notifications({ limit: options.limit, unread: options.unread }, { signal }),
    ...cachePolicy.notifications,
    enabled: Boolean(userId),
    refetchOnWindowFocus: true,
  });
}

/**
 * Unread count with low-frequency polling while the tab is visible. Polling is
 * suspended in background tabs and replaced by push invalidation / focus
 * refetch, so only the tiny count endpoint is polled — never the full list.
 */
export function useUnreadCountQuery(userId: string | null) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").unreadCount(),
    queryFn: ({ signal }) => api.unreadNotificationCount({ signal }),
    ...cachePolicy.unread,
    enabled: Boolean(userId),
    refetchInterval: UNREAD_POLL_INTERVAL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

export function useNotificationMutations(userId: string | null) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  const keys = queryKeys.user(userId ?? "anonymous");
  const listPrefix = [...keys.notificationsRoot(), "list"] as const;
  const unreadKey = keys.unreadCount();

  type ListSnapshot = [readonly unknown[], NotificationsResult | undefined][];

  const snapshotLists = (): ListSnapshot =>
    queryClient.getQueriesData<NotificationsResult>({ queryKey: listPrefix });

  const restore = (lists: ListSnapshot | undefined, unread: { unreadCount: number } | undefined) => {
    for (const [key, data] of lists ?? []) queryClient.setQueryData(key, data);
    if (unread) queryClient.setQueryData(unreadKey, unread);
  };

  const markRead = useMutation({
    mutationFn: (input: { id: string; wasUnread?: boolean }) => api.markNotificationRead(input.id),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: listPrefix });
      const lists = snapshotLists();
      const unread = queryClient.getQueryData<{ unreadCount: number }>(unreadKey);
      if (input.wasUnread !== false) {
        queryClient.setQueriesData<NotificationsResult>({ queryKey: listPrefix }, (old) =>
          old
            ? {
                notifications: old.notifications.map((item) => (item.id === input.id ? { ...item, read: true } : item)),
                unreadCount: Math.max(0, old.unreadCount - 1),
              }
            : old,
        );
        if (unread) queryClient.setQueryData(unreadKey, { unreadCount: Math.max(0, unread.unreadCount - 1) });
      }
      return { lists, unread };
    },
    onError: (_error, _input, context) => restore(context?.lists, context?.unread),
    onSuccess: () => {
      if (userId) broadcastSync({ type: "notifications-changed", userId });
    },
  });

  const markAll = useMutation({
    mutationFn: () => api.markAllNotificationsRead(),
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: listPrefix });
      const lists = snapshotLists();
      const unread = queryClient.getQueryData<{ unreadCount: number }>(unreadKey);
      queryClient.setQueriesData<NotificationsResult>({ queryKey: listPrefix }, (old) =>
        old
          ? { notifications: old.notifications.map((item) => ({ ...item, read: true })), unreadCount: 0 }
          : old,
      );
      queryClient.setQueryData(unreadKey, { unreadCount: 0 });
      return { lists, unread };
    },
    onError: (_error, _vars, context) => restore(context?.lists, context?.unread),
    onSuccess: () => {
      if (userId) broadcastSync({ type: "notifications-changed", userId });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteNotification(id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: listPrefix });
      const lists = snapshotLists();
      queryClient.setQueriesData<NotificationsResult>({ queryKey: listPrefix }, (old) =>
        old ? { notifications: old.notifications.filter((item) => item.id !== id), unreadCount: old.unreadCount } : old,
      );
      return { lists };
    },
    onError: (_error, _id, context) => restore(context?.lists, undefined),
    onSuccess: () => {
      // Only the small unread-count endpoint is refetched; the list was updated in place.
      void queryClient.invalidateQueries({ queryKey: unreadKey });
      if (userId) broadcastSync({ type: "notifications-changed", userId });
    },
  });

  return { markRead, markAll, remove };
}
