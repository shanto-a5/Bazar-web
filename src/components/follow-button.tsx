"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui";
import { useSession } from "@/components/session-provider";
import { ApiError } from "@/lib/api/client";
import { useFollowMutations, useFollowStateQuery } from "@/lib/queries/account";
import { useAuthUserId } from "@/lib/queries/use-auth";

export function FollowButton({ storeId }: { storeId: string }) {
  const router = useRouter();
  const { status } = useSession();
  const userId = useAuthUserId();
  const stateQuery = useFollowStateQuery(userId, storeId);
  const mutations = useFollowMutations(userId, storeId);
  const following = status === "authenticated" && Boolean(stateQuery.data?.following);
  const busy = mutations.follow.isPending || mutations.unfollow.isPending;

  async function toggle() {
    if (status !== "authenticated" || !userId) {
      router.push(`/login?next=${encodeURIComponent(`/store/${storeId}`)}`);
      return;
    }
    try {
      if (following) await mutations.unfollow.mutateAsync(storeId);
      else await mutations.follow.mutateAsync(storeId);
    } catch (err) {
      if (err instanceof ApiError) return;
      throw err;
    }
  }

  return (
    <Button variant={following ? "outline" : "primary"} onClick={toggle} disabled={busy}>
      {following ? "Following" : "Follow store"}
    </Button>
  );
}
