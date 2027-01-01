# Operator Console — mutating actions audit

Issue #175. Every control that writes state or kicks off side work must use
`useConsoleAction` and return `ActionAck`. Heavy follow-ups enqueue Cloud Run
Jobs (Option B); they must never block the click path via daemon threads.

| Page | Control | Server symbol | Heavy follow-up |
|---|---|---|---|
| Home | Goals drawer | `saveGoalsAction` | — |
| Home | Inline goal pencil | `saveGoalAction` | — |
| Labor | Weekly hours goal pencil | `saveGoalAction` (`goal_labor_hours_week`) | — |
| Inventory | Restock submit | `submitRestockAction` | `order-reco` (`sp_refresh_order_reco` CALL, not awaited) |
| Inventory | Replace estimated date | `replaceEstimatedRestockDateAction` | `order-reco` |
| Inventory | Capacity | `setCapacityAction` | `order-reco` |
| Inventory | Deliveries (weekday + upcoming dates) | `setRestockCadenceAction` | `ensureRestockHorizon` then `order-reco` |
| Inventory | Order-reco status poll | `orderRecoStatusAction` | — (read-only; `OrderRecoStatusProvider`) |
| Inventory | Order-reco Retry / Update now | `retryOrderRecoAction` | `order-reco` |
| Inventory | Page self-heal | `ensureOrderRecoFresh` (RSC, `lib/bhaga/orderReco.ts`) | `order-reco` only when the live inputs fingerprint ≠ last committed run; never auto-retries a failed run |
| Inventory | Restock horizon self-heal (Issue #416) | `ensureRestockHorizon` (RSC, `lib/bq/writes.ts`) | INSERT-only Friday schedule rows when below `restock_horizon_dates`; then `order-reco` (trigger `restock-horizon`). Skipped in preview / `writeRestock` off |
| Payroll | Tip exemptions Update | `applyTipExemptionsAction` | `model-recompute` job |
| Payroll | Run ADP Preview | `runPayrollDraftAction` / `pollPayrollDraftAction` | Headless `adp-payroll-draft` (local laptop when BYPASS_IAP); BQ stores Preview hours + Gross |
| Payroll | Recognition bonus | `addRecognitionBonusAction` | — |
| Payroll | Training quick-add (flag off) | `addTrainingShiftAction` | — |
| Payroll | Add reimbursement | `addEmployeePerkAction` | — |
| Payroll / Labor | Sync ADP | `syncAdpAction` / `pollAdpSyncAction` / `runningAdpSyncAction` (resumes the status after a reload) | Headless `BHAGA_ADP_SYNC_ALL` on Cloud Run (`bhaga-daily-refresh`): Timecard, Team Schedule (assigned + open), earnings, liability, pay rates in one login — never a payroll draft |
| Labor | Save scheduling rules | `saveScheduleRulesAction` | Appends a `labor_schedule_rules` version (history kept) |
| Labor | Changes to ADP tray › Apply (shifts: add / edit / delete / reassign / make open / publish a draft, open shifts: add / edit / delete / assign; unavailability: approve / deny / add / edit / delete) | `applyAdpChangesAction` / `adpChangesStatusAction` (resumes after a reload) | Issue #434. Shift rows need `labor:coverage` + `FEATURES.adpScheduleWrite`; unavailability rows need `labor:availability` + `FEATURES.adpUnavailabilityWrite`; refused in preview and while any `BHAGA_ADP_SCHEDULE_WRITE` run is going. Validates (shifts from tomorrow on, ≤16 h, ≤160 changes — four suggested weeks), queues `adp_shift_changes` + `adp_unavailability_changes` rows under one `batch_id`, then `BHAGA_ADP_SCHEDULE_WRITE=apply` (`BHAGA_SCHEDULE_BATCH_ID`, 2h task-timeout override) applies each in one ADP session, confirms each by read-back (never retried) and re-reads the touched weeks |
| Labor | Send schedule message (suggested-week card) | `sendPublishMessageAction` / `schedulePushStatusAction` | Behind `FEATURES.adpScheduleWrite` (`CONSOLE_ADP_SCHEDULE_WRITE=1`). `BHAGA_ADP_SCHEDULE_WRITE=dm` (`BHAGA_SCHEDULE_WEEKS`, the weeks ticked, ≤6) re-reads ADP's open shifts from tomorrow through the last week, then posts one Slack note — open-shift count, one line tagging each person with a picked week and no unavailability — to `#palmetto-app-drafts`, or (from `@everyone`, no draft header) to the store's Shift Coverage channel. The card's suggested shifts reach ADP only through the Changes to ADP tray |
| Labor | Approve unavailability request | `approveUnavailabilityAction` / `pollUnavailabilityApproveAction` | Behind `FEATURES.adpUnavailabilityApprove` (`CONSOLE_ADP_UNAVAIL_APPROVE=1`). `BHAGA_ADP_UNAVAIL_APPROVE` on Cloud Run clicks APPROVE on the one matching card in Team Schedule › Pending requests (never Reject, never retried), then the schedule-only refresh |
| Labor | Punches Accept / Edit / Dismiss | `decidePunchGapAction` | — (appends `punch_gap_decisions`; nothing reaches ADP) |
| Labor | Punches Edit / add / delete a punch | `editPunchEntryAction` | — (appends `punch_gap_decisions` — `edit` / `delete_entry` with `prev_*`, or `add_entry`; nothing reaches ADP) |
| Labor | Punches bulk Accept / Dismiss (selected rows) | `acceptPunchGapsAction`, `dismissPunchGapsAction` | — (one decision per selected row; nothing reaches ADP) |
| Labor | Punches Write to ADP | `writePunchGapsToAdpAction` / `pollPunchGapWriteAction` | Headless `adp-punch-fix` on Cloud Run (`bhaga-daily-refresh`; local dev needs `BHAGA_ADP_PREVIEW_JOB`): fills approved Out Times / adds missing entries in ADP Timecards, re-downloads the Timecard export until each fix is in it (else `not_in_hours`, Issue #358), then timecard resync. Flag `punchFixWriteback` |
| Accounting | Link / Relink | `createPlaidLinkTokenAction`, `exchangePlaidPublicTokenAction` | Plaid sync (in-request, staged UX) |
| Accounting | Sync now | `syncPlaidNowAction` | Plaid sync |
| Accounting | Overrides / taxonomy / rules | `setTxnCategoryOverrideAction`, `upsertTaxonomyNodeAction`, `setTaxonomyNodeEnabledAction`, `setCategoryRuleEnabledAction`, `setTaxonomyExcludeAction`, `dryRunRuleAction`, `previewRuleMatchesAction`, `commitRuleFromTxnAction`, `revertRuleEvidenceAction`, `reapplyPlaidCategoriesAction`, `setPlaidInternalAction` | — |
| Automations | Team pulse save / preview / post once | `saveTeamPulseConfigAction`, `previewTeamPulseAction`, `postTeamPulseOnceAction` | — |
| Automations | Duty summaries save / preview / Send test to drafts | `saveDutySummariesAction`, `previewDutySummaryAction`, `testDutySummaryAction` | — (saved in Store Tasks through its API: post times, channels, task due times; tests post to #palmetto-app-drafts only) |
| Automations | Google reviews save | `saveReviewPostsAction` | — (saved in Store Tasks through its API: on/off, Slack channel, right away or once a day) |
| Automations | Unavailability reminder save / preview / Send now | `saveReminderConfigAction`, `previewReminderAction`, `sendReminderOnceAction` | — ("Send now" starts the `BHAGA_UNAVAIL_REMINDER=once` Cloud Run job, which posts to the saved Slack destination: drafts channel, operator DM, or the picked channel. The scheduled tick is `/unavailability-reminder` on `bhaga-webhook`, once per CT day) |
| Automations | Monthly recognition channel / sync / Gemini draft / reshape by prompt / send draft / mark issued by hand | `saveRecognitionChannelAction`, `syncRecognitionSourcesAction`, `previewRecognitionAction`, `reshapeRecognitionPostAction`, `sendRecognitionDraftAction`, `markGiftCardsIssuedAction` | — (the channel is one required setting for both stores; unset = nothing is read, drafted or posted. Sync copies Slack messages into BQ `chat_messages`; the draft goes to `#palmetto-app-drafts`; "mark issued" writes `recognition_gift_cards` rows with status `external`, no Square call) |
| Automations | Monthly recognition start thread / where to post / team post | `startRecognitionThreadAction`, `saveRecognitionPostChannelAction`, `postRecognitionAction` | — (crew-visible, each behind an explicit confirm: opens the store's one thread for the month if it has none; sends the team post to the saved place, once per place, store and month: the store's running channel by default, any channel the bot is in, or a reply in that thread. The choice is the store's own `automations` row `monthly-recognition`) |
| Automations | Monthly recognition Approve & issue / $1 test card | `approveRecognitionAction`, `sendTestGiftCardAction` | Behind `FEATURES.recognitionGiftCards` (`CONSOLE_RECOGNITION_GIFT_CARDS=1`). Square create + ACTIVATE + read-back per card (`recognition_gift_cards` ledger, idempotency key per card), one Gmail per recipient, recap to `#palmetto-app-drafts`. Failed rows are never auto-retried — "Retry failed" resumes from the recorded state |
| Access (owners only) | Save / remove a person's pages and sections, View as | `POST /api/access` (route, not an action) | Appends a `console_access_grants` version; adds / removes the person's IAP sign-in binding |

Canonical machine-readable list: [`registry.ts`](./registry.ts). Every action's first line is
`actionDenied("<name>")`, which refuses anyone holding none of the entry's `access` keys
(`"page"` or `"page:section"`).

Read-only preview (`CONSOLE_PREVIEW=1`): `middleware.ts` refuses every non-GET request
(server actions and `/api/*` POSTs) with a text/plain 403, so all rows above — including the
read-only polls — are disabled (except `POST /api/access` against a preview's own sandbox grants table); `ensureOrderRecoFresh` skips its page-open refresh and
the Accounting page skips its on-load Plaid dedupe.
Gate: `python3 scripts/check_operator_console_actions.py`.

## Live evidence (PR #193)

- Console review-deploy: `operator-console-00068-bkf`, minScale=1
- Job: `bhaga-daily-refresh-dbr7z` logged `[order-reco-only] store=palmetto — skipping scrape/model` exit 0
