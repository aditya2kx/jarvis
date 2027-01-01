/** Where the team post goes: the store's running channel, or its month thread in the recognition channel. */
export const POST_TARGETS = ["running", "thread"] as const;
export type PostTarget = (typeof POST_TARGETS)[number];

export function isPostTarget(raw: unknown): raw is PostTarget {
  return (POST_TARGETS as readonly unknown[]).includes(raw);
}

/** `automation_posts.trigger` for each place; "thread" predates the choice. */
export const POST_TRIGGER: Record<PostTarget, string> = { running: "channel", thread: "thread" };
