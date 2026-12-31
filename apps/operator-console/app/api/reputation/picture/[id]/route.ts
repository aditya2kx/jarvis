import { getAccess } from "@/lib/access/server";
import { canSection } from "@/lib/access/policy";

/** A post's small picture, kept by Store Tasks because Instagram's own links stop working after a few days. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getAccess();
  if (me.error || !canSection(me.grant, "reputation", "instagram")) return new Response(null, { status: 403 });
  const { id } = await params;
  if (!/^[\w-]{1,60}$/.test(id)) return new Response(null, { status: 404 });
  const base = (process.env.STORE_TASKS_API_URL ?? "").replace(/\/$/, "");
  const res = await fetch(`${base}/internal/social/posts/${id}/picture`, {
    headers: { Authorization: `Bearer ${process.env.STORE_TASKS_INTERNAL_TOKEN ?? ""}` },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!res?.ok) return new Response(null, { status: 404 });
  return new Response(await res.arrayBuffer(), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=604800" } });
}
