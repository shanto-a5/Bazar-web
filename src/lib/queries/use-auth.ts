"use client";

import { useSession } from "@/components/session-provider";

/** The authenticated customer's id, or null when anonymous/restoring. */
export function useAuthUserId(): string | null {
  const { status, user } = useSession();
  return status === "authenticated" && user ? user.id : null;
}
