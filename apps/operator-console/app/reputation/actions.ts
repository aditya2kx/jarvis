"use server";

import { revalidatePath } from "next/cache";
import { actionDenied } from "@/lib/access/server";
import { asAck, type ActionAck } from "@/lib/actions/types";
import { operatorEmail } from "@/lib/auth/identity";
import { currentStore } from "@/lib/config/current-store";
import { storeDisplayName, type StoreId } from "@/lib/config/stores";
import { storeTasks } from "@/lib/storeTasks";

const PATH = "/reputation";
const post = (id: string) => `/internal/social/posts/${encodeURIComponent(id)}`;

/** Which store a post is about; none = neither, so it counts nowhere. */
export async function setPostStoreAction(id: string, stores: StoreId[]): Promise<ActionAck> {
  const denied = await actionDenied("setPostStoreAction");
  if (denied) return denied;
  return asAck(async () => {
    await storeTasks("api", `${post(id)}/stores`, "PUT", { stores, store: await currentStore(), by: await operatorEmail() });
    revalidatePath(PATH);
  }, stores.length ? `Saved: ${stores.map(storeDisplayName).join(" and ")}.` : "Left out: about neither store.");
}

export async function undoPostAction(id: string): Promise<ActionAck> {
  const denied = await actionDenied("undoPostAction");
  if (denied) return denied;
  return asAck(async () => {
    await storeTasks("api", `${post(id)}/undo`, "POST", { store: await currentStore(), by: await operatorEmail() });
    revalidatePath(PATH);
  }, "Undone.");
}

export async function addPostAction(url: string): Promise<ActionAck<{ id: string; already: boolean }>> {
  const denied = await actionDenied("addPostAction");
  if (denied) return denied;
  try {
    const store = await currentStore();
    const got = await storeTasks<{ id: string; already: boolean; stores: StoreId[] }>(
      "api", `/internal/stores/${store}/social/links`, "POST", { url, by: await operatorEmail() }, 90_000);
    revalidatePath(PATH);
    const where = got.stores.map(storeDisplayName).join(" and ");
    return { ok: true, data: { id: got.id, already: got.already }, message: got.already ? `Already saved for ${where}.` : `Added to ${where}.` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** What the store will change because of a review. */
export async function saveReviewNoteAction(id: string, text: string): Promise<ActionAck> {
  const denied = await actionDenied("saveReviewNoteAction");
  if (denied) return denied;
  return asAck(async () => {
    const store = await currentStore();
    await storeTasks("api", `/internal/stores/${store}/reviews/${encodeURIComponent(id)}/note`, "PUT", { text, by: await operatorEmail() });
    revalidatePath(PATH);
  }, text.trim() ? "Saved." : "Removed.");
}
