"use server";

import { revalidatePath } from "next/cache";
import { actionDenied } from "@/lib/access/server";
import { asAck, type ActionAck } from "@/lib/actions/types";
import { operatorEmail } from "@/lib/auth/identity";
import type { ReviewPostSettings, SocialPostSettings } from "@/lib/automations/reviewPosts";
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
