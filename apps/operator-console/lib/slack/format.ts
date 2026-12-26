/** The templates' markdown → Slack mrkdwn — mirrors skills/slack_chat to_mrkdwn. */
export function toMrkdwn(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/^\*\s{2,}/gm, "• ")
    .replace(/@everyone\b/g, "<!channel>");
}
