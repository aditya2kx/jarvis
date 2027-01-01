"use server";

import { revalidatePath } from "next/cache";
import { actionDenied, getAccess } from "@/lib/access/server";
import { asAck, type ActionAck } from "@/lib/actions/types";
import { operatorEmail } from "@/lib/auth/identity";
import type { LookupValues, ReviewPostSettings, SocialPostSettings } from "@/lib/automations/reviewPosts";
import { currentStore } from "@/lib/config/current-store";
import { storeTasks } from "@/lib/storeTasks";

export async function saveReviewPostsAction({ enabled, mode, at, channel_id, channel_name }: ReviewPostSettings): Promise<ActionAck> {
  const denied = await actionDenied("saveReviewPostsAction");
  if (denied) return denied;
  return asAck(async () => {
    const store = await currentStore();
    const change = { enabled, mode, at, channel_id, channel_name, by: await operatorEmail() };
    await storeTasks("api", `/internal/stores/${store}/review-settings`, "PUT", change);
    revalidatePath("/automations/google-reviews");
  }, "Google reviews saved.");
}

export async function saveSocialPostsAction({ enabled, channel_id, channel_name, managers }: SocialPostSettings): Promise<ActionAck> {
  const denied = await actionDenied("saveSocialPostsAction");
  if (denied) return denied;
  return asAck(async () => {
    const store = await currentStore();
    await storeTasks("api", `/internal/stores/${store}/social-settings`, "PUT", { enabled, channel_id, channel_name, managers, by: await operatorEmail() });
    revalidatePath("/automations/google-reviews");
  }, "Instagram saved.");
}

/** `common` is for every store, so someone limited to some stores can't change it. Left out = not changed. */
export async function saveCreatorLookupAction({ common, own }: { common?: LookupValues; own?: Partial<LookupValues> }): Promise<ActionAck> {
  const denied = await actionDenied("saveCreatorLookupAction");
  if (denied) return denied;
  if (common && (await getAccess()).grant.stores) return { ok: false, error: "Only someone who sees every store can change what all stores share. Nothing was changed." };
  return asAck(async () => {
    const [store, by] = [await currentStore(), await operatorEmail()];
    if (common) await storeTasks("api", "/internal/social/lookup", "PUT", { values: common, by });
    if (own) await storeTasks("api", "/internal/social/lookup", "PUT", { store, values: own, by });
    revalidatePath("/automations/google-reviews");
  }, "Creator checks saved.");
}
