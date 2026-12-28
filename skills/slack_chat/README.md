# slack_chat

Post to the staff Slack workspace (palmettosuperfoods.slack.com) as the **Palmetto Texas Operator**
bot. Both stores' crew chat is Slack.
Direct Web API calls, no SDK.

| Function | What |
|---|---|
| `post_message(channel, markdown, thread_ts=None)` | `chat.postMessage`; converts the templates' markdown (`**bold**`, `*   ` bullets, `@everyone`) to mrkdwn |
| `list_messages(channel, oldest="")` / `list_replies(channel, thread_ts)` | A channel's top-level messages / one thread, every page |
| `open_dm(user_id)` | `conversations.open`, returns the DM channel id |
| `list_members()` | Non-bot, non-deleted members as `{id, username, email}` |
| `match.mention_for(name, members)` | Payroll name → `<@id>`, else plain `@First Last` |
| `mention(user_id)` / `to_mrkdwn(text)` | Helpers |

Token: env `PALMETTO_SLACK_BOT_TOKEN`, else Secret Manager `store-tasks-slack-bot-token`
(`jarvis-bhaga-prod`; `bhaga-orchestrator` and `store-tasks` service accounts can read it). The app is
defined by `cloud/store_tasks_slack/slack-app-manifest.yaml`; see `cloud/store_tasks/README.md` § Slack.

The bot can only post in channels it is a member of. Private channels need `/invite @Palmetto Texas Operator`.

Used by `agents/bhaga/scripts/team_pulse.py` (`send`, `resolve_target_channel`) and
`agents/bhaga/scripts/unavailability_reminder.py`, driven by the store profile's `slack` block.
