"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getBrowserApi } from "@/lib/api/bazar-api";
import type { AddressDto, AddressInput, FollowStateDto, ReviewDto, Store, WishlistItemDto } from "@/lib/types";
import { queryKeys } from "./keys";
import { cachePolicy } from "./policies";
import { broadcastSync } from "./sync";

// ---------------------------------------------------------------- wishlist

export function useWishlistQuery(userId: string | null) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").wishlist(),
    queryFn: ({ signal }) => api.wishlist({ signal }),
    ...cachePolicy.wishlist,
    enabled: Boolean(userId),
  });
}

/**
 * Wishlist mutations update the single shared wishlist entry from the server
 * response, so every screen (product page heart, wishlist page, header) sees
 * the same state without refetching the list per page.
 */
export function useWishlistMutations(userId: string | null) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  const key = queryKeys.user(userId ?? "anonymous").wishlist();
  const onSuccess = (result: { items: WishlistItemDto[] }) => {
    queryClient.setQueryData(key, result);
  };
  const add = useMutation({
    scope: { id: `wishlist-${userId}` },
    mutationFn: (productId: string) => api.addWishlistItem(productId),
    onSuccess,
  });
  const remove = useMutation({
    scope: { id: `wishlist-${userId}` },
    mutationFn: (productId: string) => api.removeWishlistItem(productId),
    onSuccess,
  });
  return { add, remove };
}

// ----------------------------------------------------------------- follows

export function useFollowsQuery(userId: string | null) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").follows(),
    queryFn: ({ signal }) => api.followedStores({ signal }),
    ...cachePolicy.follows,
    enabled: Boolean(userId),
  });
}

export function useFollowStateQuery(userId: string | null, storeId: string) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").followState(storeId),
    queryFn: ({ signal }) => api.followState(storeId, { signal }),
    ...cachePolicy.followState,
    enabled: Boolean(userId) && Boolean(storeId),
  });
}

export function useFollowMutations(userId: string | null, storeId?: string) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  const keys = queryKeys.user(userId ?? "anonymous");

  const apply = (targetStoreId: string, state: FollowStateDto) => {
    if (!userId) return;
    queryClient.setQueryData(keys.followState(targetStoreId), state);
    queryClient.setQueryData<{ stores: Store[] }>(keys.follows(), (old) => {
      if (!old) return old;
      if (!state.following) return { stores: old.stores.filter((store) => store.id !== targetStoreId) };
      if (old.stores.some((store) => store.id === targetStoreId)) return old;
      const store = queryClient.getQueryData<import("@/lib/types").StoreSummary>(queryKeys.catalog.store(targetStoreId));
      return store ? { stores: [...old.stores, store] } : old;
    });
    queryClient.setQueryData<import("@/lib/types").StoreSummary>(queryKeys.catalog.store(targetStoreId), (old) =>
      old ? { ...old, followerCount: Math.max(0, state.followerCount) } : old,
    );
    broadcastSync({ type: "account-changed", userId });
  };

  const follow = useMutation({
    mutationFn: (targetStoreId: string) => api.followStore(targetStoreId),
    onSuccess: (state, targetStoreId) => apply(targetStoreId, state),
  });
  const unfollow = useMutation({
    mutationFn: (targetStoreId: string) => api.unfollowStore(targetStoreId),
    onSuccess: (state, targetStoreId) => apply(targetStoreId, state),
  });
  return { follow, unfollow, storeId };
}

// --------------------------------------------------------------- addresses

export function useAddressesQuery(userId: string | null) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").addresses(),
    queryFn: ({ signal }) => api.addresses({ signal }),
    ...cachePolicy.addresses,
    enabled: Boolean(userId),
  });
}

/** Address mutations update the shared addresses entry after each write. */
export function useAddressMutations(userId: string | null) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  const key = queryKeys.user(userId ?? "anonymous").addresses();

  const create = useMutation({
    mutationFn: (input: AddressInput) => api.createAddress(input),
    onSuccess: ({ address }) => {
      queryClient.setQueryData<{ addresses: AddressDto[] }>(key, (old) => {
        const existing = (old?.addresses ?? []).map((item) =>
          address.isDefault ? { ...item, isDefault: false } : item,
        );
        return { addresses: [...existing, address] };
      });
    },
  });

  const update = useMutation({
    mutationFn: (input: { id: string; patch: Partial<AddressInput> }) => api.updateAddress(input.id, input.patch),
    onSuccess: ({ address }) => {
      queryClient.setQueryData<{ addresses: AddressDto[] }>(key, (old) => {
        if (!old) return old;
        return {
          addresses: old.addresses.map((item) => {
            if (item.id === address.id) return address;
            return address.isDefault ? { ...item, isDefault: false } : item;
          }),
        };
      });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteAddress(id),
    onSuccess: (result, id) => {
      queryClient.setQueryData<{ addresses: AddressDto[] }>(key, (old) => {
        if (result?.addresses) return { addresses: result.addresses };
        return old ? { addresses: old.addresses.filter((item) => item.id !== id) } : old;
      });
    },
  });

  const setDefault = useMutation({
    mutationFn: (id: string) => api.setDefaultAddress(id),
    onSuccess: ({ address }) => {
      queryClient.setQueryData<{ addresses: AddressDto[] }>(key, (old) =>
        old ? { addresses: old.addresses.map((item) => ({ ...item, isDefault: item.id === address.id })) } : old,
      );
    },
  });

  return { create, update, remove, setDefault };
}

// ----------------------------------------------------------------- reviews

export function useMyReviewsQuery(userId: string | null) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").myReviews(),
    queryFn: ({ signal }) => api.myReviews({ signal }),
    ...cachePolicy.myReviews,
    enabled: Boolean(userId),
  });
}

export function useReviewMutations(userId: string | null) {
  const api = getBrowserApi();
  const queryClient = useQueryClient();
  const key = queryKeys.user(userId ?? "anonymous").myReviews();

  const remove = useMutation({
    mutationFn: (review: Pick<ReviewDto, "id" | "productId">) => api.deleteReview(review.id),
    onSuccess: (_result, review) => {
      queryClient.setQueryData<{ reviews: ReviewDto[] }>(key, (old) =>
        old ? { reviews: old.reviews.filter((item) => item.id !== review.id) } : old,
      );
      if (review.productId) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.reviews(review.productId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.catalog.product(review.productId) });
      }
    },
  });

  return { remove };
}

// ---------------------------------------------------------- recently viewed

export function useRecentlyViewedQuery(userId: string | null, limit?: number) {
  const api = getBrowserApi();
  return useQuery({
    queryKey: queryKeys.user(userId ?? "anonymous").recentlyViewed(limit),
    queryFn: ({ signal }) => api.recentlyViewed(limit, { signal }),
    ...cachePolicy.recentlyViewed,
    enabled: Boolean(userId),
  });
}
