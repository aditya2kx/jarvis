# BHAGA Operator Runbook

**Status:** Cloud is the sole primary. The laptop / non-cloud flow is retired (2026-05-29).
This runbook is written so the system is fully operable from a **fresh machine with only
GitHub + GCP access** — no dependency on the old laptop, its Keychain, or its launchd jobs.

- **GCP project:** `jarvis-bhaga-prod`
- **Region:** `us-central1`
- **Store:** `palmetto` (Austin)
- **Repo:** `https://github.com/aditya2kx/jarvis` (branch `main`; agent pushes via `jarvis-agent-bot328` HTTPS, PAT in Keychain — see §7 bot-PAT auth model)
- **GCP identity:** surface-specific. Always `python3 scripts/gcp_access_probe.py` first, then [docs/contributing/gcp-access.md](docs/contributing/gcp-access.md). Cursor Cloud Agent VMs have **no ADC and usually no `gcloud`** — that is expected. CI uses WIF (`WIF_PROVIDER` / `WIF_SERVICE_ACCOUNT`). Laptop/Cloud Shell uses user ADC. Never mint a JSON service-account key to work around a Cloud Agent.

---

## 0. Read this first — sheet source of truth

During the cloud migration the job temporarily ran `BHAGA_SHEET_MODE=staging` to route writes to a
parallel set of "staging" sheets while the laptop nightly kept writing the original prod sheets. On
**2026-05-29** the cloud flow became the **sole** primary; on **2026-05-30** the cutover was
**finalized**: the promoted sheet IDs were folded directly into the `google_sheets` (prod) block of
`store-profiles/palmetto.json`, and the staging-mode plumbing was **retired**.

What this means now (the simple, non-confusing reality):

1. **The profile's `google_sheets` block is the single source of truth.** `resolve_sheet_id()`
   returns those IDs in plain prod mode. There is **no** `BHAGA_SHEET_MODE` env var on the job, **no**
   `BHAGA_STAGING_*_SID` env vars, and **no** `google_sheets_staging` block in the profile anymore.
2. **The active production sheets** are `18NH71J…` (Model) plus the three raw sheets listed in §2.
   The old laptop-era sheets (`1Drj9…` etc.) are renamed `[DEPRECATED …]`, frozen, and **no longer
   referenced anywhere in code or config** (git history preserves the old IDs if ever needed).

> **TL;DR:** prod mode, prod IDs, one source of truth. `config.yaml` is not in the cloud image —
> the store-profile JSON is what the job reads.

---

## 1. Architecture overview

```
Scheduler (bhaga-nightly, 21:30 CT)
        │  POST jobs/bhaga-daily-refresh:run  (OIDC)
        ▼
Cloud Run Job  bhaga-daily-refresh  (image: bhaga-orchestrator)
        │  scrapes ADP + Square, builds the model sheet
        │  state in Firestore  runs/<date>;  scrape cache in GCS bhaga-scrape-cache
        │  if a portal needs an OTP → writes Firestore otps/<portal>, then BLOCKS
        ▼
Operator replies OTP / READY in Slack DM  D0B67MW6J02  ("bhaga cloud")
        ▲
        │  Slack Events API  →  POST /slack/events
Cloud Run Service  bhaga-webhook  (image: bhaga-webhook)
        writes the OTP into Firestore otps/<portal>; the job unblocks and resumes.
```

- The webhook **replaces** the old laptop Socket Mode listener. It is **stateless** and the **sole
  OTP/READY path**.
- Deploys are fully automated via **GitHub Actions + Workload Identity Federation** (no static
  service-account keys).
- **BigQuery** (`jarvis-bhaga-prod.bhaga`) is the **single source of truth** for ALL data: scraped raw
  data (Square, ADP, KDS, Reviews), ADP earnings, and operator-editable tunables (`bhaga.store_config`).
  Sheets are a **read-only projection** — written by the pipeline, never authoritative. See §14 for
  BQ operations and §15 for the BQ SoT details. Store UI is Operator Console (§17).
- **GCS** (`bhaga-scrape-cache`) retains **only** trusted-device browser sessions (`_session/`) and
  failure evidence/logs (`<date>/evidence/`). Raw data files are **no longer written to GCS** — BQ
  is the persistent store. The old scrape-file cache (`download_cached_files`) is retired.

---

## 2. Sheet topology

All sheets live under the **`BHAGA`** Google Drive folder
(`1ko9yx78RPQvp0chaYfKOGNk2xF0vhjfP`) on the **`palmetto`** Google account (operator business Gmail — not recorded in git).
The Cloud Run service account is shared on every active sheet (see
`agents/bhaga/scripts/share_sheets_with_sa.py`).

### PRODUCTION (active — written by the cloud job; `google_sheets` block in `store-profiles/palmetto.json`)

| Role | Title | Spreadsheet ID |
|---|---|---|
| Model (PRIMARY) | `BHAGA Model` | `18NH71JwMOAX6euFugSsSQlJhHPgBghWk09YWnsSuvDk` |
| ADP raw | `BHAGA ADP Raw` | `1sv-zK6Mc_ybPUZrObt0CWmodxIVNYm3ahfZg8WZtLyo` |
| Square raw | `BHAGA Square Raw` | `1X2sCGwJi8YfcM0DAYlDzHBxG3_Du4jLauppfAw_A1rw` |
| Review raw | `BHAGA Review Raw` | `16pkNefCOEcEUlhIU6zH03nEcg5PXmBpJhkHy3aUa-k4` |

**Primary Model URL:** https://docs.google.com/spreadsheets/d/18NH71JwMOAX6euFugSsSQlJhHPgBghWk09YWnsSuvDk/edit

Model tabs: `config`, `daily`, `labor_daily`, `labor_weekly`, `labor_period`, `tip_alloc_daily`,
`tip_alloc_period`, `period_summary`, `review_bonus_period`, `item_operations`.

> **Note (2026-06-09):** The `labor_daily_forecast` Sheet tab was retired. Daily order/item forecasts
> are now BQ-authoritative (`model_forecast_daily`); see §15 — Labor Forecast. The sheet
> verification dicts (`MODEL_VERIFY_MIN_ROWS` in `daily_refresh.py` and `PROD_RAW_VERIFY_MIN_ROWS` /
> `SANDBOX_E2E_VERIFY_MIN_ROWS` in `sandbox_e2e.py`) no longer include `labor_daily_forecast`.

Square raw tabs include `item_lines` (per-item lines; upserted nightly with Item Sales CSV).

### Item-level operations backfill (no extra OTP)

Item Sales CSVs are already cached in GCS `bhaga-scrape-cache` from the nightly Square session. To
populate history without a new scrape, replay the **cloud cache** (not laptop files — see §13):

```bash
# 1. Replay cached items-*.csv from GCS → raw item_lines (default = GCS only)
python3 -m agents.bhaga.scripts.backfill_item_lines_from_cache --store palmetto

# 2. Upsert model item_operations for all dates present in raw
python3 -m agents.bhaga.scripts.update_model_sheet --store palmetto \
  --item-operations-only --all-item-operations
```

The script logs `first_date_covered` / `last_date_covered`. Earliest rows may be later than
`config.data_window_start` if no `items-*.csv` exists in GCS for those dates.

> The script **defaults to GCS only** and does not read laptop `extracted/downloads/`.
> `--local-only` exists for offline tests only — never for prod. See §13 for *where* to run it.

### DEPRECATED / FROZEN (old laptop prod — do not use, not deleted, data preserved)

| Role | Title | Spreadsheet ID |
|---|---|---|
| Model | `[DEPRECATED — superseded by cloud sheet, do not use] BHAGA Model` | `1Drj9nplWcdeRChWQ9fk0dfZQPkQweIuPVL5yqNIDOd0` |
| ADP raw | `[DEPRECATED …] BHAGA ADP Raw` | `1-08EIN6EO72t-ImCKRCf4gbIaVN5cJ1FRVlekccvg6w` |
| Square raw | `[DEPRECATED …] BHAGA Square Raw` | `1q_uP14ZvbxPBLy8HcgK0EmwaQMmIPP1jwTV3xmd6kZU` |
| Review raw | `[DEPRECATED …] BHAGA Review Raw` | `1FRtLNy5Ae-m7TK-Q0-alA62A-F7l0cwRZLj1sUMBfmM` |

> The deprecated IDs are **no longer referenced** in `store-profiles/palmetto.json` or anywhere in
> code (they were removed when the promoted IDs were folded into the `google_sheets` prod block on
> 2026-05-30). They are listed here only as a record of the frozen, renamed Drive files. The
> `_assert_not_production_sheet()` guard in `config_loader.py` is now inert (it only fired in
> `BHAGA_SHEET_MODE=staging`, which is retired); the function is left in place harmlessly.

---

## 3. Cloud Run units

| Unit | Type | Image (Artifact Registry) | Source |
|---|---|---|---|
| `bhaga-daily-refresh` | Cloud Run **Job** | `…/jarvis-images/bhaga-orchestrator:<git-sha>` (+ `:latest`) | repo root `Dockerfile` |
| `bhaga-webhook` | Cloud Run **Service** | `…/jarvis-images/bhaga-webhook:<git-sha>` (+ `:latest`) | `cloud/webhook/Dockerfile` |

- Registry base: `us-central1-docker.pkg.dev/jarvis-bhaga-prod/jarvis-images`
- **Job resources:** `bhaga-daily-refresh` runs at **2 vCPU / 4Gi** memory, `maxRetries: 0`,
  1h timeout. The 4Gi was added 2026-06-11 when Square used a browser (Chromium). Square now
  uses the REST API (no browser), but 4Gi stays in place for ADP's Chromium instance. 4Gi at
  2 vCPU stays under half the Cloud Run jobs free tier. `--memory 4Gi` is codified in
  `deploy.yml`'s `gcloud run jobs update` step so it survives a recreate-from-scratch.
- **Webhook URL:** https://bhaga-webhook-4yl5izovxq-uc.a.run.app
  - Routes: `POST /slack/events` (Events API), `POST /slack/commands` (`/bhaga refresh <date>`,
    `/bhaga status`), `POST /slack/interactions` (Slack interactivity — restock modal
    `view_submission`, Issue #137), `GET /health`.

### `bhaga-daily-refresh` environment (no secret values shown)

| Env | Value |
|---|---|
| `BHAGA_SECRETS_BACKEND` | `gcp` (use Secret Manager / ADC, not local Keychain) |
| `BHAGA_STATE_BACKEND` | `firestore` |
| `GCP_PROJECT` | `jarvis-bhaga-prod` |
| `STORE` | `palmetto` |
| `BHAGA_DM_CHANNEL` | `D0B67MW6J02` |
| `BHAGA_HEADLESS` | `1` |
| `SLACK_BOT_TOKEN` | secret → `slack-bot-token` |
| `BHAGA_SESSION_PERSIST` | Defaults to `1` — persist/restore the ADP browser `storage_state` to/from `gs://bhaga-scrape-cache/_session/`. Set `0` only to force a cold login. (Square no longer uses a browser — it uses the REST API via `square_palmetto_oauth`. ADP still scrapes via Chromium.) |
| `BHAGA_BROWSER_PROFILE` | Defaults to on off-cloud — keep a stable Chromium profile per portal so ADP's risk engine sees the same device. `0` forces the ephemeral profile. Ignored on Cloud Run. |
| `BHAGA_BROWSER_PROFILE_DIR` | Override the profile root (default `~/.bhaga/browser-profiles`). |
| `BHAGA_DATASTORE` | `bigquery` — enables BQ reads/writes in the **parent** orchestrator process (pipeline run recorder, `reconcile_model` gate, `update_model_sheet --data-source bigquery`). Child subprocesses also set this per-step; codified in `deploy.yml` since 2026-06-13. |
| `BHAGA_BROWSER_LAUNCH_RETRIES` | _(optional, default `3`)_ headless browser launch attempts on transient crash — see §13 Browser-launch resilience |
| `BHAGA_BROWSER_LAUNCH_BACKOFF_MS` | _(optional, default `1000`)_ base backoff between launch retries (exponential) |

### `bhaga-webhook` environment

| Env | Value |
|---|---|
| `GCP_PROJECT` | `jarvis-bhaga-prod` |
| `FIRESTORE_DB` | `(default)` |
| `CLOUD_RUN_JOB_NAME` | `projects/jarvis-bhaga-prod/locations/us-central1/jobs/bhaga-daily-refresh` |
| `AGENT_CONFIG_JSON` | see §6 |
| `SLACK_SIGNING_SECRET` | secret → `slack-signing-secret` |
| `SLACK_BOT_TOKEN` | secret → `slack-bot-token` |

**Cold-start mitigation (`--cpu-boost`, Issue #137):** `bhaga-webhook` runs with `min-instances=0` (no idle cost), so a request after any idle period is a cold start. `init_app()` eagerly builds Firestore + BigQuery clients at import time, and Slack's slash-command/interaction ack deadline is 3s — a cold start can blow that deadline and surface to the operator as a Slack `operation_timeout` (seen 2026-07-02 on `/bhaga-cloud restock`). Fix: `deploy.yml`'s `gcloud run services update bhaga-webhook` passes `--cpu-boost`, which gives the instance 2x vCPU only during startup — **$0 extra cost**, `min-instances` stays 0. Rejected alternative: `--min-instances=1` eliminates cold starts entirely but keeps an instance warm 24/7, which is a real recurring cost the operator explicitly didn't want. `--cpu-boost` persists across a rollback (`gcloud run services update` only touches explicitly-passed flags, and the rollback step doesn't reset it). Verify: `gcloud run services describe bhaga-webhook --region us-central1 --format 'value(spec.template.metadata.annotations["run.googleapis.com/startup-cpu-boost"])'` should print `true`.

---

## 4. Scheduler

| Field | Value |
|---|---|
| Name | `bhaga-nightly` (`--location=us-central1`) |
| Schedule | `30 21 * * *` |
| Time zone | `America/Chicago` (21:30 CT, ~60 min after the 21:00 store close) |
| Target | `POST https://us-central1-run.googleapis.com/apis/run.googleapis.com/v1/namespaces/jarvis-bhaga-prod/jobs/bhaga-daily-refresh:run` (OIDC) |

### Houston nightly (second store, Issue #533)

Houston runs the **same image and job** as Austin with per-execution overrides; nothing about Austin's
`bhaga-nightly` changes. Every store-specific target comes from
`agents/bhaga/knowledge-base/store-profiles/<store>.json`:

| | Austin (`palmetto`) | Houston (`houston`) |
|---|---|---|
| Scheduler | `bhaga-nightly` 21:30 CT | `bhaga-nightly-houston` 22:30 CT (after Austin; both share the `otps/bhaga_adp` OTP doc) |
| BigQuery dataset | `bhaga` | `bhaga_houston` |
| Firestore run state | `runs` | `runs_houston` |
| GCS cache + sessions | `bhaga-scrape-cache` | `bhaga-scrape-cache-houston` |
| Square location | `L9DDZF3CQS8AK` | `L6AQ95CN5NG4W` (same Square account / `square_palmetto_oauth`) |
| ADP Client ID (`adp_run.iid`) | 30109821 | 32653321 (same login, same tenant UUID) |
| Opening date | — | `opening_date` 2026-11-23 |

- **Guard.** `daily_refresh` exits before any write when the env's dataset / collection / bucket
  don't match the profile: grep `BREADCRUMB store_target_mismatch`. `status --store houston` exits 2
  unless run with `BHAGA_BQ_DATASET=bhaga_houston`.
- **Not wired for Houston yet** (skipped, not failed): Sheets projections
  (no `google_sheets` in the profile).
  The READY-handshake resume in the webhook only scans `runs`, so Houston relies on inline OTP.
- **Pre-opening.** With zero Square sales before `opening_date`, materialize and model verify skip
  (`model_skipped_pre_opening`, `verify_skipped_pre_opening`); raw ADP shifts still land and feed
  the console's Labor and Home cards.
- **ADP prerequisite.** Each ADP company needs the saved custom report **Earnings and Hours V1**
  (Reports → Custom report builder → Payroll; fields Employee Name, Payroll Check Date, Period Start
  Date, Period End Date, Payroll Earning Hours, Payroll Hourly Earning Rate, Payroll Earning Amount,
  Payroll Earning Description; "Save and preview"). Houston's was created 2026-11-16.
- **ADP session.** Houston keeps its own `gs://bhaga-scrape-cache-houston/_session/adp-houston.json`,
  so its first cloud run costs one SMS code. If Houston asks for a code most nights, share Austin's
  jar (same login) instead of debugging the scrape.

Provision (idempotent; dataset + schema, bucket + IAM, scheduler):

```bash
python3 scripts/gcp_access_probe.py
python3 -m agents.bhaga.scripts.provision_store --store houston --paused --dry-run
python3 -m agents.bhaga.scripts.provision_store --store houston --paused
# after the image containing #533 is deployed:
gcloud scheduler jobs resume bhaga-nightly-houston --location=us-central1
# freshness
BHAGA_BQ_DATASET=bhaga_houston BHAGA_FIRESTORE_COLLECTION=runs_houston \
  python3 -m agents.bhaga.scripts.status --store houston
```

### ADP payroll draft (Issue #251)

`bhaga-nightly` stays at 21:30 CT and does **not** Start payroll.

| Field | Value |
|---|---|
| Name | `bhaga-payroll-draft` (`--location=us-central1`) |
| Schedule | `0 7 * * 1` |
| Time zone | `America/Chicago` (Monday 07:00 CT, after Sunday 21:30 nightly has Sunday punches) |
| Target | same `:run` URI as `bhaga-nightly`, body overrides `BHAGA_PAYROLL_DRAFT_ONLY=1` + `BHAGA_ADP_PAYROLL_DRAFT=1` (never set those on the Cloud Run Job default env) |
| Skip | Python no-ops unless `refresh_date == closed period_end + 1` (mid-biweek Mondays exit 0) |

Other stores get their own job, `bhaga-payroll-draft-<store>` at 07:`payroll_draft_minute` (store profile,
default 30) so two ADP drafts don't run at once: `python3 -m agents.bhaga.scripts.provision_store --store
houston --payroll-draft` (Houston: `30 7 * * 1`, created 2026-12-13, Issue #623).

```bash
# Inspect / pause / resume
gcloud scheduler jobs describe bhaga-nightly --location=us-central1
gcloud scheduler jobs pause   bhaga-nightly --location=us-central1
gcloud scheduler jobs resume  bhaga-nightly --location=us-central1
gcloud scheduler jobs describe bhaga-payroll-draft --location=us-central1
gcloud scheduler jobs describe bhaga-payroll-draft-houston --location=us-central1
```

### Wage advances — recovered through ADP's Advance deduction (Issue #623)

Money paid to an employee outside ADP (e.g. a Zelle advance) is recorded on `/payroll` → **Add advance…**
(employee, amount, date paid, method, proof screenshots / PDF). Rows land in `employee_advances`, proof in
`employee_advance_files` + private bucket `gs://jarvis-payroll-advance-docs/<store>/<advance_id>/`
(provisioned by `apps/operator-console/scripts/provision_advance_docs.sh`; the console SA can create and
read, never delete). **Edit** on a row changes the details, adds or removes proof files, or deletes the
advance. Edits and deletes are new versions of the row (`deleted = TRUE`; a removed file is an
`employee_advance_files` row with `removed = TRUE`, the object stays in the bucket), so history stays. The
per-employee table shows an **Advance (deducted)** column for the period that carries each advance. Once a payroll draft has finished
after ADP received the advance, that payroll carries the deduction: the amount and employee are locked and
it can't be deleted (date, method, note and proof stay editable). Before that, a lower total or a delete
lowers or stops the ADP deduction on the next draft, but only while ADP's Goal balance shows nothing repaid.

Every payroll draft first syncs each employee's ADP profile **Advance** deduction (Dollar per check, goal =
their total advanced) — before Start, because ADP copies profile deductions into a payroll when it starts.
ADP deducts from the next check and stops at the goal; gross pay is unchanged. The sync saves once, reopens
and reads back, never lowers a goal that is partly repaid (`skipped_goal_lowered`), and a failure breadcrumbs
`advance_sync_failed` without stopping the draft. Each attempt is a row in `employee_advance_adp_sync`; the
`/payroll` **ADP** column shows `In ADP · $X owed` (ADP's Goal balance), `Next ADP draft` or
`ADP update failed`.

```bash
# Dry run / apply by hand (ADC + an ADP session); kill switch on the job: BHAGA_ADP_ADVANCE_WRITE=0
BHAGA_BQ_DATASET=bhaga_houston python3 -m skills.adp_run_automation.advance_deduction_backend --store houston [--employee "Last, First"] [--apply]
```

Migration `108_employee_advances.sql` is applied to `bhaga` by the deploy; for Houston run
`BHAGA_BQ_DATASET=bhaga_houston` schema apply after merge (§ Running SQL migrations).

### Premium pay rules — a higher rate for everyone on chosen dates (Issue #642)

"Anyone working Dec 24–25 earns $18.25" is a **premium pay rule**, edited on `/payroll` → **Premium pay**
(name, first / last date, hourly rate, note; edit and delete keep every version in
`premium_pay_rules`, insert-only, migration 109). Pay on rule dates is **max(base, rule rate)** for every
hour worked: anyone already paid more, and salaried staff, are unchanged; the highest rule wins on
overlapping dates; and the solo premium does **not** stack — a day a rule pays more than the solo rate
keeps its solo minutes but pays them on the rule's line (`premium_solo_hours` in `vw_solo_hours_period`).

- **Model:** the nightly writes `model_premium_pay_daily` (employee × date: base, rate, minutes,
  `premium_cents` over base) and evicts rows on dates a rule no longer covers. Saving a rule that
  touches a past date queues one model recompute from the console; saving it again unchanged re-queues
  it (`BREADCRUMB premium_pay_recompute_failed` when the job could not start). A delete whose recompute
  cannot start is undone (the rule is re-saved), so pay never keeps a rule the panel no longer shows.
  Dates, rate and delete are locked on paid or submitted pay periods; name and note stay editable.
- **Payroll:** `/payroll` shows **of which premium** / **Premium wages** columns and stat; Total pay
  includes it. `vw_premium_pay_period` is one row per (period, employee, rate) = one ADP rate line.
- **ADP draft:** one rate-line pass per rate — solo first, then each rule rate — on the same machinery
  as solo below (`BREADCRUMB rate_line_pass rate=…`). Each pass ignores lines at the other premium
  rates. A rule rate the draft does not offer is typed into the Rate cell (`rate_typed`), so no ADP profile
  change is needed. `BHAGA_ADP_SOLO_RATE2=0` stops all rate lines (they print for hand-off).
- **Changing a rule after a draft keyed it** is safe: the next draft run (the stale-draft re-run fires
  because the totals moved) empties any extra line at a rate nobody is owed any more
  (`BREADCRUMB stale_rate_lines`, then `solo_rate2_unsplit`) and keys the new rate. An employee whose
  old line cannot be emptied is skipped and reported, never keyed around it.
- **Console flag:** `CONSOLE_PREMIUM_PAY_WRITE=0` on the operator-console service makes the panel
  read-only.
- **Without the console:** `/prod-ops premium-pay add 2026-12-24 2026-12-25 18.25 "Holiday 2026"
  store=palmetto` (or `delete <rule_id> store=…`) runs `set_premium_pay_rule.py`; then recompute past
  dates (`/payroll` save does this, or run the model refresh for those dates).
- **Breadcrumbs:** `premium_rules_unavailable` (rules unread → no premium that night),
  `premium_pay_no_base_rate`, `premium_pay_lines_unavailable` (draft keys those hours at base).

```bash
# What a rule paid, per employee and day
bq query --nouse_legacy_sql 'SELECT date, employee, rate_cents, minutes, premium_cents
  FROM `jarvis-bhaga-prod.bhaga.model_premium_pay_daily` WHERE date >= "2026-12-24" ORDER BY date, employee'
```

Migration `109_premium_pay_rules.sql` is applied to `bhaga` by the deploy; for Houston run the
`BHAGA_BQ_DATASET=bhaga_houston` schema apply after merge (§ Running SQL migrations).

### Solo-shift premium — keying the second rate into ADP (Issue #309)

Employees on the eligible base rate earn a higher rate for hours they worked **alone**. BHAGA computes
those hours. There are two ways they reach ADP:

| | default (on) | `BHAGA_ADP_SOLO_RATE2=0` (kill switch) |
|---|---|---|
| Who keys the rate-2 line | every draft — Monday run, `/payroll` button, stale-draft re-run | the operator |
| When | after the hours guardrail passes, before Preview | during the normal payroll review |
| Failure mode | reported per employee (`BREADCRUMB solo_rate2_failed`), never retried | none — nothing is typed |

The premium is part of the payroll, so the split is **on** by default (Issue #358). It is the only
path that rewrites *hours* on a live draft, so the per-employee Preview gross check is what catches a
selector drift; `BHAGA_ADP_SOLO_RATE2=0` on the job turns it off without a deploy. Approve/Submit/Save
remain forbidden either way — the operator still submits.

**Operator flow:** ADP → Run payroll → **Skip import** → Preview payroll → verify against `/payroll` →
Approve. Nothing to key by hand.

**`Skip import` keeps the draft as keyed** (spike 2026-10-06, Issue #331 comment): a grid edit survived
leaving the draft and re-entering through Skip import. **`Import latest timecards` does not** — it
restores every base row to its full total and leaves the rate-2 lines attached, so hours are overstated
by exactly the premium (seen 2026-09-21: `384.57h` = `368.42 + 16.15`). Never choose Import on a keyed
draft; if hours changed, the system re-runs the draft (below).

**Out-of-date drafts re-run themselves.** Each ok run stores the console totals it keyed from
(`payroll_draft_runs.packet_hours` / `packet_pay`, migration 086 — hours and gross including the
premium). After every **Sync ADP** / punch-fix resync and every verified nightly,
`daily_refresh._refresh_stale_payroll_drafts` re-materializes each such period that closed in the last
10 days and, if either total moved, re-runs the draft (`BREADCRUMB draft_stale keyed=… now=…`):

- **Resume only** — it never starts a payroll. Nothing In Progress (already submitted) →
  `BREADCRUMB resume_only_no_draft`, status `no_draft`, and it stops for that period.
- **Same period only** — Payroll Home's In Progress row must read this period's dates
  (`09/21/2026 10/04/2026`) before Resume, or it leaves the draft untouched
  (`BREADCRUMB resume_only_wrong_period`). An import retry reopens the draft; it never Deletes.
- **Up to 3 attempts per set of totals** (Issue #579). ADP's Preview sometimes hangs (55–57s
  timeouts on 2026-11-02, 11-18 and 12-01 against a normal 9–18s). The Preview button is pressed
  once more, then the run records `fail` / `no_preview` with the totals it tried (`attempt_hours` /
  `attempt_pay`) and `fail_count` (migration 101), and the same job re-runs the draft, resume only
  (`BREADCRUMB draft_retry attempt=2/3`). After 3 failures of the same totals it stops
  (`draft_gave_up`) until the totals change or the operator presses **Run ADP Preview** (a fresh 3).
  A run that fails at sign-in is not retried in the same job — a second sign-in can text another
  OTP; the next Sync ADP retries it. The stuck-Preview screenshot goes to
  `gs://<bucket>/<CT date>/evidence/` (`BREADCRUMB no_preview_evidence`).
- **A Preview that disagrees is a failed attempt too.** Reaching Preview is not enough: if
  Preview's hours or gross differ from the keyed totals by more than /payroll's bars (0.5h / $1),
  the run stays `ok` (its reading is real) but records `fail_count` = this attempt
  (`BREADCRUMB preview_mismatch keyed=… preview=…`), and the stale-draft check re-runs it under the
  same 3-attempt cap. Before 2026-12-15 such a run counted as current and nothing re-ran it
  (2026-12-14: Austin +9.14h / +$147.27, Houston −$198.52 sat at "ok"). A mismatch caused by ADP
  setup (an earning column missing from the grid, an employee without the premium rate) cannot
  be fixed by re-running; it stops at `draft_gave_up` after 3 tries and /payroll keeps showing it.
- **Preview is read across every page.** ADP shows 10 employees per Preview page; the run turns
  pages until each one shows new rows. If anyone the console pays for hours is still missing
  (`BREADCRUMB preview_rows_incomplete` → one re-read, then `preview_unread`), the run records no
  reading and counts as a failed attempt. Before 2026-12-16 only page 1 was read, which made
  Houston (13 people) look 108.73h short.
- **A rate added after the draft started is typed, not picked.** A draft keeps the rates each
  employee had when it was started, so a premium rate added to the profile later is not in that
  row's Available Rates. The run types it into the Rate cell instead and reads it back
  (`BREADCRUMB rate_typed`; Cruz 2026-12-16). Each employee paid the premium still needs it on
  their ADP profile (People → profile → Payroll info → Add a new rate).
- **Each store's ADP company needs the tips earning.** Houston's company had no Credit Card Tips
  Owed earning until 2026-12-16 (Settings → Earnings and deductions → Add an earning; ADP adds the
  Nonqualified variant the grid uses, `NQCREDTPPA`). Without it every tip is missing from Preview.
- **Manual runs set the store's dataset.** The packet comes from `BHAGA_BQ_DATASET`, not
  `--store`; the CLI refuses a mismatch (`--store houston` needs `BHAGA_BQ_DATASET=bhaga_houston`).
- **Premium lines nobody is owed are emptied.** Import resets base rows and keeps rate-2 lines,
  so when a punch fix takes someone's solo time to zero their old $16.25 line stays stacked on top
  of a full base row. Before the split, `_fold_back_unowed_rate2` empties that line (premium first,
  then the base row back to the console's hours if needed) and reads the grid back
  (`BREADCRUMB solo_rate2_unsplit` / `solo_rate2_unsplit_failed`).
- **Hourly check** `bhaga-payroll-reconcile-<store>` (Cloud Scheduler hourly 08-20 CT at the store profile's
  `payroll_reconcile_minute`: Austin :35, Houston :50, so the two stores' ADP sign-ins — one shared
  login and OTP — never start together; job env
  `BHAGA_PAYROLL_RECONCILE=1`): catches console-side changes no ADP sync makes (rates, bonuses,
  perks, tip exemptions) and retries a hung Preview. It reads the view as `/payroll` does, opens ADP
  only when the totals differ, never retries a sign-in failure, and skips the tick while another
  `bhaga-daily-refresh` execution for the **same store** runs (`reconcile_skipped busy=…`). Stores
  run independently: a Houston run never holds up Austin's check, or the reverse. Create it with
  `python3 -m agents.bhaga.scripts.provision_store --store <palmetto|houston> --payroll-reconcile`.
  A `running` row older than 2h (the job died) is treated as failed.
- ADP's "Something you should be aware of" notice (e.g. hours above an employee's standard) is
  acknowledged with OK before each fill; left open it blocks the rest of the grid.
- **Stay out of the ADP payroll while a draft runs.** ADP lets one session edit a payroll at a
  time; a second tab makes Import fail with "Something isn't quite right" (2026-10-06).
- Failures are breadcrumbed (`draft_refresh_failed`) and never fail the nightly or the sync.
- `BHAGA_PAYROLL_DRAFT_AUTO_REFRESH=0` on the job turns it off.

**`/payroll` → "Ready to run payroll?"** (both stores, unpaid periods not yet submitted) reads three
checks live on every page load and shows **Safe to run payroll** only when all pass:

- **Punches** — no open `/labor` Punches rows for the period (undecided, waiting to be written, or
  in ADP but not in hours yet); links to the period's Punches. Shows when hours were last read from
  ADP (`scraped_at_utc`, stamped by the nightly and by Sync ADP): a punch edited directly in ADP
  after that time is not in the console yet — press **Sync ADP**.
- **ADP matches /payroll** — the last Preview's hours and gross within 0.5h / $1 of the page totals,
  with when it was read (`preview_at_utc`). A console change flips this at once; the hourly check
  then re-keys ADP. ADP is only read by a draft run, so an edit made directly in ADP shows after
  the next run (press Run ADP Preview).
- **Last ADP run** — reached Preview, is running (`Checking ADP…`), stopped before Preview
  (attempt N of 3), gave up, or — for the period still open — the close date it waits for.

A gross gap with matching hours means a tip / bonus / reimbursement cell in ADP differs from the
console. The job log's `COMPARE <name>: … total_pay our=… preview_gross=…` lines name the person;
`cleared_carried <name> <col> was=…` lists every amount the draft zeroed (ADP pre-fills last
period's bonuses; the console is the source for these three columns, hours are never touched) and
`money_fill_missed <name>:<kind>` any cell it could not type or check (2026-12-01: +$115 Johnson,
+$115 Huynh, +$50 Ortiz carried from Nov 2–15, and Williams' tip on grid page 3 — all fixed in #580).

- **ADP's `Regular Hours` column excludes OT**, so it reads lower than the console's `Total hours` by
  the OT figure. On 2026-09-21 that was 2.88h — a real difference, not a fault. Compare against the
  Preview gross, not the grid's Totals cell.
- **The Preview screen has no Delete control** (only `Previous` / `Finish later` / `Approve`), so
  `--delete-after` reports `delete_not_found` there rather than removing anything.

**The sync check is the same in both cases.** Console `Est. total` includes the premium, so if the
rate-2 lines never landed in ADP, `Total pay` will read short of the ADP Preview gross by exactly the
premium and `/payroll` flags it under the headline. A green match means ADP has the premium.

**After fixing punches in ADP, one sync is not enough.** **Sync ADP** runs the Timecard
scrape and upserts `adp_shifts` / `adp_punches`, then returns — it does **not** run
`materialize_model_bq`. So corrected punches land in raw tables while `model_solo_hours_daily` still
describes the old ones, and the premium on `/payroll` is computed from the stale copy. With a draft In
Progress the stale-draft re-run above materializes the period itself; otherwise follow a punch fix
with the materialize command below. (A restored *coworker* punch moves minutes from solo to
team, so this can overpay as well as underpay.)

**Staleness guard.** Solo hours are materialized separately from the punches they derive from, so they
drift whenever that step is skipped, a nightly fails after ingest, or punches are edited afterwards —
and a drifted premium is *understated*, not absent, which reads exactly like a quiet fortnight. Both
surfaces compare, per date, the worked minutes in `model_solo_hours_daily` against those in
`adp_punches`:

- `/payroll` marks the **Solo wages** card stale and names the affected dates.
- The draft first re-materializes the stale dates itself (`BREADCRUMB solo_hours_rebuild dates=…`,
  `daily_refresh._rebuild_stale_solo_hours`) and loads the packet after, so tips and the premium are
  current. Only if that rebuild fails does it print `BREADCRUMB solo_hours_stale` and refuse to key
  rate-2 (`solo_rate2_skipped why=solo_hours_stale`), even with the flag on.

**One person's overlapping punches are not drift.** ADP pays every entry in full; attribution counts
the union. Both checks subtract those minutes (`punch_self_overlaps` / `soloCoverageGap`), because a
rebuild can never reconcile them (2026-09-22: Dolce's 15:00–15:30 Admin entry inside her 11:11–15:30
shift read stale on every run and blocked the premium for everyone). The draft Slacks each overlap
(`BREADCRUMB punch_overlap`) as paid time to correct in ADP Timecards — it is never netted out of pay.

Minutes, not timestamps: `scraped_at_utc` is stamped only by the sync-button path, so it is NULL for
everything the nightly ingested and a "built before last scrape" test would pass on most dates.
Minutes reconcile exactly, because `solo + team` is the same quantity the punches describe
(invariant 11). The check proves solo hours match the punches **in BQ** — whether BQ matches ADP is
what the Timecard scrape is for.

Fix by re-running `materialize_model_bq`, then reload `/payroll`:

```bash
BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.materialize_model_bq --store palmetto
```

Until this ships and the Cloud Run image is redeployed, **prod's nightly does not build solo hours at
all**, so the gap reappears daily and the command above is the only thing that closes it. Caught on
2026-09-20: the closing cycle read 12.24h/$12.24 against an actual 20.16h, one employee ~$8 short.

The tunables live in `bhaga.store_config` — change them with `/bhaga-cloud config set`, never a
code deploy (user-preferences #29):

| Key | Meaning |
|---|---|
| `solo_shift_min_block_minutes` | Shortest contiguous solo run that counts |
| `solo_shift_eligible_base_rate_dollars` | Base rate that qualifies for the premium |
| `solo_shift_premium_rate_dollars` | Rate paid for solo hours |
| `solo_shift_effective_date` | First date the premium applies |
| `solo_shift_end_date` | First date the premium **stops** (exclusive; blank = open-ended). Set ahead of time: `/prod-ops solo-premium-end 2027-01-04 [store=houston]` (both stores by default; `clear` removes it). The superseded value is kept in the row's `notes`. From that date solo hours still show but earn $0, `/payroll` drops the premium, and the draft's fold-back empties any leftover $16.25 line |
| `solo_shift_remote_days` | JSON list of shifts worked away from the shop |

#### Remote shifts are not floor coverage

Someone clocked in from home does not stop a colleague from being solo, and does not earn solo
themselves — their hours are still paid in full, they just are not coverage. Annotate those shifts:

```bash
# Read what is currently annotated
python3 -c "from core.store_config import get_config; \
  print(get_config('palmetto', 'solo_shift_remote_days'))"

# Replace the list (it is a whole-value write, so include the entries you are keeping)
python3 -c "
import json
from core.store_config import set_config
set_config('palmetto', 'solo_shift_remote_days', json.dumps([
    {'date': '2026-09-07', 'employee': 'Krause, Lindsay'},
    {'date': '2026-09-23', 'employee': 'Krause, Lindsay'},
]), updated_by='operator:<name>')
"
# then re-materialize, or the annotation changes nothing:
BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.materialize_model_bq --store palmetto
```

Employee names are canonical (alias-resolved) and matched case-insensitively. The granularity is
whole-day per employee; a half-remote day is not expressible yet (#332). **An unannotated shift counts
as on the floor**, so a missed annotation under-pays silently rather than erring — check `/payroll`
for an "of which remote" column before approving a cycle where someone worked from home. Caught live
2026-09-07: the manager was remote, Tina was alone 4.62h, and the premium read $0 for her until the
shift was annotated.

Get the numbers to key (this is read-only and safe to run any time):

```bash
python3 -m skills.adp_run_automation.payroll_draft_backend \
  --store palmetto --period-start YYYY-MM-DD --period-end YYYY-MM-DD
# grep the breadcrumb: solo_premium_keying n=<people> hours=<total>
#   <Employee>: rate-1 <base hours>h, rate-2 <solo hours>h
```

The console shows the same numbers, both from `vw_solo_hours_period`: **Payroll & People** headlines
`Wages` (blended, with the effective $/h) split into `Primary wages` and `Solo wages`, plus
per-employee `Solo hrs` / `Primary wages` / `Solo wages` columns for the selected period — that is the
screen to key from — and the **Labor** page has the day-grain "Solo vs team hours" split. `Solo hrs`
there is already clamped to regular (non-OT) hours, so it is the rate-2 number verbatim.

**`Solo wages` is the rate-2 line amount** (solo hours × premium rate), which is what ADP shows for
that line — not the $1.00/h uplift. The uplift is the `over base` hint on the same card, and at a
$1.00/h premium it equals the hours, so the two are easy to confuse: 18.47 solo hours read as
**$300.13** of solo wages and **$18.47** over base. `Est. wages` is the two lines added together, so it
is a blended-rate figure whenever solo hours exist; overtime sits in `Primary wages` until #315.

To key it manually (or to check what the automation did), in ADP **Enter payroll**, for each listed
employee:

1. Confirm the premium rate exists on their profile: People → Payroll info → **Add Pay Rate**. This
   is a one-time setup per employee; ADP shows it in the grid as **Available Rates**.
2. In the employee's grid row, open the row's overflow menu → **Add row**. This creates a second line
   item for the same employee.
3. On the new row, use the **Select Available Rates** dropdown to pick the premium rate, and enter the
   rate-2 hours there.
4. Reduce the original row's Regular hours by exactly the rate-2 hours, so total paid hours still
   equal the imported timecard. The breadcrumb above prints both numbers so this is a transcription,
   not a calculation.

Verified against the live grid 2026-09-15/16: an employee with two rates shows a `Select Available
Rates` control listing both, and `Add row` produces the second line item. Note the collapsed cell shows
only the **primary** rate even when a second is saved on the profile — Willingham's cell read
`$15.2500 / hr` twice while the opened selector listed both `$15.2500` and `$16.2500`. So confirm the
rate through the selector, never by reading the cell.

> Two-rate weeks that cross 40h need FLSA weighted-average overtime, which BHAGA's *estimate* does not
> yet compute — tracked in issue #315. ADP itself computes the real paycheck, so this affects the
> estimate/guardrail comparison, not what people are paid.

### Timecard report fails to load in ADP

ADP sometimes serves an error in place of the Timecard report: `Request has been terminated` on a blank
page, `Something went wrong while creating Report`, or `Error while downloading report` (most nights
2026-12-12..22). `runner._timecard_within_session` starts over from the dashboard in the same login, up to
3 tries 20 s apart, and stops waiting as soon as one of those messages shows. Each failed try logs
`[adp_timecard] BREADCRUMB timecard_attempt_failed … attempt=N/3`; a rescued night logs
`[adp_timecard] OK on attempt N/3`. After the third the step fails as before (`adp_timecard` in the
bundle errors, screenshot `adp-bundle-timecard-fail-*`): rerun that date with
`python3 scripts/trigger_dated_refresh.py --date YYYY-MM-DD`.

### Missing punches — review and write back to ADP (Issue #356)

ADP's Timecard export drops open punches (clock-in with no clock-out), so those days were invisible.
Every ADP login that pulls the Timecard (nightly, **Sync clocked hours**, the write-back resync) now
also reads the Timecards month view (`runner._timecard_gaps_within_session`, iframe
`timePartnerFrame`) and loads `adp_timecard_gaps` (migration `084_adp_punch_gaps.sql`; a full read
purges the pay period, a partial read purges only the employees it captured). The read is
soft-fail: a Timecards UI error drops `adp_timecard_gaps` from the load and never blocks
`adp_shifts` / `adp_punches`.

| Kind | Meaning | Suggestion (`rule`) |
|---|---|---|
| `missing_out` / `missing_out_after_break` | an entry with no clock-out (first / later entry) | clock-out that pays at least the day's scheduled hours, capped at shop close (`pay_scheduled_hours`) |
| `in_progress` | open entry, day not over yet (CT) | none |
| `no_entry` | scheduled, nothing punched | the scheduled shift — first scheduled start, scheduled hours clipped at close (`scheduled_shift`) |

**Console** `/labor` → **Punches** (just above Solo vs team): every clocked person-day in the Period from `adp_punches`; a day ADP flags replaces its row with the gap kind, and Issue → **No issue** lists the clean days. **Needs review** shows only undecided / not-yet-written gaps. Select rows → **Accept N** / **Dismiss N**, or Edit a
time per row; each choice is a `punch_gap_decisions` row (latest `decided_at` per gap wins).
Any **No issue** row has **Edit** too (`editPunchEntryAction`, migration 100, Issue #576):
change the In and/or Out of one closed punch (`action='edit'`), delete one (`delete_entry`) or
add one beside the others (`add_entry`). An edit or delete stores the entry's position and what
ADP showed (`prev_in_time` / `prev_out_time`); it stays in Needs review until written, can be
re-changed any time it is not `applying` (including after it reached ADP), and the write lands only
while ADP still shows `prev_*` — a punch changed in ADP since is `failed`, never overwritten. An
add that ADP already has is `already_resolved`; one that now overlaps a punch is `failed`. A
delete counts as in hours once its punch is gone from `adp_punches`. One change per person-day
per write. ADP refuses a punch of 2 minutes or less ("A time pair must be greater than 2
minutes"), so the console rejects it; any Save ADP refuses is `failed` with ADP's message and the
form discarded. In ADP a delete only greys the entry out (its **…** menu becomes **Undo**) until
Save. Automation code uses `locators.last()`, never patchright's `Locator.last`, which never
resolves (`test_no_locator_last.py`; schedule delete follow-up Issue #578).
**Write N to ADP** (flag `PUNCH_FIX_WRITEBACK`, `docs/FEATURE_FLAGS.md`) flips the rows to
`applying` and starts the ADP job on **Cloud Run** — never in the operator's browser — with
`BHAGA_PUNCH_FIX_APPLY_ONLY=1`, `BHAGA_PUNCH_FIX_WRITEBACK=1`,
`BHAGA_PUNCH_FIX_DECISION_IDS=<ids>` (`agents/bhaga/scripts/punch_fix_apply.py`). Per row it
re-reads the day, fills the Out Time (adds the whole entry for `no_entry`; sets both times on
an edited closed punch) with a comment naming the approver, Saves **once**, and reads it back. ADP's Timecard export lags a Timecards
save (Issue #358: a fix saved 40 s before the download was missing from it, so Labor said
"Written to ADP ✓" while hours and `/payroll` lacked the shift), so the **same login** then waits
`BHAGA_PUNCH_FIX_RESYNC_WAIT_S` (default 90 s) and re-downloads the export — up to 3 times —
until every written punch is in it (`[punch-fix] resync attempt=N/3 missing=K`). The run then
loads that export (no second login) for the pay period of the **latest fixed date**, not
"yesterday", so `adp_punches`, `adp_shifts`, `adp_timecard_gaps` and `/payroll` catch up together.
Roughly 2 min to start, ~15 s per row, 2–5 min resync; closing the tab is safe and the panel polls
while any row is `applying`.

Statuses: `applied` (ADP shows the value **and** it is in the Timecard export),
`not_in_hours` (saved in ADP, still missing from the export after 3 downloads — breadcrumb
`[punch-fix] NOT_IN_HOURS date=… emp=…`; the row stays locked, `/labor` and `/payroll` show an
amber "N punch fixes saved in ADP are not in hours yet" notice, and **Sync ADP** later
flips it to `applied` via `punch_fix_apply.reconcile_not_in_hours` in `backfill_from_downloads`;
**never re-write it**), `already_resolved` (ADP already closed it — no write),
`failed` (breadcrumb `[punch-fix] FAIL date=… emp=… step=… evidence=…`, screenshot under
`gs://bhaga-scrape-cache/<date>/evidence/`). **A failed row is never retried automatically** — a
Save may have half-landed; open the day in ADP, then re-accept and write it again from the console.
`python3 -m agents.bhaga.scripts.status --store palmetto` fails `punch_fixes_in_hours` while any
written fix is missing from `adp_punches` (same rule as the console notice).

**Local dev:** the console writes only through Cloud Run. With `BYPASS_IAP_EMAIL` set it refuses
unless `BHAGA_ADP_PREVIEW_JOB=<job>` names a branch-built job (a copy of `bhaga-daily-refresh`
with a branch image); without it, prod uses `bhaga-daily-refresh`.

Re-read only the gaps (read-only, no write):

```bash
gcloud run jobs execute bhaga-daily-refresh --project jarvis-bhaga-prod --region us-central1 --async \
  --update-env-vars "BHAGA_ADP_TIMECARD_ONLY=1,BHAGA_IGNORE_HALT=1,BHAGA_SKIP_SQUARE=1,BHAGA_SKIP_KDS=1,BHAGA_STORE=palmetto,REFRESH_DATE=$(TZ=America/Chicago date +%F)"
```

### Monthly recognition (Issue #369)

Operator Console `/automations/monthly-recognition`, per store (the header's store switcher).

- **Winners come from Payroll.** Apply migration 112 before deploying the console. In the paying
  period select **Add or tag recognition bonus**, employee, MVP or High Five, and award month.
  Use **Save award only** for an existing payment. Other and untagged rows are not announced.
  Monthly recognition defaults to the previous Chicago calendar month. Confirm the dates from
  Payroll and resolve missing or ambiguous Slack accounts before sending. If winners span pay
  periods, review the records instead of announcing a single incorrect pay window.
- **One required setting:** the common Texas monthly-recognition Slack channel (**Recognition channel**
  card; saved as `automations` row `texas` / `monthly-recognition` in `bhaga`, seeded by migration 111
  with `#texas-palmetto-staff-monthly-recognition`). The bot must be in the channel. While it is unset
  Payroll winners remain visible but thread posting is unavailable. To change channel, change
  `RECOGNITION_CHANNEL` in `cloud/store_tasks_slack/app.py`, redeploy Store Tasks, then pick it on the page.
- **One thread per store per month** in that channel, opened automatically: the daily 08:00 CT
  team-pulse kick runs `agents/bhaga/scripts/recognition_threads.py`, which opens any missing thread for
  the current month (grep `recognition_threads`). **Start <Month> thread** does the same by hand. Each posts
  `🧵 <Store> · <Month> <Year> Recognition` unless that thread already exists (a hand-started
  `🧵 … <Store> … <Month> Nominations` also counts, and one that names no store is Austin's).
  Each nomination is its own reply. Results in replies do not select winners.
- **Daily nominations:** after the threads, the same 08:00 CT kick runs
  `agents/bhaga/scripts/recognition_nominations.py`. It reads the finished day in each store's running and
  shift-coverage channels, asks Gemini who went beyond their job (covered a shift, came early or stayed late, ran
  the shop alone, fixed a problem, helped or was praised by name), and adds one reply each to that month's thread:
  `From Daily check: <First name> for … (Dec 27) <link to the message>`. Only people with a saved Slack account
  can be nominated. A nomination that should not count: delete the reply in Slack. Each store and day is done once
  (`automation_posts`, `recognition-nominations`); a failed day is retried for 3 days (grep
  `recognition_nominations`). Show what it would pick, posting nothing:
  `python3 -m agents.bhaga.scripts.recognition_nominations --since YYYY-MM-DD` (add `--post` to add them).
  Needs `NOMINATIONS_GEMINI_TOKEN` (secret `operator-console-gemini-token`).
- **Relayed replies:** a bot-posted nomination counts only when it opens `From <name>:`. A trailing
  `*Sent using* …` is ignored, `From <name>:` makes that person the
  nominator, and a reply opening `Alex for …` / `Alex: …` is about Alex only.
- **Gift-card line:** Austin winners are asked to watch their inbox. Only after every winner's
  ledger cards are `emailed` does the draft confirm delivery. Externally issued cards and stores
  without cards omit the email line.
- The page shows the winners, each with first/last/email, card count and a "why" drafted by Gemini from
  the thread and the store's running and Shift Coverage channels (bot posts are excluded).
  **Reshape with a prompt** rewrites the whole post; a rewrite that drops an @mention is rejected.
- **Send draft to #palmetto-app-drafts** posts the gift-card summary, then the post, for review.
- **Where to post:** the team post goes to the store's running channel until another is picked: any channel
  the bot is in, or a reply in the store's month thread in the recognition channel. Saved per store
  (`automations` row `<store>` / `monthly-recognition`; `template` = `channel` or `thread`). Only the saved
  place can be posted to; the post button and its confirm name it. Once per place, store and month
  (`automation_posts.trigger` = `channel` or `thread`, with `channel_id`).
- **Data:** Slack is copied into BQ `chat_messages` / `chat_members` / `chat_sync_runs` (migration 110)
  by **Sync now** or automatically when the page loads > 1 h after the last sync. Page renders from BQ.
  The console reaches Slack through the `store-tasks-slack` bridge (`/internal/users`, `/internal/messages`,
  `/internal/message`), so it needs `STORE_TASKS_SLACK_URL` and `STORE_TASKS_INTERNAL_TOKEN`. The
  bridge allows that token only listed channels (`internal_access`, from the store profiles): history from the recognition,
  running and Shift Coverage channels; posts to those, drafts, the operator's DM and any other channel
  the bot is in; test summaries to drafts.
- **Months handled before Slack** keep their ledger rows; the console shows them and refuses to issue
  or re-record that month (the recorded recipient ids are not Slack ids).
- **Gift cards** (Austin only; flag `CONSOLE_RECOGNITION_GIFT_CARDS`, `docs/FEATURE_FLAGS.md`): Square digital
  cards at the store's location, activated with the comp instrument, verified by read-back,
  emailed per winner. Ledger `recognition_gift_cards` stores `gan_last4` only — the full GAN
  exists only in the outgoing email. A failed card shows **Retry failed**; never re-run by hand.
  Grep `[recognition] BREADCRUMB step=` in the console logs for the failing step + key.
- **Bought by hand:** **I already issued these** writes ledger rows with status `external`
  (no Square call) so the console never issues that month again.
- **Cards recorded for someone not in the current winner list:** the console refuses to issue or mark more
  for that month. A hand-picked Slack account is not saved, so after a reload pick the same person again.
- **Secrets** (console runtime SA `887772634501-compute@` has `secretAccessor` on each):
  `square_palmetto_oauth` (needs `GIFTCARDS_READ GIFTCARDS_WRITE`; page shows a red notice if
  missing) and `gmail_sender_palmetto` (send-only grant for `adi@mypalmetto.co`). Re-grant:
  ```bash
  python3 scripts/gcp_access_probe.py
  BHAGA_SECRETS_BACKEND=gcp python3 -m skills.square_api.grant --store palmetto
  python3 apps/operator-console/scripts/gmail_sender_grant.py
  ```

### Tagging people (team pulse, reminder, schedule note, recognition)

Each person is tagged with the Slack account saved for them in Store Tasks (**Manage → Staff**), read
through `GET /internal/stores/<store>/slack-accounts`. Name matching is only the fallback, and never
takes an account saved for someone else. The Python automations need `STORE_TASKS_API_URL` and
`STORE_TASKS_INTERNAL_TOKEN`; if Store Tasks does not answer they log
`BREADCRUMB slack_accounts unavailable` and fall back to names.

### Team pulse (Issue #216)

A leaderboard with no bonuses is never posted or drafted (scheduled runs log `skip:`; **Post once**
says why). Review bonuses run again from January 1, 2027.

Webhook image must include `agents/bhaga/scripts` + `skills/slack_chat` + the store profiles + `core`
(`cloud/webhook/Dockerfile`); Cloud Run mounts `PALMETTO_SLACK_BOT_TOKEN` + `BHAGA_DATASTORE=bigquery`
(see `deploy.yml`). Auth header uses `sandbox-trigger-token` via `X-Team-Pulse-Token`
(falls back from `TEAM_PULSE_TOKEN` / `SANDBOX_TRIGGER_TOKEN`).

Slack review-bonus leaderboard, posted by the Palmetto Texas Operator bot. Config lives in BQ
`automations` (edited from Operator Console `/automations/team-pulse`). Scheduler fires every morning;
the job no-ops unless enabled and today ∈ configured days. Destination: `slack_drafts` (default,
`#palmetto-app-drafts`), `slack_dm` (the operator) or `slack_channel` (the saved `channel_id`, else
`#running-austin-mueller-palmetto`). Only `slack_channel` reaches the crew; saved values from before
Slack (`dm`, `drafts`, `channel`) resolve to drafts.

Leaderboard source for the **scheduled** morning job is the **open**
`model_review_bonus_period` rollup (written by `review_bonus.py`).
Operator Console `/automations/team-pulse` Preview / Post once use a Payroll-style
`?period=` filter (same period list as `/payroll`) so you can compose against a
closed biweek and draft it first; the morning schedule is unchanged. The console shows
the selected period’s dates + last `materialized_at_utc` so a missing “new” bonus
is diagnosable as rollup lag, not a missing Automations card. Gemini may paraphrase
greeting/closers only; multi-draft replies (`---` / repeated leaderboard) fall back
to the template. **Post once** (console manual) has **no** once-per-day cap —
you can Preview/Post repeatedly (e.g. try periods in drafts). The morning
**scheduler** still no-ops if a non-dry-run post already exists for that CT day.

| Field | Value |
|---|---|
| Name | `bhaga-team-pulse` (`--location=us-central1`) |
| Schedule | `0 8 * * *` |
| Time zone | `America/Chicago` |
| Target | `POST https://bhaga-webhook-4yl5izovxq-uc.a.run.app/team-pulse` |
| Auth | Header `X-Team-Pulse-Token` (same shared-secret pattern as Plaid sync / sandbox trigger) |

```bash
# Create (one-time; token from Secret Manager / existing SANDBOX_TRIGGER_TOKEN)
gcloud scheduler jobs create http bhaga-team-pulse \
  --location=us-central1 \
  --schedule='0 8 * * *' \
  --time-zone=America/Chicago \
  --uri='https://bhaga-webhook-4yl5izovxq-uc.a.run.app/team-pulse' \
  --http-method=POST \
  --headers=Content-Type=application/json,X-Team-Pulse-Token=TOKEN

gcloud scheduler jobs pause  bhaga-team-pulse --location=us-central1
gcloud scheduler jobs resume bhaga-team-pulse --location=us-central1

# Manual dry-run (no Slack post)
curl -sS -X POST https://bhaga-webhook-4yl5izovxq-uc.a.run.app/team-pulse \
  -H "X-Team-Pulse-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"dry_run":true}'

# Local CLI
BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.team_pulse --dry-run
BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.team_pulse --once   # force day gate; uses the saved destination
```

### Unavailability reminder (Issues #381, #435)

Drafts a ready-to-post Slack nudge to update ADP unavailability before the Friday publish. The
schedule runs `lead_weeks` ahead (default **4**, console **Weeks ahead**; migration 094): each Friday
publishes through the Sunday of the `lead_weeks`-th week after this one (Fri Oct 30 → through Nov 29).
First configured day (default **Wed**): the full reminder (`{through_date}` → `Nov 29`,
`{target_week}` → `Nov 23 - Nov 29`, `{publish_day}` → `Friday(Oct 30)`, `{lead_weeks}` → `4`);
later configured days (default **Thu**): a one-line follow-up for the same thread whose `{flagged}`
tags every active hourly person (latest ADP People Directory, salaried / labor-excluded dropped) with
a week from the week after next through the lead week that has **no** ADP unavailability (pending or
approved) — the soft "hasn't updated" signal. Each is tagged as in **Tagging people** above, else
plain `@First Last`.

**Delivery** (`automations.destination`): `slack_drafts` (copy-ready draft in `#palmetto-app-drafts`,
the default, and what saved values from before Slack resolve to), `slack_dm` (draft to the operator) or
`slack_channel` (straight to the saved `channel_id`, else the store's Shift Coverage channel). Posted by the Palmetto Texas Operator
bot, which must be a member of a private channel (else `channel_not_found`).

Config is the `automations` row `unavailability-reminder` (on/off, days, hour/minute CT, lead weeks,
`template`, `followup_template`), edited at Operator Console `/automations/unavailability-reminder`
(Preview any date, with the real flagged list). The scheduler ticks every 15 minutes; the job
(`agents/bhaga/scripts/unavailability_reminder.py`) sends only on a configured day at/after the
configured time, and at most once per CT day (`automation_posts`). Python and console compose and flag
from the shared fixture `core/testdata/unavailability_reminder_golden.json`.

| Field | Value |
|---|---|
| Name | `bhaga-unavailability-reminder` (`--location=us-central1`) |
| Schedule | `*/15 * * * *` (`America/Chicago`) |
| Target | `POST https://bhaga-webhook-4yl5izovxq-uc.a.run.app/unavailability-reminder` |
| Auth | Header `X-Team-Pulse-Token` (same token as team pulse) |

```bash
gcloud scheduler jobs create http bhaga-unavailability-reminder \
  --location=us-central1 --schedule='*/15 * * * *' --time-zone=America/Chicago \
  --uri='https://bhaga-webhook-4yl5izovxq-uc.a.run.app/unavailability-reminder' \
  --http-method=POST --headers=X-Team-Pulse-Token=TOKEN

BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.unavailability_reminder --dry-run --date 2026-10-29
BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.unavailability_reminder --once
```

**Houston.** Same code and destinations, with its own channels from `store-profiles/houston.json`. The
webhook tick serves `bhaga` (Austin) only, so Houston has its own job schedulers running the module with
the store's dataset: `python3 -m agents.bhaga.scripts.provision_store --store houston --chat-only` creates
`bhaga-unavailability-reminder-houston` (`5 8-20 * * *`) and `bhaga-team-pulse-houston` (`0 8 * * *`;
its config row is off until the owner turns it on). Same day/time gate and once-per-day
dedupe as Austin.
Logs: `unavailability_reminder result=` on `bhaga-webhook`; `[unavailability-reminder]` on the job;
`BREADCRUMB unavailability_reminder failed` / `… flags failed`.

> The `bhaga-daily-diff` scheduler + Cloud Run job have been **retired** (deleted 2026-05-29) and
> the diff build/deploy steps were removed from `.github/workflows/deploy.yml`. `cloud/diff/` source
> remains in the repo but is no longer built or deployed.

---

## 5. State, cache, registry

- **Firestore** (database `(default)`):
  - `runs/<YYYY-MM-DD>` — one document per refresh date; per-step completion + checkpoint state
    (`skills/bhaga_config/state_adapter.py`, collection `runs`).
  - `otps/<portal>` — pending/answered OTP records written by the job (request) and the webhook
    (operator reply). Portals e.g. `adp`, `square`.
- **GCS** bucket `bhaga-scrape-cache` — **trusted-device browser sessions** (`_session/`) and
  **failure evidence** (`<date>/evidence/`) ONLY. The nightly pipeline parses scrape exports
  straight into BigQuery (the single source of truth) and does **not** write scrape data files to GCS
  or read them back. Legacy date-keyed `<date>/square|adp/*.csv|xlsx` blobs may linger from before the
  cutover and from offline backfill/`sandbox_e2e` tooling, but are not part of the live data path.
- **Artifact Registry** `jarvis-images` (DOCKER, `us-central1`) — orchestrator + webhook images.

---

## 6. AGENT_CONFIG_JSON (webhook routing)

The webhook is a standalone deploy unit and cannot import `core`/`skills`; it learns the
agent→DM-channel mapping purely from the `AGENT_CONFIG_JSON` env var. **Current value:**

```json
{"chitra":{"dm_channel":"D0AP8SKH0HZ"},"chanakya":{"dm_channel":"D0ASA4KEL9K"},"bhaga":{"dm_channel":"D0ATWHSA14J","cloud_dm_channel":"D0B67MW6J02"}}
```

`bhaga.cloud_dm_channel` = `D0B67MW6J02` is the DM where the operator replies OTP/READY for the
**cloud** flow.

Regenerate + reinject (the source of truth is `slack.agents` in `config.yaml`; the script projects
it down to routing-only keys, dropping all tokens):

```bash
gcloud run services update bhaga-webhook \
  --region us-central1 --project jarvis-bhaga-prod \
  --update-env-vars AGENT_CONFIG_JSON="$(python3 scripts/build_agent_config.py)"
```

> Note: `deploy.yml` only updates the **image**, so manually-set env vars (incl. `AGENT_CONFIG_JSON`)
> persist across image redeploys. They are only changed by an explicit `gcloud run … update-env-vars`.

---

## 7. Secret inventory (Secret Manager — NAMES only, never values)

| Secret name | Used by | Purpose |
|---|---|---|
| `slack-bot-token` | refresh job, webhook | Slack bot token — post OTP prompts / notifications, verify Events API |
| `slack-signing-secret` | webhook | Verify Slack request signatures on `/slack/events` + `/slack/commands` |
| `slack_bhaga_bot` | (bhaga bot) | BHAGA Slack bot token |
| `slack_bhaga_app` | (bhaga app) | BHAGA Slack app-level token (Socket Mode era; kept for reference) |
| `slack_bhaga_cloud_bot` | cloud bhaga | Slack bot token for the cloud bhaga identity |
| `adp_palmetto_login` | refresh job (ADP scrape) | ADP RUN username + password (timecards / earnings) |
| `square_palmetto_oauth` | refresh job (Square API) | Square OAuth 2.0 access + refresh tokens for production Square API |
| `google_palmetto` | refresh job (Sheets/Drive) | Google OAuth creds for the `palmetto` account |
| `operator-console-gemini-token` | operator-console (`GEMINI_TOKEN`); bhaga-webhook (`NOMINATIONS_GEMINI_TOKEN`, daily nominations; `bhaga-orchestrator` needs `secretAccessor`) | Gemini API key (Generative Language API), restricted to that one API — restock photo parsing (`lib/restock/gemini.ts`). Wired via `--set-secrets` in `operator-console-deploy.yml`; default compute SA holds `secretAccessor` on it. |
| `operator-console-server-actions-key` | operator-console build (`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY`) | 32-byte base64 key that keeps Server Action ids stable across deploys (Issue #401). Read by the deploy job (WIF SA, project-level `secretAccessor`) and passed as a builder-stage build arg. |
| `plaid_client_id` | operator-console + bhaga-webhook (`PLAID_CLIENT_ID`) | Plaid dashboard client_id (Issue #158 Accounting). |
| `plaid_secret` | operator-console + bhaga-webhook (`PLAID_SECRET`) | Plaid secret (sandbox or production per `PLAID_ENV`). |
| `plaid_access_token_<item_id>` | operator-console + bhaga-webhook (dynamic) | Per linked Item access_token after Plaid Link exchange — never stored in BQ. |
| `tesla-fleet-client-id` | tesla-aladdin-garage (`TESLA_CLIENT_ID`) | Tesla Fleet app client id (developer.tesla.com). |
| `tesla-fleet-client-secret` | tesla-aladdin-garage (`TESLA_CLIENT_SECRET`) | Tesla Fleet app client secret. |
| `tesla-fleet-refresh-token` | tesla-aladdin-garage (`TESLA_REFRESH_TOKEN`) | User refresh token; rotated on refresh and written back as a new secret version. Cloud Run SA needs `secretVersionAdder` (not only `secretAccessor`) or `/oauth/tesla` tokens stay in memory and die on restart. |
| `aladdin-connect-username` | tesla-aladdin-garage (`ALADDIN_USERNAME`) | Genie Aladdin Connect account email (must **own** Big Peach). |
| `aladdin-connect-password` | tesla-aladdin-garage (`ALADDIN_PASSWORD`) | Aladdin Connect password. |
| `jarvis-dev-gateway-token` | jarvis-dev-gateway (`JARVIS_DEV_GATEWAY_TOKEN`) | Bearer for Siri / Grok. Created once in Cloud Shell (`cloud/jarvis_dev_gateway/README.md` § One-time setup); operator copies it from Console into the Shortcut / connector. |
| `github-bot-pat` | jarvis-dev-gateway (`GITHUB_TOKEN`); Cursor Cloud Agents via OIDC (`scripts/cloud_git_identity.sh`) | Copy of repo secret `ADMIN_PAT` (bot classic PAT), re-synced on every gateway deploy and gateway PR self-test (`bhaga-orchestrator` holds `secretVersionAdder` on this secret only) — after a bot PAT rotation, re-run that workflow. |

> **Local bootstrap (all providers):** If a secret is missing from your macOS Keychain on a fresh
> clone, use:
> ```bash
> python3 -m skills.credentials.registry hydrate square_palmetto_oauth
> python3 -m skills.credentials.registry hydrate-all   # hydrate all missing secrets
> python3 -m skills.credentials.registry audit          # shows fix command for each missing cred
> ```
> `hydrate` reads from GCP Secret Manager via ADC (no `gcloud` binary required) and writes to
> Keychain without printing the value. Works for Google, Square, ADP, and Slack.

Manual rotation (add a new version; the job/service read `:latest`). Prefer ADC so a missing
`gcloud` binary is not a blocker — [docs/contributing/gcp-access.md](docs/contributing/gcp-access.md)
recipe B. Probe first (`surface=` must be `adc_ready` or `github_actions_wif`):

```bash
python3 scripts/secret_manager_put.py --secret <name> --data-file /path/to/value.txt
# or, if gcloud + ADC are both present:
gcloud secrets versions add <name> --data-file=- --project jarvis-bhaga-prod
# (paste the new secret value on stdin, then Ctrl-D)
```

> **CRITICAL — credential custody:** Secret Manager holds the *deployed copy*, but the **underlying
> ADP / Square / Google / Slack credentials must be retained in a password manager that is
> INDEPENDENT of this laptop's macOS Keychain.** Once the laptop is decommissioned, the Keychain is
> gone; without an independent copy you cannot rotate a leaked/expired secret or recover a portal
> login. Verify each of the above is recorded in the password manager BEFORE decommissioning.

---

## 8. OTP / 2FA path (cloud is the sole path)

### Default behaviour (inline autostart, since PR #94)

The nightly job **no longer sends a READY-handshake Slack message before starting**. It proceeds
directly to the ADP/Square scrapes. When the previous run's ADP session is restored successfully, ADP
recognises the device and no OTP challenge fires.

### ADP multi-company login (Houston + Austin on one account)

Since Houston payroll was added to the same ADP login (2026-10), sign-in lands on a **Companies**
list instead of the dashboard. `runner._ensure_logged_in` logs in, then `_select_company` opens the
row whose `Client ID` equals the store profile's `adp_run.iid` (Palmetto Austin = 30109821; logs
`[adp_login] step=select-company iid=…` / `step=company-open`). It waits up to 15 s for the client IDs
to render and raises with a screenshot when not exactly one row matches — never guesses a company.
Single-company logins skip the step.

Both companies share one tenant UUID, so the URL can't tell them apart; the only signal is the
footer "Client ID: N". `runner._ensure_company` runs after every login **and** every reused session:
it logs `step=company-ok` when the footer matches, otherwise `BREADCRUMB adp_company_mismatch
active=… want=…`, opens the Company List (re-clicking until it renders) and switches
(`step=company-switched`). If the footer still disagrees it raises with evidence rather than scrape
the other store's payroll. No footer at all → `BREADCRUMB adp_company_unverified` and continues.

### ADP trusted-device session (`_session/adp-palmetto.json`)

`runner.adp_session()` — the single entry point for every ADP browser launch (timecard, earnings,
schedule, liability, bundle, payroll draft, pay-info scrape, payroll-home dump) — restores the
previous run's cookie jar before login and re-uploads it immediately after `_ensure_logged_in`
succeeds, including after a login that just satisfied a 2FA challenge. Gated on
`BHAGA_SESSION_PERSIST=1` (already set on the job); durable copy lives at
`gs://bhaga-scrape-cache/_session/adp-palmetto.json`.

**What this does and does not buy.** The cookie jar alone is session *reuse*: ADP's only auth cookie
(`SMSESSION`) is a session cookie, so it helps only within ADP's server-side idle window. Verified
against the live flow 2026-09-15: the admin step-up screen offers exactly one factor ("Send me a text
message ····0038"), has no remember-this-device checkbox, offers no authenticator/TOTP option, and
shows no enrollment prompt after a correct code. ADP documents admin step-up as a risk engine scoring
each login against previous logins.

On its own that was not merely limited, it was ineffective: **7 ad-hoc runs on 2026-09-21 produced 7
SMS codes**, each one after a logged `restoring trusted-device session`. The jar was being replayed
into a fresh Chromium profile every run, which scores like a stolen-cookie replay. Since then the
laptop keeps a **stable browser profile** per portal at `~/.bhaga/browser-profiles/<portal>`
(`_portal_profile_dir`), so the device stops looking new; budget **one** code to establish the profile
and none after, until ADP ages it out. `BHAGA_BROWSER_PROFILE=0` opts out.

**Cloud Run deliberately stays ephemeral** (detected via `K_SERVICE`): its filesystem does not outlive
an execution, so a profile there would be written and lost, and the cookie jar remains the only lever.
A burst of job executions still costs one OTP rather than one per entry point; the next morning's run
is challenged again. That is expected on the job — do not debug it as a regression.

Confirm it is working:

```bash
# Object should exist and its timestamp should advance on every run
gsutil ls -l gs://bhaga-scrape-cache/_session/adp-palmetto.json

# A healthy run logs this; its absence means every login starts from a fresh jar
gcloud logging read 'resource.type="cloud_run_job" textPayload:"restoring trusted-device session"' \
  --project=jarvis-bhaga-prod --freshness=2d --format="value(timestamp,textPayload)"
```

Before Issue #305 the whole mechanism was **inert** — `upload_session`/`download_session` had zero
callers and no ADP session object had ever existed — so every ADP login presented a fresh cookie jar
and was fully exposed whenever ADP's risk engine chose to challenge (3 times in the 45 days to
2026-09-15). If OTP asks start recurring nightly, check the object above first: a missing or stale
`adp-palmetto.json` means the persist step is failing (look for
`WARN: session persist failed`).

If ADP *does* challenge for a 2FA code:

0. **Email first (2026-12-16).** When ADP offers email delivery and the read-only inbox grant
   `gmail_adi_palmetto` (Secret Manager; adi@mypalmetto.co, `gmail.readonly`) is readable, the
   runner picks email, reads the code itself (`skills/gmail/otp_inbox.py`) and logs
   `delivery=email`. No operator reply is needed. Without the grant it picks text message and uses
   the Slack path below. If the emailed code is not in the inbox within 180s
   (`BHAGA_OTP_EMAIL_WAIT_S`), it logs `otp_email_timeout` and asks on Slack for the emailed code.
1. The runner posts a Slack OTP-code ask to **`D0B67MW6J02`** ("bhaga cloud"): "Reply with your ADP SMS code".
2. The operator replies in that DM within **15 minutes** (`BHAGA_OTP_WAIT_S=900`). Slack delivers
   the event to `POST /slack/events` on the webhook, which writes the code into `otps/adp` in
   Firestore. The runner unblocks and submits the code.
3. If the operator does **not** reply within 15 minutes, the ADP step is **gracefully skipped**:
   `otp_skipped_alert` is posted to Slack, the run completes on existing ADP data (exit 0), and
   the next nightly retries with a fresh browser session.

There is **no laptop listener** anymore. If the OTP code is not being accepted, debug the
**webhook** (logs below) and the Slack app's Events API subscription, not any local process.

### Rollback: restore the legacy READY handshake

Set `BHAGA_OTP_REQUIRE_READY=1` on the Cloud Run Job to re-enable the two-step flow:
1. Job posts a READY request to the operator DM, writes a Firestore checkpoint, and exits 0.
2. Operator replies `READY` (any time within 48 h). Webhook triggers a fresh Cloud Run execution.
3. Fresh job reads the checkpoint, sees `ready_received=True`, drives the OTP portal inline, and
   completes normally. After 48 h with no READY: skips OTP steps, alerts, next nightly retries.

See `FEATURE_FLAGS.md` — `BHAGA_OTP_REQUIRE_READY` — for the cleanup timeline.

### `/bhaga-cloud refresh` — multi-date, lists, and ranges

The refresh command accepts a single date, a comma/space list, an inclusive range (`..` or `to`),
or any mix:

```
/bhaga-cloud refresh 2026-06-14
/bhaga-cloud refresh 2026-06-14,2026-06-15,2026-06-16
/bhaga-cloud refresh 2026-06-14 2026-06-15
/bhaga-cloud refresh 2026-06-14..2026-06-20
/bhaga-cloud refresh 2026-06-14 to 2026-06-20
/bhaga-cloud refresh 2026-06-14,2026-06-20..2026-06-22,2026-06-25
```

Each resolved date triggers **one Cloud Run Job execution** (fan-out). Dates are deduped and sorted
ascending. Up to 31 dates per command; larger ranges are rejected with an error.

**Coverage-aware mode selection per date** (mirrors `scripts/trigger_dated_refresh.py`):

- Date already covered in **both** `bhaga.square_daily_rollup` (Square) **and** `bhaga.adp_shifts`
  (ADP) → **recompute-only**: executes with `BHAGA_SKIP_SQUARE=1`, `BHAGA_SKIP_ADP=1`,
  `BHAGA_SKIP_KDS=1`. No portal login, no OTP.
- Either source missing, or BQ probe fails (fail-open) → **full scrape (inline OTP)**: starts
  inline; ADP will only request an OTP code if the browser session is challenged. No READY prompt
  is sent up-front. `BHAGA_OTP_FORCE_REQUEST` is no longer injected.

Both modes add `BHAGA_IGNORE_HALT=1` (operator-driven backfill includes the fix).

**Two-phase ack** (prevents Slack's "Something went wrong" timeout on multi-date fan-out):

1. **Immediate ack (<3s, synchronous):** Slack receives a generic queued message as soon as parsing succeeds, e.g.:
   > ⏳ Refresh queued for 2 date(s) — probing coverage + triggering; per-date summary to follow.
2. **Follow-up (async, via `response_url`):** After the BQ coverage probe and Cloud Run triggers complete, the real per-date mode-label summary is posted back to the channel where the command was run (visible to all members — `response_type: in_channel`), e.g.:
   > ⏳ Refresh triggered: 2026-06-23 (full+OTP), 2026-06-24 (full+OTP).

Parse errors (bad date, over-cap, unknown token) are still synchronous and appear inline.

The same two-phase pattern applies to every `/bhaga-cloud` command: `status`, `config get/set`, `training set/rm`, `alias set`, and `exclude set` all return an immediate ack and post their real result as an ephemeral `response_url` follow-up (operator-private).

### `/bhaga-cloud restock` — register a restock delivery date + upload/reset actuals (Issue #137)

```
/bhaga-cloud restock
```

Opens a modal (`views.open`, needs a live `trigger_id` — bypasses the async response_url pattern
used by every other command since the modal must open within Slack's 3s ack window):

- **Action** — one of `Register date only (estimated)`, `Add order (actuals)`, `Reset to estimated`.
- **Restock delivery date** — a date picker.
- **Order CSV (base,quantity)** — a `file_input` block, required only for `Add order`. Header row is
  optional; bases are validated against the same `ACTIVE_BASES` list the pipeline uses elsewhere
  (case-sensitive, exact match) and quantities must be non-negative numbers.

On submit, the handler always MERGEs the delivery date into `bhaga.inventory_restock_schedule`
(idempotent — the date becomes "registered" whether or not actuals exist for it). Then:

- `Register date only` — no further write; the date participates in migration 031's dual-date
  recommendation as an *estimated* delivery.
- `Add order` — downloads the CSV via `files:read` + the bot token, parses it, and does a
  **replace-per-date** write to `bhaga.inventory_restock_orders` (DELETE all rows for
  `(store, delivery_date)`, then INSERT the parsed rows) — re-uploading a corrected CSV for the same
  date always converges rather than accumulating duplicates.
- `Reset to estimated` — DELETEs all `inventory_restock_orders` rows for that date, reverting the
  date back to estimated-only.

Validation errors (missing date, missing CSV for `Add order`, unknown base, non-numeric or negative
quantity) are returned inline via the modal's `response_action: errors` — this only works because the
Slack app has **Interactivity** enabled with a request URL pointed at
`POST /slack/interactions` (see `agents/bhaga/setup/slack-app-manifest-cloud.yaml`). Success is
confirmed via a DM to the submitting operator, not the modal (which just closes).

**OTP concurrency caveat:** if multiple full-scrape dates are enqueued concurrently, `_find_pending_portal_for_agent` picks the *newest* pending OTP. ADP's distributed scrape lock serialises browser logins; Square uses the REST API (no browser, no OTP since 2026-06-23). The only OTP portal that fires a live SMS is ADP.

---

## 9. Deploy (GitHub Actions + WIF)

- Workflow: `.github/workflows/deploy.yml`, triggered on **push to `main`** when BHAGA-relevant
  paths change (`agents/**`, `skills/**`, `core/**`, `Dockerfile`, `cloud/webhook/**`, … — see
  the workflow `paths:` filter) and on manual `workflow_dispatch` with an optional `rollback_sha`.
  Poker-night / console-only merges do **not** rebuild BHAGA.
- Auth: Workload Identity Federation via repo secrets `WIF_PROVIDER` and `WIF_SERVICE_ACCOUNT`
  (no static keys). This is the **only** prod deploy identity. A Cursor Cloud Agent does not
  inherit it — see [docs/contributing/gcp-access.md](docs/contributing/gcp-access.md). 
- Steps: build orchestrator + webhook images → push (`:<git-sha>` and `:latest`) → `gcloud run jobs
  update bhaga-daily-refresh` + `gcloud run services update bhaga-webhook` to the new SHA →
  **route 100% traffic to latest** → **verify both units actually serve this commit**.
- **Rollback:** `gh workflow run deploy.yml -f rollback_sha=<good-sha>` (re-points both units to a
  prior image SHA; skips the normal deploy steps).

```bash
# Watch the latest deploy
gh run list --workflow=deploy.yml --limit 5
gh run watch <run-id>
```

### A green deploy is not proof the new code is serving (Issue #294)

`gcloud run services update --image` creates a revision but does **not** move traffic when the
service has traffic pinned to a named revision. `bhaga-webhook` was pinned to an `i223-pr224`
preview on 2026-08-05 and served it for six weeks: #264 and #291 merged, built, deployed green,
and never went live. Every run looked identical to a good one.

Two steps now close this, mirroring what the console workflow adopted in #240:
`Route 100% traffic to latest revision` (removes the cause) and `Verify deployed units run this
commit` (fails the workflow if the serving revision's image digest is not the one built from
`github.sha`). The job is checked by tag, the service by digest — Cloud Run resolves tags to
digests on the revision. The pushed tag is an OCI image index (amd64 image + build attestation) and
the revision records the amd64 manifest's digest, so the check accepts the index digest or its
`linux/amd64` child (#552).

To check by hand, or if the verify step fails:

```bash
# What is actually serving? `latestRevision: True` = healthy; a bare revisionName = pinned.
gcloud run services describe bhaga-webhook --region us-central1 \
  --format='value(status.traffic)'

# Un-pin (this is the fix the verify step's error message prints)
gcloud run services update-traffic bhaga-webhook --to-latest --region us-central1

# Audit every service at once
for s in $(gcloud run services list --region us-central1 --format='value(metadata.name)'); do
  echo "$s: $(gcloud run services describe "$s" --region us-central1 --format='value(status.traffic)')"
done
```

A tagged preview URL (e.g. `pr234---operator-console-…`) is fine and can coexist; what breaks is a
**100% split onto a named revision**. Prefer `--tag` for previews, never a traffic pin.

---

## 10. Run / debug recipes

```bash
# Manual one-off refresh for a specific date (CT). The job reads REFRESH_DATE.
gcloud run jobs execute bhaga-daily-refresh \
  --region=us-central1 --update-env-vars REFRESH_DATE=YYYY-MM-DD

# Tail the most recent job execution logs
gcloud run jobs executions list --job=bhaga-daily-refresh --region=us-central1 --limit=5
gcloud logging read \
  'resource.type=cloud_run_job AND resource.labels.job_name=bhaga-daily-refresh' \
  --project=jarvis-bhaga-prod --limit=200 --freshness=1d

# Webhook (OTP path) logs
gcloud logging read \
  'resource.type=cloud_run_revision AND resource.labels.service_name=bhaga-webhook' \
  --project=jarvis-bhaga-prod --limit=200 --freshness=1d

# Inspect run state + pending OTP in Firestore
gcloud firestore documents get \
  "projects/jarvis-bhaga-prod/databases/(default)/documents/runs/YYYY-MM-DD"
# (or use the Firestore console — collections: runs, otps)

# Inspect the scrape cache for a date
gcloud storage ls gs://bhaga-scrape-cache/

# Health check the webhook
curl -fsS https://bhaga-webhook-4yl5izovxq-uc.a.run.app/health
```

---

## 11. Laptop decommission checklist

The laptop / non-cloud flow has been retired (2026-05-29):
- launchd jobs `com.aditya.jarvis.slack-listener` and `com.aditya.bhaga.poll-commands` booted out.
- All three plists moved to `~/Library/LaunchAgents/disabled-bhaga-<YYYYMMDD>/` (reversible).
- The manual BHAGA Slack listener process (`listener.py --agent bhaga`) was SIGTERM'd.

Before wiping the laptop, confirm ALL of the following are captured online / off-laptop:

- [ ] **Credentials in an independent password manager** (ADP, Square, Google `palmetto`,
      all Slack tokens) — NOT just the macOS Keychain. See §7.
- [ ] You can authenticate `gcloud` from a fresh machine and see project `jarvis-bhaga-prod`.
- [ ] `jarvis-agent-bot328` PAT is in Keychain (`security find-generic-password -s github-bot-pat -a jarvis-agent-bot328 -w`). This bot is a Write collaborator on the repo and is used for all agent pushes and PRs.
      The bot account has 2FA (TOTP) enrolled (enrolled 2026-06-28); TOTP secret is in Keychain `github-bot-totp`; recovery codes in `github-bot-recovery`. The `origin` remote is tokenless (`https://github.com/aditya2kx/jarvis.git`) and `gh auth setup-git` provides credentials via the Keychain-backed `GH_TOKEN`. When rotating the bot PAT, write the **same** new classic token (`repo`, `workflow`, `read:org`) to Keychain `github-bot-pat` **and** Keychain `github_pat` (account `jarvis-agent-bot328`) **and** repo secret `ADMIN_PAT` (`printf '%s' '<new>' | gh secret set ADMIN_PAT --repo aditya2kx/jarvis`); prove laptop + an `ADMIN_PAT` Actions job as the bot; only then revoke old bot PATs. Full procedure: `docs/contributing/push-gotchas.md` §2.
- [ ] You (as `aditya2kx`) have GitHub access to approve and merge PRs — use `gh-adi` alias in terminal. Bot pushes; you approve + merge.
- [ ] WIF secrets (`WIF_PROVIDER`, `WIF_SERVICE_ACCOUNT`) are configured in the repo (they are; no
      laptop dependency).
- [ ] `bhaga-nightly` scheduler is `ENABLED` and the webhook `/health` returns OK.
- [ ] One successful nightly (or manual `gcloud run jobs execute`) has written the primary Model
      sheet end-to-end with the OTP round-trip exercised via DM `D0B67MW6J02`.
- [ ] (Optional) The CHITRA/other-agent laptop listeners — note that the shared
      `com.aditya.jarvis.slack-listener` supervisor was retired, so non-BHAGA agents that relied on
      the laptop listener will no longer auto-start. Migrate or accept as needed.

Only after every box is checked is the laptop safe to decommission.

---

## 12. Operating rules (how to change BHAGA safely)

1. **Branch → PR → review → merge → deploy. Never push to `main` directly.** Every change lands via a
   PR that gets the automated Claude Opus review + CI; merge to `main` builds the container image
   (`.github/workflows/deploy.yml`, §9). A local edit has **zero** effect on the nightly job until it's
   merged and the image redeploys. Verify the deploy landed (`gh run watch`) before expecting new
   behavior in prod. Full process + PR template + review rubric: `CONTRIBUTING.md`.
2. **Tests before push:** `python3 -m pytest agents/bhaga/scripts/ skills/tip_ledger_writer/ core/ cloud/`.
3. **No PII / secrets in git.** Credentials live in Secret Manager (§7). Sheet IDs / emails live in
   the store profile and docs — see the git-hook note below.
4. **Corporate pre-push hook (`--no-verify`).** A machine-global DoorDash pre-push hook scans pushes
   for "potential data leaks" (sheet IDs, email addresses) and can block a push to this repo
   (pushed as `jarvis-agent-bot328` via HTTPS — not DoorDash). It is a generic security control,
   **not** a credential problem. When a push is blocked solely by this hook and the diff contains
   only non-secret config (sheet IDs, the operator's own email), `git push --no-verify` is the
   sanctioned bypass. Do **not** `--no-verify` to push actual secrets.
5. **Keep docs in lock-step (the reason this repo stays portable).** Any behavior change updates the
   matching doc in the **same** change. Targets: pipeline/sheets/secrets/scheduler → this file; a
   script or extension recipe → `agents/bhaga/scripts/README.md`; an invariant → `.cursor/rules/bhaga.mdc`;
   anything notable → a dated line in `PROGRESS.md`. See `AGENTS.md` § Keeping docs current. A doc
   that lags the code is a bug.

---

## 13. Common tasks

### Force a step to re-run (clear the idempotency marker)

A re-run skips steps already marked done in Firestore `runs/<YYYY-MM-DD>`
(`skills/bhaga_config/state_adapter.py`). To force one step (e.g. re-run reviews after a fix), clear
its marker, then execute the job for that date:

```bash
# View the run doc to see which step markers are set
gcloud firestore documents get \
  "projects/jarvis-bhaga-prod/databases/(default)/documents/runs/YYYY-MM-DD"

# Clear a single step's marker (delete the field) or delete the whole run doc to force everything,
# via the Firestore console (collection `runs`, doc `YYYY-MM-DD`). Then:
gcloud run jobs execute bhaga-daily-refresh \
  --region=us-central1 --update-env-vars REFRESH_DATE=YYYY-MM-DD
```

> Deleting the entire `runs/YYYY-MM-DD` doc forces a full re-run for that date. Writes stay idempotent
> (upsert by natural key), so re-running is safe — it overwrites, never duplicates.

#### Forcing an ADP **re-scrape** needs the BQ receipt gone too

Clearing `adp_reports` alone is **not** enough. Since Issue #305 the ADP scrape gate requires the
Firestore marker **and** a `source_load_receipts` row proving the export actually landed in BQ:

```sql
DELETE FROM `jarvis-bhaga-prod.bhaga.source_load_receipts`
WHERE store = 'palmetto'
  AND refresh_date = DATE 'YYYY-MM-DD'
  AND source = 'adp_timecard';
```

Why the gate needs both: the marker records that a scrape **ran**, but the exports it produced live
in the container's `extracted/downloads/` and are never uploaded to GCS. On 2026-09-14 a nightly
scraped ADP, set the marker, then died on a BQ MERGE — so the rerun saw a "done" marker, skipped the
scrape, found an empty directory in its fresh container, and reported success having loaded nothing.
The receipt is the only signal that survives the container.

A `rows_upserted = 0` receipt is still a receipt (a store-closed day parses a timecard with no
shifts) — do not delete it expecting a re-scrape to add rows.

Also clear the downstream markers (`load_raw_bigquery`, `materialize_model_bq`, `process_reviews`)
or the re-scraped files are parsed and then discarded by an already-done model step.

### Auto-rerun fixed dates on deploy (Retry-Dates trailer)

When a PR fixes a broken date (e.g. the nightly for June 13 failed due to stale input data), add a
`Retry-Dates:` trailer to the PR body so deploy automatically re-runs that date when the PR merges:

```
Retry-Dates: 2026-06-13
```

Multiple dates are comma-separated: `Retry-Dates: 2026-06-12, 2026-06-13`.

**Smart mode selection per date** (via `scripts/trigger_dated_refresh.py`):
- If the date is covered by **both** `square_daily_rollup` (Square) **and** `adp_shifts` (ADP) in
  BQ — and both actually hold rows for that day, not merely a later max date → **recompute-only**: sets `BHAGA_SKIP_SQUARE=1`, `BHAGA_SKIP_ADP=1`, `BHAGA_SKIP_KDS=1` so
  no browser/OTP; only the model is rebuilt from updated human inputs (`training_shifts`,
  `store_config`). Both sources must be present: a date where ADP failed (e.g. a sorry.adp.com
  throttle night) has Square coverage but missing ADP — that date triggers a full scrape even though
  Square is already in BQ.
- If either source is missing, or BQ probes fail (fail-open) → **full refresh**: normal scrape + OTP
  flow, with `BHAGA_FORCE_RESCRAPE=1` so the date's done scrape markers cannot skip the portals.

The rerun uses Cloud Run v2 per-execution env overrides (`RunJobRequest.Overrides`) so the job
definition is **never mutated** (a persisted `REFRESH_DATE` would corrupt future nightlies). The
step is best-effort: a failure never fails the deploy and logs a `::warning::`.

**Detected gaps, no trailer needed (Issue #348).** The same step also runs
`scripts/detect_gap_dates.py`, which plans every repair over the last 14 CT days and prints one
`trigger_dated_refresh.py` argument line per run:
- **Raw holes** — a past day missing Square, ADP or KDS (`square_kds_daily`) rows, even behind a later max date (the
  nightly only scrapes forward from `data_window_end + 1`, so it never refills these). All holes
  share **one** windowed full scrape (`--force-scrape --window-from <first hole> --date <last
  hole>`), so a deploy costs at most one OTP prompt. Days the store was shut go in the
  store profile's optional `closed_dates: [YYYY-MM-DD, …]` so they are not chased.
- **Model-code change** — when the merged PR touched any file the model build imports (AST
  closure of `materialize_model_bq.py`, plus store profiles; tests ignored), one recompute of
  yesterday with `--model-scope-from <last closed pay-period start>` rebuilds that history on the
  new code. It covers every later gap, so those are not rerun separately. If a scrape is also
  planned, the rebuild scope rides on that scrape (`--model-scope-from`, with `--date` moved to
  yesterday so the scope reaches it) instead of a second execution, because executions run
  concurrently and two materializes would race.
- **Rate refresh** — someone who punched in the lookback has no wage rate (a hire added mid-week,
  or a rate the scraper lost; permanent exclusions ignored), or the PR changed
  `pay_info_backend.py` / `wage_rate_history.py`: one `--force-scrape` of yesterday. Every scrape
  re-reads all punchers' Payroll info rates, so the rates land at deploy rather than at the next
  nightly. A hole scrape already does this, so it is not added twice. Anyone who punches but
  legitimately has no hourly rate must be in the permanent exclusions, or every deploy will plan
  this scrape (one portal login each). The nightly itself also
  re-reads every puncher's rate, so a new hire is picked up the night of their first punch.
- **Failed / never-ran / no `model_daily` row** — the remaining nights rerun recompute-only
  (`--force-recompute`, max 7, newest first). "Never ran" reads the `pipeline_runs` table, not
  `vw_pipeline_runs` (the dashboard's last 30 rows, which drops older nights on busy rerun days).
- **Partial nights** — the run exited 0 but a non-fatal step failed (`status = partial`, the
  steps in `failed_step`). A missed day-scoped step (e.g. `verify_model_bq`) makes the night a
  recompute gap. Snapshot steps — `adp_schedule`, `adp_timecard_gaps`, `adp_pay_info`,
  `adp_earnings`, `adp_liability`, `ingest_inventory`, `refresh_order_reco`, `plaid_sync` — are
  refreshed by any later run, so only the latest night's misses replay: an ADP one joins the
  rate-refresh scrape (still one login), the others recompute that night. ADP skipped on OTP
  timeout/throttle and KDS failures are not read from the status: they surface as raw holes, which
  converge on data (a windowed scrape records a run only for its last date).

Grep the deploy log for `[detect_gap_dates] gaps=[…] raw_holes=[…] partial={…} adp_snapshot_stale=… model_rebuild_from=… unrated=[…] rate_scraper_changed=… runs=N`
(`gap_scan_failed` = BQ error; the deploy carries on). Dry check (read-only):
`python3 scripts/detect_gap_dates.py --changed-files <file with one path per line>`.

**Rate corrections reach past days (Issue #348).** The nightly rebuilds the whole open pay period
anyway. When tonight writes a wage-history row dated earlier (ADP "Added on" in the last closed
period, or the paid period of an earnings rate), it widens the rebuild back to that date — clamped to
the last closed period — and logs `[materialize_model_bq] BREADCRUMB rate_change_scope from=…`
(`rate_change_scope_failed` = BQ probe error; scope stays as before). A `Retry-Dates` rerun cannot
do this: it runs at deploy, before the nightly has scraped the corrected rate.

Manual one-off rerun (using the same smart logic):
```bash
python3 scripts/trigger_dated_refresh.py --date 2026-06-13 --dry-run   # check mode
python3 scripts/trigger_dated_refresh.py --date 2026-06-13              # trigger
python3 scripts/trigger_dated_refresh.py --date 2026-06-14 --force-scrape  # force full scrape
python3 scripts/trigger_dated_refresh.py --date 2026-09-29 --force-scrape --window-from 2026-09-27  # refill holes
python3 scripts/trigger_dated_refresh.py --date 2026-10-01 --force-recompute --model-scope-from 2026-09-07  # rebuild history
```

IAM: the WIF SA needs `run.jobs.run`. `roles/run.admin` on `bhaga-orchestrator` covers this.

> **Note:** `verify_model_bq` KDS date range query uses `date_local` column from `square_kds_daily` (the table's date column is `date_local`, not `date`).
> A weekly/period row with KDS items but a NULL `kds_pct_tickets_late` fails verify only when `square_kds_daily` has `due_tickets > 0` inside that row's window — with no due tickets late % is undefined (Houston's pre-opening week 2026-11-23 failed five nightlies, 2026-11-30..12-05, before this).

### Browser-launch resilience (all portals)

Every portal scrape launches Chromium through `skills/_browser_runtime/runtime.py::launch_persistent`.
In the container this can hit a transient `TargetClosedError` — the browser dies on startup (the
classic cause is the tiny 64 MB `/dev/shm`). The runtime now:

- **Retries the launch _setup_** (start driver → launch → context → page) up to
  `BHAGA_BROWSER_LAUNCH_RETRIES` (default 3) with exponential backoff
  (`BHAGA_BROWSER_LAUNCH_BACKOFF_MS`, default 1000 ms), restarting the whole driver each attempt. It
  **never** retries the scrape/OTP body and **never** retries an auth/2FA error (those can't be a launch
  crash and a retry could re-fire an OTP).
- Adds container-stability flags **only headless** (`--disable-dev-shm-usage`, `--no-sandbox`,
  `--disable-gpu`); the laptop headed/real-Chrome anti-bot path is unchanged.
- Leaves a greppable breadcrumb per failed attempt and on recovery: `grep '[runtime] .* chromium launch'`
  in the Cloud Run logs.
- Exposes `browser_healthcheck()` — a pre-flight smoke test (launch + `about:blank`) the orchestrator
  runs before spending an OTP (headless only) so a transient crash heals before the operator's SMS is
  spent. Non-fatal; the real launch has its own retry.

### Model semantic verification + the pipeline halt circuit breaker

After the rebuild, `daily_refresh` verifies the Model **mechanically** (`assert_model_tabs_populated`)
and then **semantically** (`model_semantics.assert_model_semantics`, the same pure checks the per-PR
sandbox e2e runs): per-day tip-pool conservation, the **latest closed period's `adp_paid` is populated**
when a covering ADP Earnings export exists in the GCS cache, and **credited review bonuses survived**
the rebuild. (Mechanical guards alone missed commit 6f87f9c, which left `adp_paid` permanently `N/A`.)

A **semantic** failure is treated as a known-bad regression (it will repeat every night), so it:
1. records the failure + DMs the operator (`verify_model_sheet`),
2. clears the `update_model_sheet` marker so a rerun **rebuilds** (not just re-verifies), and
3. **trips the pipeline halt circuit breaker.**

**Exit codes** (so monitoring can tell the stop reasons apart): `0` = success **or** a clean
OTP-pending wait; `1` = a step/verification failure (the wrapper retries); `EXIT_HALTED` (`3`) = the
breaker is tripped and the run **refused to start** so it can't repeat known-bad output.

The breaker is a GLOBAL flag (Firestore `<collection>/_pipeline_state`, local
`~/.bhaga/state/pipeline_state.json`), NOT keyed by date.

**Scope (2026-09).** A halt carries a `scope`:

| Scope | Effect | When |
|---|---|---|
| `model` (default) | Model writes are skipped; **raw Square/ADP ingest still runs.** | Every semantic-guard trip. The fault is in the computation, and refusing to collect raw data cannot fix a computation — on 2026-09-07 it cost six days of uncollected data that then had to be backfilled. |
| `all` | The run refuses and exits `EXIT_HALTED`. | Faults that make ingest itself unsafe. |

**TTL (2026-09).** A halt also carries `expires_at` (default 12 h; `ttl_hours=0` means never).
Once expired it reads as not-halted, the next nightly resumes, and the expiry is **escalated** — a
`pipeline_halt_expired` alert fires so an unattended auto-resume is never silent. A halt record
written before TTLs existed (no `expires_at`) never expires, so an upgrade cannot un-halt a
pipeline that is still broken.

An in-flight OTP READY resume passes through a halt (it's completing a handshake, not a fresh
attempt). **To recover:** fix + deploy the regression, then re-run with `--ignore-halt` (or set
`BHAGA_IGNORE_HALT=1`) — **a fully-healthy verified run auto-clears the breaker.** To clear it manually
without a run, use the sanctioned path `state_adapter.clear_pipeline_halt()` (never hand-edit
Firestore). Inspect the current state with `state_adapter.get_pipeline_halt()` (returns `reason` /
`since` / `scope` / `expires_at` / `refresh_date`, or `None` when healthy); pass
`include_expired=True` to see a halt that has already aged out.

**Notification memory.** `<collection>/_notify_state` (local: `~/.bhaga/state/notify_state.json`) is a
sibling singleton recording what has already been reported, so a recurring condition is announced
once instead of nightly. Today it holds `review_anomalies`: anomalies are recomputed over all review
history every run, so without this the same unparseable post is re-DMed forever. A read failure
falls back to reporting everything — noisy beats silently dropping a real anomaly.

**Independent staleness alarm.** A run that dies, halts, or never starts cannot raise an alarm about
itself, so the alarm lives on the morning `bhaga-team-pulse` kick (08:00 CT) instead: if
`model_daily` has not advanced within 2 days it DMs the operator with the current window end and the
breaker reason. `POST /staleness-check` (same `X-Team-Pulse-Token`) runs it on demand.

`trigger_dated_refresh.py` (used by `Retry-Dates:` deploy trailers) always injects `BHAGA_IGNORE_HALT=1`
so deploy-triggered retries automatically bypass the breaker — the fix is baked into the image by
definition and a healthy run will auto-clear it.

### OTP-portal recovery (auto-invalidate stale downstream markers)

When a previously-failed OTP portal (Square/ADP) succeeds on a later run **while** the downstream
markers are already `done` from the prior partial run, those steps would short-circuit and the fresh
data would never reach the Model sheet (`data_window_end` stuck — the 2026-05-31 incident).
`daily_refresh` now **always** detects this and clears those markers (via `state_adapter.clear_step`,
the sanctioned path — never a shell `rm`) so they recompute on the fresh data; the post-condition guard
then verifies `data_window_end` advanced.

The invalidated set (`_RECOVERY_DOWNSTREAM_STEPS`) is **every** step that carries portal data to the
model, in pipeline order: `load_raw_bigquery` → `materialize_model_bq` → `process_reviews`
(post-Sheets-exit; Sheet projection steps deleted 2026-06-15). If you ever clear markers by hand
to recover, clear **all** of these, not just the first/last.

This is **not** behind a feature flag — it's safe by construction: the trigger is precisely "a portal
produced fresh data *and* a downstream marker is already done" (a prior partial run; on a normal first
run the markers don't exist yet, so nothing is cleared), and the downstream re-run only upserts by
natural key, so it can never duplicate or corrupt rows. The worst case — a forced full re-scrape of an
already-complete date — merely recomputes idempotently.

### Raw-vs-model reconciliation (2026-06-09 fix)

`_recover_stale_downstream_markers` only fires when a portal scrape **succeeds this run**. A pure
retrigger (scrape SKIPped as "already covered") never triggered it, so a concurrent-execution race that
wrote `model_daily = $0` while the rollup had real sales would survive every retrigger, leaving Grafana
panels empty indefinitely.

`daily_refresh` now runs `_detect_and_clear_stale_model` on **every** execution (including pure
retriggers) **before Phase 2**. It queries `square_daily_rollup` vs `model_daily` over a 14-day
window; if any date has rollup gross_sales > $1 but model_daily = $0, it clears the model-recompute
markers (post-Sheets-exit: `materialize_model_bq` only) so Phase 2 re-runs `materialize_model_bq` (a full DELETE+reload that heals all dates in one pass).

After the model step, `_assert_model_matches_raw_rollup` re-queries; if drift persists it raises
`RuntimeError` → `failure_alert` Slack DM → non-zero exit. This converts silent "$0-inside-window" drift
into a loud same-night failure. Best-effort: BQ errors in either function log a breadcrumb and return
`[]` — the run is never blocked.

**Implementation note (2026-06-11 bugfix):** `_model_vs_rollup_drift` instantiates
`google.cloud.bigquery.Client()` directly using Application Default Credentials (ADC) rather than
`core.datastore.get_client()`. The latter is gated by the `BHAGA_DATASTORE=bigquery` env var, which
is only set for child subprocesses in the daily refresh, not the orchestrator process itself — so using
`get_client()` would silently return `None` and the reconciliation query would no-op every run.
The same parent-env pattern affected `_record_pipeline_run` until 2026-06-13 (see §14 Pipeline Health).

**Preferred recompute path (2026-06 hardening):** use `trigger_dated_refresh --recompute-only`.
This now automatically injects `BHAGA_FORCE_MODEL_RECOMPUTE=1`, which makes `daily_refresh` clear
the `_MODEL_RECOMPUTE_STEPS` markers via `state_adapter.clear_step` at startup — backend-agnostic
(works for both local and Firestore state). No manual Firestore incantation needed:

```bash
# Recompute 2026-06-19 (no scrape; markers cleared automatically via BHAGA_FORCE_MODEL_RECOMPUTE)
python3 scripts/trigger_dated_refresh.py --date 2026-06-19 --recompute-only
```

**Manual recovery** (only if `trigger_dated_refresh` is unavailable): clear model markers by hand:
```bash
BHAGA_STATE_BACKEND=firestore BHAGA_SECRETS_BACKEND=gcp python3 -c "
import sys, datetime; sys.path.insert(0,'.')
from skills.bhaga_config import state_adapter as sa
rd = datetime.date(2026, 6, 9)  # replace with affected date
for step in ('materialize_model_bq',):
    sa.clear_step(rd, step); print('cleared', step)"
```
Then retrigger the job for that date (or use `trigger_dated_refresh --recompute-only`).

### Recover a partial-failure date (e.g. the 2026-05-31 Square-launch crash)

Concrete runbook for "an OTP portal crashed on launch, downstream ran on stale data, `data_window_end`
is stuck and bonuses are held back":

1. **Confirm the state.** Read Firestore `runs/2026-05-31`: `square_transactions` will be **absent**
   (it failed) while `load_raw_bigquery` / `update_model_sheet` / `process_reviews` are **present** (they
   ran on stale data). Read the Model `config` tab — `data_window_end` will be stuck at `2026-05-30`.
2. **Announce the OTP (ADP only).** Square uses the REST API — no OTP needed. ADP will fire **one SMS**
   to the operator. Post in the BHAGA DM before triggering it (Operating rule / HL#8).
3. **Re-run the date as a Cloud Run job** (never a laptop). ADP skips its browser/OTP via the GCS
   cache if already done. The recovery is automatic — when the Square API and ADP succeed, the stale
   `load_raw_bigquery`/`update_model_sheet`/`process_reviews` markers are invalidated so they recompute:
   ```bash
   gcloud run jobs execute bhaga-daily-refresh \
     --region=us-central1 --update-env-vars REFRESH_DATE=2026-05-31
   ```
4. **Verify** (the rerun isn't done until verified): `data_window_end` advanced to `2026-05-31`, the
   master CSV gained the 5/31 Square rows, and the held-back review bonuses (24 on 5/31) released into
   `review_bonus_period`. Re-read the sheets and diff expected vs actual.

> This prod rerun happens **after this PR merges + the image redeploys** (the flag/marker behavior must
> be in the deployed image), with operator involvement for the OTP. It is not part of the PR's CI.

### Rebuild model/history from scratch

Reset `data_window_end` in the Model `config` tab back to `data_window_start`, then run the job for
the target date — the gap window recomputes the full span and re-derives every Model tab from the raw
sheets. (Raw sheets are the source; the model is always reproducible from them.)

### Review pipeline mechanics (debugging "did we miss a review?")

- From 2027 on, `review_bonus.py` takes reviews from Store Tasks and works unpaid periods out again from the current
  timecards ([`docs/google-reviews-source.md`](docs/google-reviews-source.md)). `review_bonus … refresh_failed` in the log means
  a run kept the numbers it had. See one store without writing: `--dry-run`.
- `process_reviews.py --rebuild` covers the periods before: it **rebuilds `review_bonus_period`** from stored reviews (the old gate that skipped the rebuild when no local `Earnings*.xlsx`
  was present was removed 2026-05-29, commit `4059604` — that file is never downloaded in the cloud).
- Dedupe / "held-back" logic keys off review identity + a high-water timestamp, so reruns don't
  double-count and late-arriving reviews still land on the next run.
- **First debugging step for a "missing review":** confirm you're reading the **primary** sheet IDs
  from `palmetto.json` (`google_sheets` block). The classic false alarm was a local verification
  script reading the **old deprecated** sheets while the cloud job wrote the **promoted** ones. The
  raw review tab (`bhaga_review_raw`) is the ground truth — check it before concluding anything is
  missing.

### Run a one-off backfill / maintenance script against prod

This is the canonical way to run something that isn't the nightly `daily_refresh` (a backfill, a
re-derive, a data fix) against **prod sheets** — without a laptop and without touching laptop files.

**Golden rule: cloud reads from the cloud.** Prod data = GCS `bhaga-scrape-cache`; secrets = Secret
Manager. Never populate a prod sheet from `extracted/downloads/` or laptop Keychain.
`backfill_item_lines_from_cache.py` defaults to GCS-only; use `--local-only` only in tests.

**Option A — run it as a Cloud Run job (preferred; fully in-cloud).** The image already contains all
code, the prod service account, GCS access, and Secret Manager wiring. Override the container command
on the existing job, execute, then revert the command:

```bash
JOB=bhaga-daily-refresh; REGION=us-central1
# Point the job at the one-off script (entrypoint default is daily_refresh)
gcloud run jobs update "$JOB" --region="$REGION" \
  --command=python3 \
  --args="-m,agents.bhaga.scripts.backfill_item_lines_from_cache,--store,palmetto"
gcloud run jobs execute "$JOB" --region="$REGION"   # watch logs (see §10)
# IMPORTANT: revert so the nightly schedule runs daily_refresh again
gcloud run jobs update "$JOB" --region="$REGION" \
  --command=python3 --args="-m,agents.bhaga.scripts.daily_refresh,--store,palmetto"
```

(The script must already be on `main` and deployed into the image — commit → push → deploy first, §9.)

**Option B — run from an ADC-authenticated shell (Cloud Shell or any machine with `gcloud`).** No
laptop Keychain, no laptop downloads; secrets resolve from Secret Manager:

```bash
export BHAGA_SECRETS_BACKEND=gcp                  # resolve creds from Secret Manager, not Keychain
gcloud auth application-default login             # one-time per environment
python3 -m agents.bhaga.scripts.backfill_item_lines_from_cache --store palmetto
python3 -m agents.bhaga.scripts.update_model_sheet --store palmetto --item-operations-only --all-item-operations
```

**Then verify (don't assume).** Re-read the affected sheet/tab and the script's
`first_date_covered`/`last_date_covered` (or row counts) against what you expected. For model tabs,
spot-check a known date against the raw sheet. A backfill isn't done until it's verified.

### Add a column or a new derived tab

See `agents/bhaga/scripts/README.md` § Extending the model (Recipe A: add a column; Recipe B: new
tab from raw; **Recipe C**: capture a new field source→raw; **Recipe D**: a high-volume tab that
upserts incrementally instead of clear-and-write, like `item_operations`). Schema-backed tabs
auto-migrate **additive** header changes; reordering/removing does not.

### Tip exemptions (training / meeting windows)

Tip-pool exclusions reduce tip-eligible hours (labor% unaffected). Permanent / through-date sources
still use `/bhaga-cloud exclude set`. Per-shift and partial-window exemptions live in
`bhaga.training_shifts` (`exempt_start`/`exempt_end` nullable HH:MM; both NULL = whole day).

**Preferred (open pay period):** Operator Console → **Payroll → Detail → Tip Exemptions**.
Edit drafts on the shifts table and/or add orphan windows, then **Update** once. The console MERGEs
BQ and triggers `bhaga-daily-refresh` **recompute-only** for each touched date
(`BHAGA_FORCE_MODEL_RECOMPUTE=1`). Historical / closed periods are view-only.

**IAM:** the operator-console Cloud Run runtime SA needs `roles/run.developer` on the
`bhaga-daily-refresh` job so Update can invoke recompute (same project as console deploy).

**Slack (whole-day only):** `/bhaga-cloud training set "Last, First" YYYY-MM-DD [note]` /
`training rm …`. For an immediate rebuild without the console: `/bhaga-cloud refresh YYYY-MM-DD`.

Verify in Grafana / console: exempted tip hours drop (or go to $0 for whole-day) and the daily
pool total is conserved.

**Admin punches (Issue #343):** add a **separate ADP punch** for the admin time with a note
containing `admin` (any case, anywhere — ADP prefixes the editor's name). That punch is paid but
earns no tips. The nightly reloads the open period's Timecard and rewrites every day from the open
pay-period start, so a note added days later lands on the next nightly; for an immediate rebuild use
`/bhaga-cloud refresh YYYY-MM-DD`. Keywords: `/bhaga-cloud config set tip_exempt_punch_note_keywords
"admin;inventory"` (`;`-separated); set `""` to disable. Confirm in Cloud Run logs:
`BREADCRUMB tip_exempt_punch employee=… date=… windows=…`.

### Set an effective-dated hourly rate (raise / demotion)

Shifts are paid at the rate in effect on their date (`vw_wage_rate_effective`). A raise entered in
ADP normally records itself: the nightly pay_info scrape dates it by ADP's "Added on" (current or
previous pay period only, else the current period start). To set or correct it explicitly (runtime,
no deploy), from an ADC surface:

```bash
python3 -m skills.adp_run_automation.wage_rate_history set \
  --employee "Johnson, Dolce" --effective 2026-09-21 --rate 18.00 --dry-run   # then without --dry-run
python3 -m skills.adp_run_automation.wage_rate_history show --employee "Johnson, Dolce"
```

Then recompute each affected date (`python3 scripts/trigger_dated_refresh.py --date D
--force-recompute`) so model tables pick it up; the payroll and live labor views read the history
directly.

### Run the sandbox e2e (prod-like, zero-OTP) — opt-in

> **Policy change (2026-06-09):** `Sandbox e2e` is **no longer a required CI gate on every PR**.
> It runs only when the `run-sandbox-e2e` label is added to a PR or via manual `workflow_dispatch`.
> Use it when a plan specifically calls for it, or for changes touching the core model pipeline.
> `Sandbox e2e` has been removed from the "Protect Master" ruleset required checks.

`agents/bhaga/scripts/sandbox_e2e.py` is the prod-like end-to-end that proves a change without
touching the production workbooks and **without ever calling Square / ADP / Google Reviews or
triggering an OTP**. It **leases a slot** from a pre-created sheet pool (see below), clears +
re-seeds it, seeds the sandbox raw sheets, builds the sandbox model, asserts the model tabs are
populated, prints evidence, then releases the slot.

**Two seeding sources (`--source`):**

- `prod-raw` (**the per-PR default when opted in**): reads the **PROD** raw Square+ADP sheets directly
  (read-prod is sanctioned; reads use the prod sid, never the staging override) and writes the
  windowed rows into the **sandbox** raw sheets (writes are staging-resolved, so the production-sheet
  guard makes a prod write impossible). Pair with `--period last-closed` to cover the most-recent
  **closed** pay period (the boundaries come from the store profile anchor —
  `most_recent_closed_period`, identical to `discover_periods`). A closed period is always complete,
  so the verify is **stricter**: the period-grain tabs (`labor_period`, `period_summary`,
  `tip_alloc_period`) MUST populate and the **tip pool is checked for per-day conservation**
  (`assert_tip_pool_conserved` — allocations sum to that day's pool, cent-exact). It also
  **mirrors the human-owned prod `training_shifts` overlay** into the sandbox model
  (`seed_sandbox_training_shifts_from_prod`, read-prod/write-sandbox) and **verifies the
  exemptions actually bite** (`assert_exemptions_applied`): every worked training shift is
  dropped from `tip_alloc_daily`, the day's pool redistributes to the remaining staff, a
  whole-period-exempt employee earns $0 over the period while a partially-exempt employee keeps
  their non-exempt earnings (with the exempt-day hours removed from the denominator), and the
  period total conserves. So a future PR that breaks the overlay fails the gate, not just one
  that breaks conservation.
- `gcs-replay` (local/legacy): replays the GCS scrape cache (read-only), re-parses it via
  `backfill_from_downloads`, and uses the lenient small-window verify. Use with `--auto-window` for a
  fast local smoke.

**Why a pool (not create-per-PR):** the Cloud Run service account can *edit* sheets shared with it
but cannot *create* Drive files on a consumer Google account. The operator creates the pool once as
a real user; CI only clears/writes/releases.

**One-time pool setup (operator, user creds — not the SA):**

```bash
# Creates 3 slots × 4 workbooks in Drive, shares each with the SA, writes sandbox_pool.json
python3 -m agents.bhaga.scripts.sandbox_provision --store palmetto --action create-pool --slots 3
git add agents/bhaga/scripts/sandbox_pool.json && git commit -m "chore: register sandbox sheet pool"
```

Slot selection in CI: Firestore transaction leases a free slot (up to 3 concurrent PRs). Locally,
`pr_number % num_slots` is used (single-caller).

It runs automatically on every PR via `.github/workflows/sandbox-e2e.yml` (and
`sandbox-teardown.yml` releases the lease on PR close). The workflow also has a **fast no-op on
`push` to `main`** so the job name **Sandbox e2e** appears in GitHub branch-protection settings
(full e2e still runs only on `pull_request` when `SANDBOX_E2E_ENABLED=true`). See
`CONTRIBUTING.md` § Enabling enforcement.

**Cost ledger lives in BigQuery (jarvis_dev), not in git:** the per-PR cost ledger is stored in
`jarvis-bhaga-prod.jarvis_dev` (tables `pr_cost_pr`, `pr_cost_build_session`, `pr_cost_review_run`,
view `vw_pr_cost`). There are no committed `PR-*.json` files or `report.html` in the repo.
Each save replaces a PR's child rows using batched DML inserts; streaming inserts would block
the next save's `DELETE`. See `docs/contributing/cost.md`.

- **Pre-merge:** record build cost locally (`pr_cost_ledger.py capture-build` or `record-build`).
  A self-hosted worker whose Cursor usage API returns 0 tokens gets a flagged-approximate
  benchmark row from `cloud_agent.py record-cost` instead of failing the gate on $0.
  then `validate --pr <n> --require-build`. The pre-commit hook (`bash scripts/install-git-hooks.sh`
  once per clone) captures review cost into BQ on each commit (no `git add`, no staged files).
  The same install's pre-push hook runs `verify.py --full` after unsetting `GIT_DIR`, so
  handoff tests' temporary repos are not this checkout.
- **Post-merge:** `pr-cost-finalize.yml` writes `merged_at` + final review cost to BQ via WIF.
- **Dashboard:** https://steadyangelfish2985.grafana.net/d/jarvis-dev-cost-v1/jarvis-development
  ("Jarvis Development" folder, uid `jarvis-dev-cost-v1`). Deploy/update:
  `python3 grafana/jarvis_dev/deploy.py`. Verify BQ panels: `python3 grafana/jarvis_dev/verify_panels.py`.
  Dashboard has three rows: **Development cost**, **Deploys & releases**, **Runtime & free tier**.
- **Datasources:** "BHAGA BigQuery" (uid bound at deploy time); "Jarvis GCP Monitoring" (Stackdriver,
  uid `cfovr14odnpxca`) — `grafana-bq-reader` SA needs `roles/monitoring.viewer` (granted 2026-06-12).
- **Deploy events:** every `deploy.yml` run records a row to `jarvis_dev.deploys` and posts a Grafana
  annotation. Script: `python3 scripts/deploy_events.py record --agent bhaga --unit orchestrator ...`.
- **WIF SA:** `bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com` — has
  `roles/bigquery.dataEditor` + `roles/bigquery.jobUser` on `jarvis-bhaga-prod`.
- **Backfill/migration:** `pr_cost_ledger.py migrate-json-to-bq` (one-shot, already run for PRs 12-47).

Run it manually with ADC + palmetto OAuth:

```bash
gcloud auth application-default login   # aditya.2ky@gmail.com — prod read + GCS read
# what CI runs: read prod raw for the last closed pay period, verify in sandbox:
python3 -m agents.bhaga.scripts.sandbox_e2e --pr-number 0 --source prod-raw --period last-closed

# legacy GCS-replay smoke (auto-select the most recent cached window):
python3 -m agents.bhaga.scripts.sandbox_e2e --pr-number 0 --auto-window --max-days 2

# keep the leased slot uncleared after the run (debugging):
python3 -m agents.bhaga.scripts.sandbox_e2e --pr-number 0 --auto-window --keep
```

**Enabling it in CI (one-time, operator):**
1. Set the repo **variable** `SANDBOX_E2E_ENABLED=true`.
2. Enable **Google Drive API** on project `jarvis-bhaga-prod` (Sheets API alone is not enough for
   pool folder lookup). The SA needs **Sheets read/write** on the pre-shared pool sheets and **GCS
   read** on `bhaga-scrape-cache` — not Drive create/delete.
3. Workflows reuse `WIF_PROVIDER` / `WIF_SERVICE_ACCOUNT`. CI sets `BHAGA_STATE_BACKEND=firestore`
   for slot leasing.
4. Optional: `SANDBOX_E2E_MAX_DAYS` (default `2`) bounds the replay window for cost.

> The PR that *introduces* this infrastructure can't run the live e2e on itself (the workflow is dormant
> until `SANDBOX_E2E_ENABLED=true`). The **first feature PR that lands after you flip the flag** is the
> real live-validation of the sandbox harness — link its evidence comment back to the bootstrap PR.

> Reviews are intentionally **out of scope** for the per-PR e2e (they need a live call). The
> e2e proves the sales / labor / tip / model core. Item-level operations are picked up automatically if
> `backfill_item_lines_from_cache` lands on main.

### Run a LIVE sandbox run (real scrape + OTP, unmerged PR code)

The replay e2e above can't exercise a live browser, so it can't reproduce or prove a fix for
**selector drift** (e.g. the 2026-05-31 item-sales "date picker not found" incident). For that, use
`agents/bhaga/scripts/sandbox_live_run.py` via **`.github/workflows/sandbox-live-run.yml`**
(`workflow_dispatch`). It builds the current ref's orchestrator image, deploys it to the
**`bhaga-sandbox-refresh`** Cloud Run job, and runs the **real** Square/ADP pipeline for a chosen
`REFRESH_DATE`.

**Sandbox isolation is enforced (read prod, never write prod).** The job runs with
`BHAGA_SHEET_MODE=staging` (leased pool slot), `BHAGA_GCS_CACHE_WRITE_BUCKET=bhaga-scrape-cache-sandbox`
(reads still come from the prod cache), `BHAGA_BQ_DATASET=bhaga_sandbox` (BQ writes divert to the
isolated dataset — never prod `bhaga`), and `BHAGA_FIRESTORE_COLLECTION=sandbox_runs`. The script runs
an **isolation pre-flight** (`assert_sandbox_isolation`) that fails *before* any deploy/execute if an
override is missing or points at a prod source — backstopped by the runtime guards in
`config_loader`, `gcs_cache`, `datastore` (BQ), and `state_adapter`.

**Scrape-from-source backfill (`--fresh-scrape`).** A windowed backfill that must populate
`bhaga_sandbox` from the **actual upstream portals** (not prod GCS cache, not Sheets) passes
`--fresh-scrape`, which also points the cache READ bucket at the empty sandbox bucket so no cached
scrape file can shortcut the browser. Create the dataset + tables first with
`BHAGA_DATASTORE=bigquery BHAGA_BQ_DATASET=bhaga_sandbox python3 -c "from core import datastore; datastore.ensure_schema()"`.

**OTP routing.** The run uses the **same prod BHAGA cloud Slack bot**, but the prompt is **labeled**
`:test_tube: *[SANDBOX · PR#… …]*` (via `BHAGA_RUN_ENV`/`BHAGA_RUN_LABEL`) and its pending-OTP
checkpoint (in `sandbox_runs`) carries routing metadata (`env`, `run_label`, `target_job`). The
webhook scans `sandbox_runs` **first** (sandbox precedence), so the operator's READY/code reply
resumes the **sandbox** job — never the nightly — even if a prod run is awaiting OTP at the same time.

Runs are organized as a **named scenario suite** (`agents/bhaga/scripts/sandbox_scenarios.py`,
e.g. `item-sales-live`, `full-live`) so you control **what** runs and **when**, with three selectors:

```bash
# 1. Committed config (works PRE-MERGE): list scenarios in .github/sandbox-live.yml
#    and add the `sandbox-live` label to the PR. Each runs the live pipeline and
#    posts evidence as a PR comment. The label is a SINGLE-SHOT trigger — the
#    workflow's `delabel` job removes it automatically after every run (see below).
#    Empty .github/sandbox-live.yml back to `scenarios: []` before merge.
#
# 2. PR comment (works once this workflow is on main): control a one-shot run —
#    /sandbox run item-sales-live date=2026-05-31
#
# 3. Manual dispatch (post-merge):
gh workflow run sandbox-live-run.yml \
  -f scenario=item-sales-live -f date=2026-05-31 -f pr_number=<PR#>
```

**The `sandbox-live` label is mechanically single-shot.** The convention is
"add the label only to gather new evidence, remove it straight after" — this is
enforced by code, not memory. `sandbox-live-run.yml` has a `delabel` job
(`needs: [resolve, live]`, `if: always() && github.event_name == 'pull_request'`)
that removes the `sandbox-live` label after **every** PR-triggered run — pass,
fail, or no-run. So the label is gone by the time the run finishes; re-add it to
trigger fresh evidence. The committed `.github/sandbox-live.yml` scenario list is
the separate "what runs" knob — empty it (`scenarios: []`) before merge.

Forks are refused (secrets never exposed) and comment commands require an
OWNER/COLLABORATOR/MEMBER author. Add a scenario by extending
`sandbox_scenarios.SCENARIOS`. A scenario may declare **`skip`** (pipeline steps to omit so the run is
focused — e.g. `item-sales-live` skips `adp,reviews,model` to exercise **only** the Square download that
broke; threaded as `--skip` → `BHAGA_SKIP_<STEP>` env, read by `daily_refresh.main`) and **`verify`** (a
post-run gate; `item_sales` asserts `<date>/square/items-*.csv` exists with >0 data rows, so a "green"
run truly means the deliverable landed — it fails the run even if the job exited 0 because login broke
before item-sales). The verdict is shown in the auto-posted PR evidence comment.

**Gate-only infra scenario: `otp-reprompt`.** Proves infra-layer changes (OTP gate, Firestore
checkpoint, Cloud Run env injection) on the **real stack** without a live scrape — cheap, no operator
OTP reply needed, the job exits `EXIT_PENDING`. Pattern and knobs:

| Knob | What it does |
|---|---|
| `otp_force_request: True` | Sets `BHAGA_OTP_REQUIRE_READY=1` and `BHAGA_OTP_FORCE_REQUEST=1` in the Cloud Run job env; drops `BHAGA_OTP_ASSUME_READY` so `otp_gate.evaluate` exercises the real READY checkpoint path (rollback mode) |
| `seed_stale_otp_hours: 72` | Before the job runs, seeds a stale `pending_otp` checkpoint (72h old) in `sandbox_runs` so the job finds an unanswered marker |
| `verify: otp_reprompt` | After the job exits, reads `sandbox_runs` and asserts `requested_at` advanced past the seeded value (proves re-prompt fired) and `ready_received=False` |

The `otp-reprompt` scenario requires `BHAGA_OTP_REQUIRE_READY=1` to exercise the READY checkpoint
path (the default inline-autostart mode would skip checkpointing and proceed directly).
The run posts **one** `[SANDBOX]` Slack READY ping — part of the proof; ignore it (no reply needed).
Use this pattern as the prototype for any PR whose key logic fires at the Firestore / OTP gate / Cloud
Run env layer (unit tests can only mock those). Adapt: change `skip` to keep only the steps that
reach your gate, add a seed function for your precondition, add a `verify` gate that reads Firestore
or BQ state after the run.

**Proving webhook slash-command changes end-to-end — direct sandbox trigger.**

The webhook exposes a direct, auth'd entry point that bypasses the Slack HMAC signature check so
the agent (or any bearer-token holder) can trigger the sandbox job without a human typing a Slack
slash command or running `gcloud` on a laptop:

```
POST https://bhaga-webhook-4yl5izovxq-uc.a.run.app/slack/commands
X-Sandbox-Trigger: <SANDBOX_TRIGGER_TOKEN>
Content-Type: application/x-www-form-urlencoded

text=refresh 2026-06-23,2026-06-24&user_name=agent
```

**What the bypass does (invariants):**
- Always routes to `bhaga-sandbox-refresh` (never `bhaga-daily-refresh` / prod).
- BQ coverage probe reads `bhaga_sandbox.square_daily_rollup` (empty for new dates → full live
  scrape + OTP). Module-global `_BQ_DATASET` is never mutated.
- Ack text is prefixed with `:test_tube: [SANDBOX]` so sandbox and prod acks are unambiguous.
- OTP: the sandbox job runs with `BHAGA_OTP_ASSUME_READY=1`, so full+OTP dates service ADP
  inline (no Slack OTP prompt to reply to). See the OTP note below.

**Security rationale:** sandbox targets are fully isolated (separate Cloud Run job, BQ dataset,
Firestore collection, GCS bucket); a request on this bypass path can never touch prod data or prod
runs. Auth is relaxed accordingly. Prod slash commands still require a valid Slack HMAC signature.
Fail-closed: if `SANDBOX_TRIGGER_TOKEN` env var is empty, no bypass is possible.

**Provisioning (one-time, ADC — no `gcloud` CLI required):**

The token is provisioned by `scripts/provision_sandbox_token.py`, which uses the Python
`google-cloud-secret-manager` + `google-cloud-run` libraries with Application Default
Credentials. It works from any machine with ADC (laptop or CI); no `gcloud` binary needed.

```bash
# Dry-run first — prints the intended secret + env mutation, no changes:
python3 scripts/provision_sandbox_token.py --dry-run

# Provision (idempotent — creates the secret, adds a random token version, mounts it
# as SANDBOX_TRIGGER_TOKEN on bhaga-webhook, waits for the new revision to be ACTIVE):
python3 scripts/provision_sandbox_token.py

# Rotate the token (generates a new version; "latest" is re-pinned automatically,
# so the webhook picks it up on the next request with no redeploy):
python3 scripts/provision_sandbox_token.py --rotate

# Non-default targets (defaults: project=jarvis-bhaga-prod, region=us-central1,
# service=bhaga-webhook, secret-name=sandbox-trigger-token, env-var=SANDBOX_TRIGGER_TOKEN):
python3 scripts/provision_sandbox_token.py --project <p> --service <svc> --secret-name <s>
```

The script preserves all other env vars and secret mounts on the webhook; it only
adds/replaces the `SANDBOX_TRIGGER_TOKEN` entry. The token value is never printed.

**Mount survival across deploys:** `deploy.yml` uses
`gcloud run services update --image ...`, which preserves existing secret mounts — so
routine image-only deploys do NOT require re-running the provisioning script. Re-run it
only when the service is recreated from scratch (e.g. `gcloud run services delete` +
recreate), or to rotate the token.

**Evidence harness — two modes:**

*Mode 1 — direct HTTP (post-merge, exercises the deployed bypass end-to-end):*
```python
import urllib.request, urllib.parse
from google.cloud import secretmanager
sm = secretmanager.SecretManagerServiceClient()
resp = sm.access_secret_version(
    name="projects/jarvis-bhaga-prod/secrets/sandbox-trigger-token/versions/latest")
token = resp.payload.data.decode()
url = "https://bhaga-webhook-4yl5izovxq-uc.a.run.app/slack/commands"
body = urllib.parse.urlencode({"text": "refresh 2026-06-23,2026-06-24", "user_name": "agent"}).encode()
req = urllib.request.Request(url, data=body, headers={
    "Content-Type": "application/x-www-form-urlencoded",
    "X-Sandbox-Trigger": token,
})
print(urllib.request.urlopen(req).read().decode())
# Expect: {"text": ":test_tube: [SANDBOX] Refresh triggered: 2026-06-23 (recompute), 2026-06-24 (full+OTP)..."}
```

*Mode 2 — in-process driver (pre-merge, exercises the PR-branch handler code directly
without needing the merged image deployed):*
```bash
# Imports handler in-process, calls _handle_slash_command(sandbox=True), triggers the
# real bhaga-sandbox-refresh job via run_v2, polls executions to terminal, verifies
# BQ rows + Firestore. All via ADC — no gcloud/bq CLI needed.
GCP_PROJECT=jarvis-bhaga-prod python3 cloud/webhook/sandbox_refresh_driver.py \
    --dates 2026-06-23,2026-06-24 --wait-minutes 30
```

The driver prints a markdown evidence table (per date: execution state, BQ row count,
Firestore status). Exit 0 = all dates PASS.

**OTP note:** the sandbox job runs with `BHAGA_OTP_ASSUME_READY=1`, so full+OTP dates
service ADP inline via the `otps` collection and do **not** post a Slack OTP prompt for
the operator to reply to. (Prod runs use the real OTP handshake.) If a sandbox execution
appears stuck at the ADP step, check `BHAGA_OTP_ASSUME_READY` on the job rather than
waiting for a Slack prompt.

**Square uses OAuth REST API — no browser, no OTP.** As of 2026-06-23, Square transactions, item
sales, and KDS data are ingested directly via the Square REST API (OAuth 2.0) through
`skills/square_api/ingest.py` and `skills/square_api/kds_reporting.py`. The browser-based
Playwright scraper, magic-link 2FA flow, trusted-device session management, and Square OTP path
are fully removed. The only OTP portal that still fires a live SMS is **ADP**.

**Square OAuth token refresh.** The `square_palmetto_oauth` secret in GCP Secret Manager holds
`{"access_token": "…", "refresh_token": "…", "expires_at": "…"}`. The `skills/square_api/auth.py`
module auto-refreshes the access token when it approaches expiry and writes the updated token back
to the secret. If the refresh token ever expires (Square tokens are long-lived; expiry means the
OAuth app was disconnected), re-authorize via the Square Developer Console and update the secret:
```bash
gcloud secrets versions add square_palmetto_oauth --data-file=- --project jarvis-bhaga-prod
# Paste the new JSON token blob on stdin, then Ctrl-D
```

**ADP login URL changed — bare runpayroll.adp.com retired (2026-06-28 root cause).**
ADP retired the bare `https://runpayroll.adp.com` entry point; it now **server-redirects to
`https://sorry.adp.com/sorry/`** (verify with `curl -sIL https://runpayroll.adp.com` — it's a
plain redirect, not an IP block; the same redirect happens from any network). This broke the
2026-06-28 nightly at the `adp` step. **Fix:** `LOGIN_URL` now points at
`https://runpayroll.adp.com/enrollment.aspx`, which routes through ADP's federation redirector
to the live sign-in SPA (`online.adp.com/signin/v1/?APPID=RUN&productId=…`) with the correct,
ADP-supplied `productId`. Set in `skills/adp_run_automation/runner.py`,
`compensation_backend.py`, `shift_backend.py`, and the two selector JSONs. If ADP changes the
entry point again, re-derive it by opening `runpayroll.adp.com/enrollment.aspx` in a browser and
confirming the **User ID** box renders.

**ADP sorry.adp.com throttle resilience (2026-06-28 safety net).** As a complement to the URL
fix, if any future `goto` still lands on `sorry.adp.com`, the runner (`_wait_for_login_form`)
detects it via `sorry.adp.com in page.url` and issues a fresh `page.goto(LOGIN_URL)` — **never**
`page.reload()` (which would stay on the sorry URL) — with exponential backoff (base 3 s). If the
throttle persists across all attempts, `AdpLoginThrottled` is raised (from
`agents/bhaga/scripts/otp_gate.py`); `daily_refresh` treats it as a **graceful ADP skip**
(Slack alert via `info_ping`, `source_pulls.status = skipped_adp_throttle`, exit 0) — the
same pattern as an OTP-wait timeout. The next nightly or `Retry-Dates` rerun re-attempts.
A date where ADP was skipped has Square in BQ but missing `adp_shifts` → `trigger_dated_refresh.py`
correctly selects **full scrape** (not recompute-only) on a `Retry-Dates` rerun.

**ADP signs in but shows an error page (2026-10-06).** ADP can accept the login (even the SMS
code) and then land on `ngapps.adp.com/apps/run/errorPage` ("We can't find the page") or
`hpayroll.adp.com/.../notauthenticated.aspx`. Every rerun of 2026-10-05 hit this. The cause was the
browser, not a second sign-in (Issue #372, below). `_confirm_dashboard` (end of `_ensure_logged_in`) reopens
`runpayrollmain.adp.com/@<adp_run.tenant_uuid>/v2/` once (ADP may land on
`runpayrollmain2` — `POST_LOGIN_URL_RE` / `is_adp_run_dashboard_url` accept both). If ADP still
won't show the dashboard, it raises one error with screenshots instead of saving the error page as
the session and timing out on every step. Grep `BREADCRUMB adp_off_dashboard` (followed by
`step=dashboard-recovered` when the reopen worked). A 2026-11-06 Sync ADP false-authfail
(`bhaga-daily-refresh-8trf8`) was waiting only for `runpayrollmain` while already on
`runpayrollmain2/.../v2/` — fixed by accepting the digit-suffixed host without trusting arbitrary
ADP URLs. It failed every run from Nov 6 10:52 AM CT (Issue #504). Every "reopen the dashboard"
(`_confirm_dashboard`, `_click_tempus_anchor`) goes through `run_dashboard_url`, which stays on the
`runpayrollmainN` host the session is already on (falls back to `runpayrollmain` off a RUN host).

**The cloud image pins Chrome (Issue #372, 2026-10-06).** The image used to take whatever Chrome
was current at build time. The 19:08Z build on 2026-10-06 moved it from 154.0.8037.97 to
155.0.8059.39, and from then on ADP's bot defense ended every cloud session within a minute of
login, or refused it with "Application Error. Please try again later" after the User ID step.
Every run on 154 had worked. The `Dockerfile` now installs `google-chrome-stable` at
`ARG CHROME_VERSION`, prints `Google Chrome <version>` in the build log, and
`test_cloud_image_pins_the_chrome_version` fails if the pin is removed. To move to a newer
Chrome: bump `CHROME_VERSION`, deploy, then run
`python3 scripts/trigger_dated_refresh.py --date <yesterday> --force-scrape` and confirm
`v2-shell-ready` (and `schedule OK`). If the session dies, revert the bump.

**ADP blank SPA after Timecard → Earnings (2026-11-24).** After a successful Timecard scrape the
bundle returns to the dashboard URL for Earnings. ADP can keep a valid `runpayrollmainN/.../v2/`
URL while the chrome never paints (white page; `Reports-btn` never mounts) — Slack that night:
`adp_earnings: TimeoutError: … waiting for locator("[data-test-id=\"Reports-btn\"]")`, evidence
`adp-bundle-earnings-fail-*.png` is blank. `_goto_v2_dashboard` now waits for a nav landmark
(Reports/Time/People/Taxes) and reloads on a blank shell before Earnings / Schedule / Timecard
gaps. Grep `v2-shell-blank` / `v2-shell-ready`. A `Retry-Dates` of a night that already has
`adp_shifts` is recompute-only — re-scrape Earnings with
`python3 scripts/trigger_dated_refresh.py --date YYYY-MM-DD --force-scrape`.

**ADP Timecard pay-period selection (2026-07-17).** Nightly mode must select the **single**
pay period that contains `target_date` — not Select All. The runner enumerates Pay Period
dropdown options in Python (Playwright `name=` filters miss ADP's custom accessible names),
matches an embedded date range (`YYYY-MM-DD - YYYY-MM-DD` as live ADP exposes, or
`M/D/YYYY - M/D/YYYY`), then falls back to store-profile biweekly
bounds (`adp_run.pay_periods_anchor_end_date`), then a "Current Pay Period" label (including
date-suffixed forms), and only then Select All. Select All of full history can exceed a 60s
download wait (Slack `failure_alert` on 2026-07-15/16); the Timecard export timeout is 180s
as a safety net. If punches/shifts are missing for dates, add
`Retry-Dates: YYYY-MM-DD[, …]` to the fix PR so deploy full-scrapes the gap.
If Timecard **Select All** (or a closed period) loads with **zero** `adp_shifts` rows for
`refresh_date`, `clear_adp_reports_if_shifts_missing` **clears** Firestore `adp_reports`
(`BREADCRUMB adp_shifts_missing_refresh_date`) so the next run retries ADP instead of skipping. Operator Console Labor overlays Team Schedule
on past days only when that date has no punches. **Sync ADP** (Labor + Payroll; Issue #337 replaced the
separate Sync clocked hours / Sync scheduled shifts buttons) re-scrapes everything in one login:
`BHAGA_ADP_SYNC_ALL=1` → `download_adp_bundle(include_earnings=True, include_extras=True)` — Timecard,
Team Schedule (shifts, open shifts, unavailability), Earnings and Hours, Payroll Liability and pay_info
rates — for yesterday, a past coverage chip, or a closed pay-period end. It never builds a payroll
draft. Same OTP path as nightly. The console also sets `BHAGA_ADP_TIMECARD_ONLY=1`, so an image
without `BHAGA_ADP_SYNC_ALL` support falls back to the older Timecard + Schedule sync. A failed
Schedule / Earnings / pay_info scrape only logs a WARN and skips loading that source (a stale file is
never reloaded); a Timecard failure fails the sync.

**ADP open shifts (Issue #342).** The Team Schedule's first row, "Open Shifts N Shifts, HH:MM HRS",
holds unassigned slots; the grid shows only a per-day count, so `runner._scrape_open_shifts` clicks
each `.open-shift-count` cell, reads the `sdf-focus-pane` ("Open Shifts on Saturday, Oct 03": one
`sdf-quick-stat` per slot — time range + paid hours), and clicks **Back**. Read-only: it never
touches Create / Claim / Publish. Rows land in `bhaga.adp_open_shifts` (migration 073; one row per
`(date, slot_index)`), purged per scraped `week_start` so a slot filled in ADP disappears on the next
scrape; a week whose extract failed (`open_shifts_error` in the Schedule JSON) keeps its old rows.
ADP footer totals exclude open shifts, so they never double-count `adp_scheduled_daily`. Refreshed by
the nightly (bundle) and **Sync ADP**. Load failures surface as
an isolated `adp_schedule` PARTIAL (`BREADCRUMB raw_load_failed source=adp_schedule`). Reconcile
warnings (`adp_open_shifts reconcile week_start=…`) mean the parsed slots disagree with the row label.
**An older ADP read never replaces a newer one:** before loading, each scraped week's `scraped_at_utc`
is compared with the newest one `adp_scheduled_daily` holds for it, and a week BQ read more recently is
left alone in every schedule table (`BREADCRUMB adp_schedule_superseded … weeks=…`). Two jobs can
overlap: on 2026-11-03 a Sync ADP that read ADP at 04:44 UTC, mid-Apply, loaded at 04:53 over the
Apply's 04:51 re-read and erased Nov 16–29's new shifts from the console until the next sync.
Check: `bq query 'SELECT * FROM bhaga.adp_open_shifts ORDER BY date, slot_index'`.

**ADP unavailability + scheduling rules (Issue #337).** Every Team Schedule scrape (nightly bundle and
**Sync ADP**) also opens **Pending requests → Unavailability**, reads each request (name, date, time
range, weekly repeat, "expires"), clicks **Back** and Escape — read-only, it never clicks Approve or
Reject. Approved blocks come from the grid cells. Rows land in `bhaga.adp_unavailability` (migration
077; pending rows are replaced whenever the requests read succeeds, approved rows per scraped week) and
the per-type pending counts in `bhaga.adp_schedule_requests`. A request that is never approved expires in
ADP and never reaches the schedule; the Labor page's **Availability in ADP** card flags anything expiring
within 48h and any scheduled shift that overlaps an entry. The shift draft treats pending and approved
entries alike. Scheduling rules (staff hour targets / shift caps / last working day, day & time headcounts) are stored per
store in `bhaga.labor_schedule_rules` (migration 076): every **Save rules** appends `version+1`, the
newest version is live, older versions stay as history (the panel's **History** list can restore one).
A save based on a stale version is refused. Check:
`bq query 'SELECT store, version, created_by, created_at, note FROM bhaga.labor_schedule_rules ORDER BY version DESC'`.
The rules also carry **Staffing basics** (versioned the same way; versions saved before them load the
defaults and are labeled "before staffing basics"): orders one person handles per hour (default 4),
minimum people while staffed (1), staffed hours and the
shortest draft shift (4.5 h — ADP's shortest regular shift). **Staffed hours come from Square** (2026-11-23):
each weekday's window is the store's Square location `business_hours` minus **In before open** and plus
**Stay after close** (`staffing.prepMin` / `closeoutMin`, default 30 min each; a day Square lists no hours
for is closed and drafts nothing). The Labor page reads Square live (cached 1 h per console instance); every
nightly `bhaga-daily-refresh` copies the hours into `<dataset>.square_location_hours` (migration 099,
`[store_hours]` log line, never fatal) — the page falls back to the newest copy with an amber note when
Square can't be reached, and calls out a change (live vs last night, or between copies) for 14 days. The
fixed `openMin`/`closeMin` (6:30 AM–8:30 PM) apply only when neither is available. Check:
`bq query 'SELECT * FROM bhaga_houston.square_location_hours ORDER BY as_of_date DESC, day_of_week LIMIT 14'`.
**Holiday and future hours** (`staffing.hoursChanges`, Issue #662): Square's API gives one set of weekly hours and no
dates, so a holiday edited there would change that weekday in every later week. Scheduling rules › *Holiday and future
hours* holds hours for given dates on top of Square: a holiday (one day or a range, or closed), or new regular hours from
a date with no end. The shortest stretch wins, then the later start. Every per-day calculation goes through
`staffedOn` / `openHoursOn` (`schedule-inputs.ts`); the day's Coverage heading shows the hours when a row applies. It
never writes to Square: an open-ended row says when Square still differs, and when it has caught up and the row can go.
Shift sets match on the changed hours too, so a day with hours no set covers uses the closest set.
The **Needed** line is
⌈median orders for that weekday + hour over the last 8 weeks ÷ orders per person⌉, never below the
minimum, then day & time rules replace it in their window (e.g. closing duties: 2 people 7:30–8:30 PM).
The weekly hours goal is a ceiling for order-driven draft shifts, not a target. Drafts start tomorrow.
**Guardrails (Issue #512, all off in versions saved before them):** *Two on the floor unless it's quiet*
(`staffing.soloMaxOrders` / `soloMinMin`) makes the minimum two people except in hours whose typical
orders are at most N, and never leaves anyone alone for less than the set minutes (default 60) — this
floor is always drafted. *Cap labor at a share of forecast sales* (`staffing.laborCapPct`) replaces the
weekly hours goal as the ceiling on order-driven shifts: cap hours = cap % × next week's forecast net
sales ÷ labor $ per paid hour (last 4 weeks, `vw_labor_daily_live`); when the floor alone is over it the
draft still schedules the floor and says so. *Follow recent weeks* (`staffing.trendWeights`, e.g.
40/30/20/10 newest first) scales the 8-week hourly pattern and the sales forecast by the weighted recent
orders-per-open-day ÷ the 8-week average (closed days ignored); the factor shows in the Staffing-basics
hint and the **Needed** tooltip. Weeks already saved to ADP are never re-drafted.
**Weekly cap mode:** Scheduling rules › Weekly cap has *No cap / % of sales / Fixed hours*. *Fixed hours* (`staffing.capHoursWeek`) is an absolute weekly paid-hours cap for a store with no sales history (Houston, week one); *% of sales* wins when both are set and forecastable. Switching clears the other. The old Labor-page header "Hours goal" control is gone (the goal is still edited on the Home scorecard and remains the fallback ceiling).
**Fixed shifts:** Scheduling rules › Shift times › *Fixed shifts* (`staffing.shiftTimes = "fixed"`) drafts the same
shifts every day from `staffing.shiftSets`, one set per store hours, whatever the order volume. Choosing it adds
a starter set for the store's usual hours to edit. A day whose Square hours have no set uses the closest one (starts
stay, the opener and closers follow the staffed window, and a shift that would fall under the shortest shift starts earlier or ends later instead of being dropped) and the editor offers to add one. The whole week is assigned at once: shifts filled → people's own
*At least* (`min_week_hours`, for managers; their shifts may stretch up to the unpaid-meal limit) → everyone's
`minWeekHours` where availability allows → people's own *About* (`target_week_hours`) → few hours lost against ADP → an even share. For a week
cleared in ADP, "what people had" is what its last clear deleted (`adp_shift_changes`, applied `shift-delete`). At most 5 days
a week unless the person has their own *At most … shifts / week* rule (`max_shifts_per_week`). With a hard cap, hours a
manager's longer shift adds are taken back by trimming others' shifts by half hours: first where 3+ people are on, then where it leaves one person alone for at most an hour. Busy hours can
add shifts on top, up to the cap. Everything comes from the store's saved rules; **Update weeks** re-plans weeks already in ADP.
In every mode, someone's own weekly minimum lifts the common max hours / week when it is higher.
**Hard cap (Issue #596, `staffing.hardCap`, off in versions saved before it):** with a cap set (either mode) and **Hard cap**
on, the cap is a ceiling on the week's paid hours (ADP + draft). Priority: labor cost → `minPeople` coverage
(always drafted; the card says *Over cap* when it alone needs more) → day & solo rules → busy hours, only what's
needed → person rules (soft: targets, min shifts, **At least … hours / week** per person or for everyone via
`staffing.minWeekHours` / `min_week_hours`, training; every miss listed under *Person rules not met*) → fairness
(lowest hours ÷ target, target = `target_week_hours` else max week hours). Suggested cuts never take anyone below their **At least … hours / week** minimum; the shortfall stays as hours left over the cap. Unspent cap shows as *Xh of the cap
unused*. **Orders / person › From history** (`staffing.autoOrdersPerPerson`) uses the p90 of orders in hours one
person worked fully alone over the last 8 weeks (needs ≥ 20 such hours, else the typed number). When ADP already
holds more than the cap, **Suggested cuts** lists per-person trims (30 / 60 min off a shift's ends, never below
the shortest shift or the floor) before whole-shift deletes, most-over-target people first — anyone with their own
hours target or minimum is trimmed only once nobody else can be — never today or earlier. With **Show suggested
shifts** on, the cuts also show as sky-blue outlines on the day chips (*−Xh cut*), the Coverage lanes and headcount
ribbon (*7.0h → 5.5h*), and the **Hours per person** bars. **Add N cuts to changes** stages them in the **Changes
to ADP** tray — nothing reaches ADP until applied.
ADP open shifts count once (as coverage and hours); the draft only suggests who should take each one
(free for the whole slot, within hour/shift caps). The suggested-week card never re-creates them;
they're assigned from the **Changes to ADP** tray (below).
Each draft row's **Who** picker (Issue #412) lists everyone who fits that shift — the suggestion first, each with
their own times and hours so far this week — plus **Leave open**. A pick re-drafts the rest of the week around it
(caps, unavailability and last days still apply; a pick that stops fitting after a rule edit is skipped and
flagged). Picks live in that browser's local storage per week until the week is saved to ADP, so they don't
follow you to another device.
**First-month hours cap (Issue #539):** Staff rules › **New staff · first month** (`staffing.firstMonthWeekHours`,
default 20; off = switch off; versions saved before it load 20) caps anyone whose first ADP shift
(clocked or scheduled — not the hire date) is on or after 2026-11-01 (`FIRST_MONTH_FROM` in
`lib/labor/first-month.ts`) at that many hours a week (ADP scheduled + draft) for every draft week that
starts before first shift + 1 calendar month; an hour target above it comes down to it. Someone on the
roster with no ADP shift yet starts their month at their first drafted shift. The row lists who is in their first month and through when;
draft rows show "first month · ≤20h/week". It only limits the draft — it never edits shifts already in ADP.
**New-hire training (Issue #450)** is part of the same versioned rules (Schedule inputs › **New-hire
training**): anyone hired on or after 2026-08-01 (`TRAINING_FROM`; every new hire from now on) trains beside an experienced person
(the operator picks the list in the console, or an agent saves it with `/prod-ops experienced-staff <FirstName> …` — a new rules version, first names resolved against Active ADP Directory staff; empty = gate off) for at least the set overlap (default 3 h) until they've
done the set number of supervised openers and closers (default 2 + 2). An opener starts within an hour of
that day's staffed open and a closer ends within 30 min of its staffed close (both from Square store hours:
Austin 7:30 AM / 8 PM, Houston 9:30 AM / 6 PM); the draft's history blocks move with the same window. Each kind clears on its own:
after their supervised closers they close with anyone or alone (likewise openers). **Supervised
mids** (`training.midShifts`, default 1 — 2026-11-02; versions saved before it load 1): until a new
hire has done that many mids beside any experienced person (any trainer, one-kind trainers too,
overlapping by the set hours), the draft and the ADP open-shift suggestions give them a mid toward
need only when experienced staff are on long enough with them — that mid counts. After it they work
mids with anyone or alone; once openers and closers are both done, mids are done too. **Mark trained** on a person's progress row (saved in the rules as
`training.trained`) skips the rule for someone already up to speed — or only for **Openers only** /
**Closers only** (`training.trainedOnly`); each row shows shifts worked. Each experienced-staff chip
says what they train — openers & closers (default), openers only or closers only
(`training.trainsOnly`): a one-kind trainer counts as trained on that kind, supervises only that kind
(plus a new hire's first mids), and still trains on the other kind if they're a new hire. Agents set that without the
console via `/prod-ops training-trainer <FirstName> openers-only|closers-only|both` (unmarks them,
adds them to experienced, sets or clears `trainsOnly`).
It's one-time, counted over every ADP shift (past actuals + upcoming schedule), not per week. Training the draft suggests in a future
week counts toward the weeks after it; suggestions for the week already under way don't count until they're in ADP.
**Training shifts sit on top of need (2026-11-02):** an opener / closer of a kind the new hire hasn't cleared
never counts toward headcount — the need passes skip them (the draft row lists them
with the reason) and their training shifts already in ADP are left out of draft coverage; the
trainer's shift counts as usual. After the need passes, the draft walks the week from the earliest
day and gives each new hire with openers / closers left one experienced opener or closer to shadow
(up to **New hires per trainer** — default 2 — per experienced shift, within their availability, longest shift and weekly cap), so
new hires clear as soon as trainers are on. Those rows read **training · on top of need** and the
hours breakdown shows them as **New-hire training**. From the day after a new hire's last training
shift of a kind, a shift the need passes left open only for training goes to whoever can take it now,
that new hire included. Training hours never spend the weekly hours goal.
**Under a hard cap (2026-12-29)** training is extra to the cap at either store, whatever the *counts toward need* switch says: openers,
closers and first mids are added on top until the new hire is done, nobody's regular shift shortens for them, and the week reads
"130h of 130h cap + 6.0h training on top". Training shifts already in ADP stay outside the cap (and out of suggested cuts) once
the regular shifts are covered; a new hire filling one of the fixed set's own shifts counts toward the cap. Pickers tag people
**Experienced** / **New hire · 1/2 openers · 0/2 closers** and list blocked people (disabled) with the
reason, so a manual ADP edit is informed.
**Training counts toward need (switch, default on — 2026-11-02):** Scheduling rules → New-hire
training → **Training counts toward need** (`training.countTowardNeed`; versions saved before it
load on). On: new hires' ADP shifts count as coverage, and after each day's training pass the need
shifts that day start later / end sooner where the trainee covers (open shifts first, then mids;
operator picks, ADP shifts and the opener / closer a trainee shadows stay as drafted). The freed hours
come off the weekly totals, and later open shifts that week are offered again. Rows read
**training · counts toward need**; the hours breakdown adds a negative **Covered by new hires** line.
Off: the "on top of need" behaviour above. A new hire still can't take a kind they haven't cleared
(or a first mid) without a trainer on — an open shift only they could take stays open.
Hire date = `bhaga.adp_hire_dates` (migration 097, from the
ADP profile's **Employee status → Hire date** field; falls back to the first ADP shift). The
**nightly** pay_info pass keeps it fresh: punchers missing a row get the field read on the same
profile open as their wage rate; any other Active person still missing a row (new hire, no punches
yet) is filled in the same login. Re-reading everyone is `BHAGA_ADP_HIRE_DATES=1` with
`--force-hire-dates` (or `/prod-ops run-job bhaga-daily-refresh BHAGA_ADP_HIRE_DATES=1` after a
schema rebuild). Reads only; may send an ADP SMS OTP. When every Active person already has a
row, the job logs `hire_dates nothing_new known=N — BQ already complete` (not `hire_dates_empty`,
which means a true empty scrape). Check:
`bq query 'SELECT employee_name, hire_date, source, scraped_at_utc FROM bhaga.adp_hire_dates ORDER BY hire_date DESC'`.
To delete a public Actions run that leaked names: `python3 scripts/delete_actions_run.py <run_id>`
(bot PAT `workflow` scope — Cloud Agent uses Secret Manager `github-bot-pat`).
A daytime **Sync ADP** loads Timecard rows only through its target day (never today's in-progress punches).

**Changes to ADP (Issue #434, same flag; replaces #412's Write to ADP bar and #427's unavailability tray).**
Every change made from Coverage waits in one sticky **Changes to ADP** tray (local storage
`labor-adp-changes:v1:<store>`; a change ADP has overtaken, or a past day, is dropped with a note):
- Each future day lists its ADP open shifts with a checkbox + **Who** picker (assign), per-row **Edit** /
  **Delete**, and **Add open shift** (several days at once, N per day). Staged adds show in the day's list.
- Tap a name → the person drawer's **Upcoming shifts** (next 14 days): tap one to open it on one screen —
  change its times and/or person (ADP can't hand an assigned shift to someone else, so a reassign deletes it
  and adds the same hours for the new person) or **Delete**; **Add shift** at the bottom.
- The **Suggested schedule for <week>** card (Suggestions on) has no ADP button of its own: **Review & add
  to changes** stages the suggested shifts ADP doesn't have (`shift-add`; open shifts as one
  `open-add` per day and hours, with a count) and the assigned ADP drafts (`shift-publish`) of every
  week ticked in the sheet's week list (this week by default; the card says when later weeks have
  suggestions too), so 3–4 weeks go out in one Apply (which sends the operator's Slack draft by
  itself). Its **Send schedule message** is the only other action — re-send the draft or post to the team. (Issue #434 retired the card's Save-as-drafts and
  Publish-week buttons.)
- **Update weeks** (same card), **Re-plan** (default): drafts every upcoming week as if ADP had no shifts
  from tomorrow on, under the current rules, and stages only the difference for the picked weeks —
  matching shifts stay; a person's shift is retimed (`shift-edit`), an open shift assigned (`open-assign`),
  same-hours shifts change hands (`shift-reassign`) or turn open (`shift-to-open`), open shifts retimed
  (`open-edit`); the rest is deleted / added (`replanChanges`). The sheet shows changes, hours ± and how
  many published shifts move. One Apply. Use it after a rules change (e.g. handover overlap) or corrected
  unavailability. Training progress and first-month caps count only what's worked, so a re-planned week
  re-drafts its training shifts.
- **Update weeks › Clear everything** (the former Clear weeks): pick weeks → stages a delete for every shift ADP has in them from tomorrow
  on — published (`shift-delete`; the sheet counts them, since staff see them leave their schedule), drafts
  and open shifts (`open-delete`). PTO is never included. After Apply, those hours come back as
  suggestions (Review & add). One Apply takes at most 160 changes. Agents run the same clear
  with `/prod-ops clear-weeks <from> <through> [limit=N] [dry-run]` (`clear_adp_weeks.py`: same rows, one
  batch, starts the Apply job, refuses while another schedule write runs; `limit=1` = one-shift canary;
  counts only in the log). For Houston set `BHAGA_BQ_DATASET=bhaga_houston` and pass `--store houston`;
  the script refuses when the store and dataset disagree, and starts the job with that store's own settings.
- Unavailability changes (#427) stage into the same tray (`CONSOLE_ADP_UNAVAIL_WRITE`, on since
  2026-12-23). The job does all five kinds (#431, `unavailability_write_backend.py`): **approve / deny** press
  the matching request card's APPROVE / REJECT; **add** fills Actions › Create unavailability; **delete** uses
  the entry's trash icon in the person's day pane; **edit** = add the new entry, then delete the old one (ADP
  has no Edit for unavailability). One ADP entry can cover more than the change asks for (a date range,
  "Daily", "Every Monday, Tuesday"): the days to keep are added back first, so a failure part-way leaves
  extra unavailability, never lost unavailability. If ADP refuses an add ("Preference already present"), the
  old entry is deleted first and the add tried once more; if that fails, the old hours are put back, or the
  error lists what is "now missing from ADP" to add by hand. The week grid draws overlapping entries as one
  block; open the day to see each. "Whole series" means the next date and later ones.
  An evening running past midnight is one ADP entry but two console rows: removing the evening keeps the
  hours after midnight, and changing those hours fails with the date to change instead. Every-two-weeks and monthly repeats can lose one date but can't be split, so a series change on
  them fails with "change it in ADP". Unconfirmed changes are `failed` with "check ADP", never retried.
  Command line: `BHAGA_SCHEDULE_CHANGES="unavail-add 2027-02-02 09:00-12:00 employee=Last,_First"` (also
  `unavail-edit … to=…`, `unavail-delete … scope=series`; see `parse_unavailability`), with
  `BHAGA_SCHEDULE_DRY_RUN=1` to fill every form and cancel it. PR comments are public: in a `/prod-ops`
  dry run write `employee=@N` (Nth person by name with upcoming unavailability, `name_people`), never a name.
- **Suggestions** switch (per browser, `labor-show-suggestions:v1:<store>`): off hides draft lanes, `+N draft`
  chip counts, the Finalize card, the shift-draft table and suggested names. ADP's own shifts always show.
- When the Period includes today, the page (coverage strip, drafts, week pickers) runs at least **5** full weeks
  past this one (`FORWARD_WEEKS` in `lib/labor/actual-schedule-windows.ts`), or further if ADP's schedule does.

**Apply to ADP** inserts one `queued` row per change under one `batch_id` — shifts in `adp_shift_changes`
(migration 096), unavailability in `adp_unavailability_changes` (092) — and starts
`BHAGA_ADP_SCHEDULE_WRITE=apply BHAGA_SCHEDULE_BATCH_ID=<id>` (refused while any schedule write runs) with a
per-execution **2h** task timeout (`APPLY_TIMEOUT` in `lib/bhaga/recompute.ts`; the job's own 1h covers every
other run). One Apply takes up to 160 changes — four suggested weeks — at ~7–20 s each after a ~2 min sign-in;
row statuses and `adp_shift_events` are written by a background writer so BigQuery never holds up the browser
(`BREADCRUMB adp_apply_record` if one fails; the ADP change stands). Without the console, `BHAGA_SCHEDULE_CHANGES="open-add 2027-01-12 10:00-14:00 count=2; …"`
queues and applies command-line changes (a PR's code runs live via `/prod-ops run-job-pr bhaga-daily-refresh …`).
Per week the job applies deletes, then edits, reassigns, adds (and publishes), assigns. Each shift is **published on its own**
(wizard / Edit **Publish**); the week's **Publish drafts** and **Delete all schedules** are never pressed.
Every row ends `applied` (ADP re-read shows it: the grid for assigned shifts, the week's open-shift counts for
open shifts), `skipped` (ADP already showed it — nothing clicked) or `failed` with the reason; a crash marks
the rest `not attempted: job stopped (…)`. Only **deletes** are retried: a failed `shift-delete` / `open-delete`
gets one more try after the rest of its week, on a reloaded week view (`[schedule_write] retry-later …`, then
`… (after one retry)` if it fails again). An open-delete whose confirming re-read failed is never clicked twice:
the retry re-reads, `skipped` if that time is gone, else `failed … check ADP before deleting again` (an
identical open shift may be meant to stay). `BHAGA_SCHEDULE_RETRY_FAILED=1` with the batch id re-walks that
batch's failed deletes later (each re-checks the grid first, so none can delete twice). The tray marks each
failed line with a plain reason (`applyErrorText`; when the job's closing ADP read shows the person off at that
time, `<name> is unavailable 8:00 AM–2:30 PM in ADP — …`, from `explain_failures`), keeps that mark across reloads
(`labor-adp-failed:v1:<store>`) and offers **Retry N failed** (a new Apply of just those lines). Clear weeks
counts ADP shifts whose delete is already in the tray (`N shifts in your changes — Apply to remove`, or
`· N already in your changes`) instead of saying "Nothing in ADP to clear". In a cell that also holds unavailability, a mouse click on the shift can open the person's pane
(`Delete all schedules …`) or the unavailability's: the job centres the shift and waits until it stops moving
before clicking; a wrong pane is closed untouched and the shift's host is DOM-clicked at a jittered point
(up to 11 more tries; the error names what the click hit). A reassign whose add fails says
`removed <name>'s shift but could not add it for <name> … — add it again`. A `shift-to-open` (Issue #508,
drawer Person → **Open shift (unassigned)**, tray **Unassign**) adds and publishes an open shift at the same
times, confirms it from the open-shift counts, and only then deletes the assigned shift: an unconfirmed open
shift fails with `… <name>'s shift was not deleted`; a failed delete says `added the open shift but could not
delete <name>'s shift … — delete it in ADP` (never retried). A `shift-publish` (or a
`shift-add` whose exact shift ADP shows as a draft) deletes that draft and adds the same shift published;
already live → `skipped`; its add failing says `removed <name>'s draft but could not add it published`. Applied rows append to
`adp_shift_events` / `adp_unavailability_events` (append-only). The job ends by re-reading the touched weeks
(`refresh_schedule`); the tray polls the batch and keeps any change that didn't land. When any change other
than a delete landed, that re-read starts at this week and the job then sends the operator the **Send me a
draft** note (`notify_published`, `#palmetto-app-drafts`) for the weeks those changes are in, so an Apply that
publishes shifts always leaves a ready-to-post Slack note. A Clear (deletes only) sends none, and posting
to the team stays the console's **Post to Shift Coverage**.
`BREADCRUMB adp_apply batch_id=… change_id=… kind=… error=…` on each failure.
Dry run (walks each wizard / pane to its commit button and backs out; BQ untouched):
`BHAGA_ADP_CDP_URL=http://127.0.0.1:9333 python3 -m agents.bhaga.scripts.adp_schedule_write --store palmetto --apply-batch <id> --dry-run`.
Check: `bq query 'SELECT kind, date, employee, to_employee, summary, status, error FROM bhaga.adp_shift_changes ORDER BY requested_at DESC LIMIT 40'`.
The #412 command-line assign path still works (`labor_open_shift_assignments`, migration 089):
`python3 -m agents.bhaga.scripts.adp_schedule_write --queue-assign shifts.json [--execute]`, job mode `assign`.

**Draft shifts → ADP (Issue #337, flag `CONSOLE_ADP_SCHEDULE_WRITE=1` on the console service).** Since
Issue #434 the console no longer offers Save as drafts / Publish week (the suggested week goes through the
Changes to ADP tray); the job's `drafts` / `publish` modes below remain for the command line, and weeks
saved that way keep their locked plan. The draft card's **Save to ADP as drafts** opened a drawer listing the week's shifts not yet in ADP; its
confirm inserts one `labor_schedule_pushes` row per shift (migration 078, status `queued`, one
`push_id`) and starts `BHAGA_ADP_SCHEDULE_WRITE=drafts` (laptop: `adp_schedule_write.py` directly).
Each shift goes through Actions › Create shift (employee picked from ADP's "Unscheduled employees" list
by display name) or Create open shift, then **Save as draft**; the toolbar's "Publish drafts (N)" count
must reach the count the job expects (it re-reads the count after every save, so a lagging toolbar never
confirms the wrong shift). After **Save draft** on an open shift ADP shows an "An open shift … has been
created … as a draft shift" pane over the toolbar (with its own **Publish** — never pressed); the job
closes it with Back, and that pane confirms the save if the count lags (Issue #404: before this, every
open shift read as unconfirmed and stopped the run). Before a week's first open shift, the job reads ADP's
open shifts: one ADP has at that day/time beyond what BQ records as `drafted`/`published` is **adopted**
(`drafted`, no second save), and an assigned shift ADP rejects because the employee is already scheduled
is adopted when ADP shows that exact draft. If a save still isn't confirmed within 20 s, the job reloads
the grid and looks for that exact shift: there → `drafted`; not there → `failed` (run continues); the
look itself failing → `UnconfirmedSave` and the run **stops** (the rest are `not attempted`), then
re-reads that week's ADP schedule. A crash anywhere in the run marks every
unsaved row `failed` (`not attempted: job stopped (…)`) — rows are never left `queued` (Issue #401:
2026-10-16 `bhaga-daily-refresh-n8mp2` stranded 25). The console re-offers `failed` / stranded rows on
the next **Save**; an `UnconfirmedSave` (or stranded) shift is held until ADP's schedule
(`adp_scheduled_shifts.scraped_at_utc`) is newer than the row, then left out if ADP shows it and
re-offered if not (Sync ADP re-reads it). Never fix the rows by hand — re-click Save; the job adopts
whatever ADP already has.
Read-only check of a week (draft count + open shifts): `BHAGA_ADP_SCHEDULE_WRITE=inspect
BHAGA_SCHEDULE_WEEK_START=<Mon>` on the job, or `adp_schedule_write --inspect --week-start <Mon>`. A person already scheduled that day is not in ADP's list, so
that row fails with the names ADP did list. **Publish week** (enabled once a row is `drafted`) runs
`BHAGA_ADP_SCHEDULE_WRITE=publish`: Publish drafts for that week — every draft, including ones added by
hand in ADP — then the week's rows become `published`. If the toolbar count never reads 0 after the
confirm, `publish_drafts` reloads the week once and accepts the publish when that fresh load reads 0
(the open grid can keep the old count for the whole wait). If it still doesn't, the job reloads the page up to 3 times and reads the week's count fresh
(`[schedule_write] reload i/3 … publish_drafts=N`; the open grid can keep the old count and the
open-shift cells' `Drafts: N` for minutes after a publish). Only if no reload reads 0 does it re-read
the grid and accept the publish when no row is left `drafted` (else `PublishUnconfirmed`, rows stay
`drafted`). A week ADP shows with 0 drafts while BQ still has `drafted` rows (an earlier publish ADP
completed but the job could not confirm) is marked `published` and gets the DM. A console publish then re-reads ADP from
this week through the published week (`refresh_open_shift_window`, so shifts claimed since the last
sync drop off) and posts the operator a draft in `#palmetto-app-drafts` (`notify_published`), a
ready-to-post Shift Coverage & Trades note (Issue #381): `@everyone` + the published week, then every
ADP open shift from **tomorrow** through that week's Sunday, numbered by date with the slots nested.
Publish itself never posts to the team (`BREADCRUMB adp_publish_dm` if the draft fails). If the re-read fails the
draft still goes out from the last sync and says "open shifts are as of <time>". **Send schedule message** (suggested-week card, Issue #450) sends **one** note for every week
ticked in its week list — by default the weeks just added from the same card, so a 3-week batch
is announced in one thread (`BHAGA_ADP_SCHEDULE_WRITE=dm`, `BHAGA_SCHEDULE_WEEKS=<Mon,Mon,…>`, at
most 6). It re-reads ADP from this week through the last picked week, then writes: the weeks
(consecutive ones as one span, "Nov 9–29"); **Open shifts: none — every shift is covered 🎉** or
**Open shifts: N** with a per-week split when it spans several weeks, then each open shift from
**tomorrow** on; and "No unavailability marked in ADP — please double-check your shifts:" with one
line per active hourly person (`unavailability_reminder.unmarked_mentions`, pending + approved ADP
unavailability) naming the picked weeks they left empty. **Send me a draft** posts it, with a
"copy and post" header, to `#palmetto-app-drafts`; **Post to Shift Coverage**
(`BHAGA_SCHEDULE_MESSAGE_TO=channel`) posts `team_post` only — from `@everyone`, no header — to
`slack.shift_coverage_channel`, both through the Palmetto Slack bot with `<@id>` tags from the Slack
roster. A Slack failure logs `BREADCRUMB adp_publish_dm … error=…` and the console shows the send as
failed (the bot must be a member of a private channel, else `channel_not_found`).
A failed tag lookup still sends the note
untagged (`BREADCRUMB adp_publish_tags`). A stale ADP read is sent as a draft with the "as of" note,
but never posted to the team (`BREADCRUMB adp_publish_channel … not posted to the team`; the job
exits 1). Laptop equivalent: `BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.adp_schedule_write
--publish-dm --weeks <Mon,Mon,…> [--to channel]` (`+` also separates weeks — `/prod-ops` values can't hold commas). **Publishing
in ADP directly also works:** every Team Schedule load (nightly, Sync ADP, after any console write)
reads each shift's `DRAFT` tag and each day's open-shift `Drafts: N` and flips matching `drafted` rows
to `published` (`reconcile_published`, `[schedule_write] reconcile … newly_published=N`,
`BREADCRUMB adp_publish_reconcile` on error); no DM in that case. The same load flips a `failed` row
whose exact shift ADP shows (same day, times, and person, or open) to `drafted` / `published` — a save
ADP made but the job couldn't confirm stops reading as failed after the next schedule read
(`… failed_found_in_adp=N`, Issue #406). A failed publish
leaves rows `drafted` with `error='publish failed: …'`. Re-saving only sends failed / new shifts;
a row_key already drafted is `skipped`. Dry run (fills each wizard, saves nothing):
`BHAGA_ADP_CDP_URL=http://127.0.0.1:9333 python3 -m agents.bhaga.scripts.adp_schedule_write --store palmetto --push-id <id> --dry-run`.
Check: `bq query 'SELECT date, employee, start_min, end_min, status, error FROM bhaga.labor_schedule_pushes ORDER BY requested_at DESC LIMIT 40'`.
Every save / delete / publish ends by re-scraping that week into `adp_scheduled_shifts` /
`adp_open_shifts` (`[schedule_write] schedule refreshed …`, `BREADCRUMB adp_schedule_refresh` if not),
so the console shows ADP's state without a Sync. Other job modes (`BHAGA_SCHEDULE_WEEK_START=<Mon>`):
`BHAGA_ADP_SCHEDULE_WRITE=refresh` (read-only re-scrape of the week) and `=delete` with
`BHAGA_SCHEDULE_DELETE_KEYS=<row_key,…>` — removes superseded **assigned drafts** only (refuses any key
whose latest row isn't an assigned `drafted` one), verifies the pane shows that date/time/name and that
ADP's draft count drops by exactly one, stops on anything else, marks rows `deleted`. Always run it
with `BHAGA_SCHEDULE_DRY_RUN=1` first (opens the shift, cancels the confirm). Never "Delete all".
**Paid hours:** ADP removes a 30-min unpaid meal from shifts over 6 h; the console's draft, saved
shifts, scheduled lanes, labor-hours chart "Suggested (draft)", and the Suggested schedule card /
week-picker hour totals all use paid hours (Staffing basics "Unpaid meal … min on shifts longer than …
h") so they line up with the weekly goal — and the scraper stores exact per-day paid hours, so the
week total matches ADP.
**Unavailable on dates** (staff rule, from–to): for people who can't enter unavailability in ADP; the
draft treats it as approved all-day unavailability and the Unavailability card lists it as
"Scheduling rule". A saved week stays locked — fix an affected saved shift with delete + a new draft.
**Shifts must fit within** (staff rule, weekdays + 1–4 windows): each of the person's shifts must sit
entirely inside one window (e.g. 9 AM–5 PM or 4–8:30 PM — 2:30–8:30 PM crosses them, so it's out). The
draft trims or skips them to fit, only offers them ADP open shifts that fit, and a scheduled ADP shift
that doesn't fit is ringed on their lane ("outside shift windows"). Hours someone can't work at all
still belong in ADP unavailability; this rule only shapes the shifts inside them. The last rule
covering a weekday wins. Agents save it with `/prod-ops shift-windows <FirstName> 09:00-17:00 16:00-20:30
[days=Mon,Tue]` — a new rules version replacing that person's windows (first name resolved against
Active ADP Directory staff; all days by default).

**ADP local attach — one OTP per live ADP session (Issue #342).** Every fresh browser process is a new
ADP login (`SMSESSION` is a session cookie), and ADP's risk engine texts a code for most of them. For
laptop ADP work (spikes, backfills, localhost console syncs) start one Chrome on the ADP profile and
attach to it:

```bash
open -na "Google Chrome" --args --user-data-dir="$HOME/.bhaga/browser-profiles/adp" \
  --remote-debugging-port=9333 --no-first-run https://runpayroll.adp.com
export BHAGA_ADP_CDP_URL=http://127.0.0.1:9333   # every runner entry point now attaches
BHAGA_ADP_SCHEDULE_ONLY=1 python3 -m agents.bhaga.scripts.daily_refresh --store palmetto
```

The first attached run logs in (one Slack OTP ask); later runs reload the same tab's dashboard and
reuse the session with no code until ADP idles it out. Runs drive the browser's single tab and close
any others, because RUN allows one signed-in tab and parks extras on `/apps/run/multitabmessage`, so
don't open a second ADP tab in that window. Leave the window open; quitting Chrome ends the session.
`BHAGA_ADP_CDP_URL` is ignored on Cloud Run.

**Post-login maintenance interstitial (RUN maintenance window) + smart retry.** ADP also serves
a maintenance/throttle interstitial **after** a valid login during scheduled RUN maintenance.
It uses **two distinct URLs** (`_is_maintenance_interstitial` matches both):
- `https://sorry.adp.com/sorry/` — throttle/sorry page (sometimes carries a window-end banner like
  *"Planned RUN Maintenance Sun 10pm ET → Mon 2am ET"*).
- `https://runpayroll.adp.com/public/maintenance/maintenance.html` — generic *"We'll be back
  soon"* page with **no published end time** (the 2026-06-29 incident; the old sorry-only check
  missed it → hard `RuntimeError` + Slack alert).

This surfaces in `_ensure_logged_in` when `wait_for_url(POST_LOGIN_URL_RE)` lands on a maintenance
URL instead of the dashboard. It is a graceful skip (`exc_factory=AdpLoginThrottled` → `info_ping`
alert → exit 0) — **never** a hard failure.

Because BHAGA's nightly (21:31 CT ≈ 22:31 ET) can fall inside a 10pm–2am ET maintenance window,
the runner computes a `retry_at` for `AdpLoginThrottled`:
- **Known end:** parse the window-end from the banner (`skills/adp_run_automation/maintenance.py`,
  DST-aware via `zoneinfo`; "ET" = `America/New_York`) → `retry_at = window_end + 7 min`.
- **Unknown end** (generic `maintenance.html`): fall back to `retry_at = now + 30 min`
  (`default_retry_at`, override `BHAGA_MAINT_RETRY_DEFAULT_DELAY_MIN`) so the run still self-heals,
  bounded by the attempt cap, instead of waiting ~24h.

`daily_refresh` then schedules a **one-shot smart retry**:

- `agents/bhaga/scripts/retry_scheduler.py` creates an ephemeral Cloud Scheduler job
  `bhaga-retry-<date>` that mirrors `bhaga-nightly` (HTTP target → `bhaga-daily-refresh:run`,
  OAuth as `bhaga-orchestrator`) but fires once at `retry_at` and carries a `REFRESH_DATE`
  override + `BHAGA_MAINT_RETRY_ATTEMPT`.
- The retry run **deletes its own scheduler at start** (`delete_retry_schedule`), so it is
  self-cleaning, and skips the BQ-coverage probe via the `REFRESH_DATE` full-scrape path.
- A **stateless attempt cap** (`BHAGA_MAINT_RETRY_MAX`, default 3) prevents infinite reschedule
  if the window slips; on cap, it degrades to `skipped_adp_throttle` (next nightly retries).
- Status on a scheduled skip is `skipped_adp_maintenance`. `skipped_adp_throttle` is reserved for
  the login-form throttle (no `retry_at`) or when the attempt cap is hit. If scheduling itself
  fails (e.g. IAM), it degrades gracefully to the plain skip + next nightly — never blocks the run.

IAM (one-time, provisioned 2026-06-29): `bhaga-orchestrator` has `roles/cloudscheduler.admin`
(project) + `roles/iam.serviceAccountUser` on itself (to set the scheduler's OAuth SA). The
`google-cloud-scheduler` dep is in `requirements.txt`. Manual fallback if needed:
`Retry-Dates: <date>` after the window closes still works.

**ADP earnings ready-dialog timeout (configurable, 2026-06-25 fix).** After the
"Download → Excel (.xlsx)" click, ADP queues async report generation and shows a
"Your report is ready to download" modal when it finishes. This can take 3–90+ seconds
on loaded servers. The default wait is **90 s** (raised from the original 45 s that caused
the 2026-06-23 nightly failure). Set `BHAGA_ADP_EARNINGS_READY_TIMEOUT_MS` to override:

| Env var | Default | Effect |
|---|---|---|
| `BHAGA_ADP_EARNINGS_READY_TIMEOUT_MS` | `90000` | Max ms to wait for the ready-dialog button |

The wait polls a ranked list of fallback selectors (`[data-test-id="download-report"]`,
`getByRole("button", name=/Download report/i)`, `[aria-label="Download report"]`) every 1 s.
On total timeout a full-page screenshot + HTML snapshot are written to
`~/.bhaga/state/screenshots/adp-earnings-ready-dialog-missing-<ts>.{png,html}` for post-mortem
review. (Files are local only; no automatic GCS upload is implemented.)

**Concurrent-execution guard (ADP — distributed scrape lock).** ADP still uses a browser. If two
Cloud Run executions run simultaneously, the ADP scrape lock (`ScrapeLockHeldError`) prevents
duplicate SMS OTPs. This guard remains active for ADP. For Square there is no lock needed
(the REST API is stateless and idempotent).

1. **Webhook dedup** — the Slack webhook (`cloud/webhook/handler.py`) discards Slack-retry deliveries
   (`X-Slack-Retry-Num > 0`) and stores event IDs in Firestore (`webhook_events/<event_id>`) with a
   5-minute TTL. Before triggering a Cloud Run job it checks whether the job has **any** non-terminal
   execution (`_any_execution_running`; fail-open). The lock is keyed on the resource, not on
   `REFRESH_DATE`: every run rebuilds the shared model tables, so two dates conflict just as surely as
   two triggers for one date. A multi-date range therefore runs sequentially — the webhook waits for
   each execution to finish (`_wait_for_job_idle`) before starting the next, and reports any date it
   could not start.

**One-time setup (operator).** By least privilege the run SA has GCS read + object write but not
project bucket-create, so create the sandbox cache bucket once and grant the SA object access:

```bash
gcloud storage buckets create gs://bhaga-scrape-cache-sandbox \
  --location=us-central1 --uniform-bucket-level-access --project=jarvis-bhaga-prod
gcloud storage buckets add-iam-policy-binding gs://bhaga-scrape-cache-sandbox \
  --member=serviceAccount:<run-sa> --role=roles/storage.objectAdmin
```

The `bhaga-sandbox-refresh` job **self-wires** on first create — `sandbox_live_run` inherits the prod
job's secret bindings + service account + **resources/timeout** (cpu/mem/`task-timeout`/`max-retries`;
a default job is 512Mi/600s and would OOM/timeout a Chromium scrape) **and the prod job's plain env
vars** (`BHAGA_SECRETS_BACKEND=gcp`, `GCP_PROJECT`, `BHAGA_DM_CHANNEL`, … — without these the config
loader falls back to a non-existent `config.yaml`). The describe-JSON parsers are schema-robust (handle
both the v2 and KRM/v1 shapes). Same creds/sizing; only the isolation overlay differs. The webhook's
`SANDBOX_RUNS_COLLECTION` **defaults to `""` (sandbox OTP scan OFF — the prod READY path is byte-for-byte
unchanged)**; set `SANDBOX_RUNS_COLLECTION=sandbox_runs` on the `bhaga-webhook` service to enable sandbox
OTP routing. Supervised live runs don't need it — they wait for the code inline via
`BHAGA_OTP_ASSUME_READY=1`, so the OTP round-trip works even before the new webhook deploys. No scheduler
is ever pointed at the sandbox job — execute-on-demand only.

**While iterating on a live incident, pause the nightly** so a 21:30 CT run doesn't race your fix or
compete for the OTP, then resume it after the prod rerun:

```bash
gcloud scheduler jobs pause  bhaga-nightly --location=us-central1   # before the fix loop
# … reproduce in sandbox → fix → prove green → merge → rerun prod 5/31 + 6/1 …
gcloud scheduler jobs resume bhaga-nightly --location=us-central1   # after prod is caught up
```

---

## 14. BigQuery + Operator Console (Grafana BHAGA retired #276)

### Status doctor — check freshness first

Before hand-investigating whether a run landed, use the read-only doctor CLI:

```bash
python3 -m agents.bhaga.scripts.status --store palmetto
# or for a specific date:
python3 -m agents.bhaga.scripts.status --store palmetto --date 2026-06-03
# machine-readable:
python3 -m agents.bhaga.scripts.status --store palmetto --json
# verify registry columns exist in live BQ (catches schema drift):
python3 -m agents.bhaga.scripts.status --store palmetto --check-schema
```

It prints a compact freshness table across BigQuery and BI contract views
(`GRAFANA_VIEWS` — Operator Console) and exits nonzero if any layer is missing the date —
so it is usable in scripts and alerts.  Don't hand-investigate; run this first. It no longer
checks the model sheet's `daily` / `tip_alloc_daily` tabs, which stopped updating on
2026-06-13 and read as missing every day. It needs only BigQuery access (ADC), no Sheets token.

**Anti-drift contract:** `status.py` keeps a declarative registry (`BQ_TARGETS`,
`GRAFANA_VIEWS`) that must track `core/migrations/*.sql`.  Sync is enforced by:
- Static tests in `agents/bhaga/scripts/test_status.py` (parse migration SQL
  and assert the registry covers them).
- `scripts/check_doc_freshness.py --strict` coupling (CI hard-fails a migration
  PR that doesn't also update `status.py`).

BHAGA Analytics Grafana is retired (Issue #276). Screenshot upload for console
PR evidence still lives in `agents/bhaga/grafana/capture_screenshot.py`. Jarvis
Development cost dashboard: `grafana/jarvis_dev/`. Only applying schema DDL
(`ensure_schema()`) needs the cloud service account.

### Pipeline Health row (updated to two-table design, PR feat/bhaga-dashboard-pipeline-health, 2026-06-12)

The top "0. Pipeline Health" row on the BHAGA Analytics dashboard shows two side-by-side tables:

**Table 1 — Pipeline Runs** (left half, `vw_pipeline_runs`): last 30 nightly `daily_refresh` outcomes, newest first.

| Column | Source | Notes |
|---|---|---|
| Run Time (CT) | `pipeline_runs.started_at_utc` | Formatted `America/Chicago`; empty until first nightly run |
| Status | `pipeline_runs.status` | `success` (green) / `partial` (amber) / `failed` / `halted` / `otp_pending` (red) |
| Failed Step | `pipeline_runs.failed_step` | Step name from `run_step()` or OTP/phase guard; comma-separated missed steps on a `partial` run; blank when healthy |
| Error | `pipeline_runs.error` | Exception message; blank when healthy |

**Table 2 — Data Source Pulls** (right half, `vw_source_pulls`): last 50 per-source pull attempts, newest first.

| Column | Source | Notes |
|---|---|---|
| Source | `source_pulls.source` | `square` / `adp` / `google_reviews` |
| Pull Time (CT) | `source_pulls.started_at_utc` | Formatted `America/Chicago` |
| Status | `source_pulls.status` | `success` (green) / `failed` (red) |
| Error | `source_pulls.error` | Exception type + message; blank on success |

**Attempt-only semantics:** only sources that actually ran a scrape appear in `source_pulls`. Sources skipped because their step marker was already present (`step_already_done`) or suppressed via `--skip-*` flags never enter the phase-1 results dict and are not recorded. Both tables are empty until the first nightly run after migration 017 is applied.

**How run outcomes are recorded:** `daily_refresh.main()` generates a `run_id` (UUID4 hex, 32 chars) at startup, then calls `_run_refresh()`. In its `finally` block it calls `_record_pipeline_run(run_id=…)`, which (best-effort, skipped on `--dry-run`, never raises) MERGEs one row into `pipeline_runs` (merge key: `run_id`) and one row per attempted source into `source_pulls` (merge keys: `run_id` + `source`). **Prod-only gate (CLOUD_RUN_JOB):** records ONLY when the `CLOUD_RUN_JOB` env var is set (present in all real Cloud Run job/execution environments) OR when `BHAGA_RECORD_PIPELINE_RUN=1` is explicitly set (opt-in for intentional cloud-shell backfills). Laptop and GitHub CI runs never set `CLOUD_RUN_JOB` and therefore never write to `pipeline_runs` — this prevents Pipeline Health from showing non-prod rows. **Side jobs never record:** the ADP schedule-write modes (`BHAGA_ADP_SCHEDULE_WRITE`, incl. `/prod-ops run-job-pr` dry runs), the hire-dates fill (`BHAGA_ADP_HIRE_DATES`) and the unavailability reminder share the job image but are not the day's nightly, so they skip with `[pipeline_runs] skip: side_job=…` — otherwise a failed noon Apply would read as that date's failed nightly and drive `_last_pipeline_run_failed` recovery. **PR job copies never record either:** a `/prod-ops run-job-pr` copy (`CLOUD_RUN_JOB=bhaga-daily-refresh-pr<N>`) runs unmerged code and skips with `[pipeline_runs] skip: pr_job_copy=…` unless `BHAGA_RECORD_PIPELINE_RUN=1` (2026-10-30 → 11-01: PR #436 Apply dry runs and PR #450/#459 hire-dates runs filled Pipeline Health with "failed" rows while every Sync ADP and nightly on `bhaga-daily-refresh` succeeded). Greppable log lines: `[pipeline_runs] skip: <reason>` or `[pipeline_runs] recorded run_id=…`. Sandbox staging runs write only to `BHAGA_BQ_DATASET` (default prod `bhaga` blocked by `datastore._assert_sandbox_write_isolation`). Using MERGE means a re-run of the recorder converges to the same row rather than duplicating. Possible run statuses:

- `success` — `_run_refresh()` returned 0 and every step, including the non-fatal ones, worked
- `partial` — returned 0, but a non-fatal step failed: one recorded by `run_step` (`ingest_inventory`,
  `refresh_order_reco`) or noted via `_note_partial` (ADP schedule / timecard gaps / pay info, ADP
  skipped on OTP timeout or throttle, Square KDS, Plaid, an unexpected `verify_model_bq` error).
  `failed_step` lists them all. Tips and payroll still published; the deploy gap scan replays the
  misses (see § Auto-rerun fixed dates on deploy). Recovery retriggers stay keyed on `failed` only.
- `failed` — returned 1 (any step/guard failure; `failed_step` records the first one)
- `halted` — returned `EXIT_HALTED` (3) because the circuit breaker is tripped
- `otp_pending` — returned 0 early because the OTP handshake is awaited

`vw_pipeline_runs` = last 30 rows from `pipeline_runs` ordered by `recorded_at_utc DESC`. `vw_source_pulls` = last 50 rows from `source_pulls` ordered by `started_at_utc DESC`.

**KDS: Order Date picker** defaults to the most recent successfully-completed run date (falls back to the latest KDS date if no successful run recorded yet, or if KDS was skipped that night).

### Architecture

- **BQ dataset:** `jarvis-bhaga-prod.bhaga`
- **Raw tables:** `square_transactions`, `adp_shifts`, `adp_punches`, `adp_wage_rates`, `square_daily_rollup`
- **Wage rates (Issue #213 / #251 / #267):** Earnings Regular (`rate_source=earnings`) plus nightly People → Payroll info refresh for **all recent punchers** (`rate_source=pay_info`; updates raises; preserves OT). **Refuse** MERGE when the new hourly is `< 0.5 ×` the existing rate (`BREADCRUMB refused_rate_drop` — ADP token hourlies on salaried/excluded people). Also grep `wage_rate_gap` / `wage_rate_change` / `wage_rate_flow_issue`. Failures Slack a `:warning:` (tips still run). **Issue #348 (ADP Pay rates card redesign, 2026-09-29):** the rate is read from `[data-test-id="pay-rate-card-N"]` — the card labelled *Default rate* (`added_on` from "Added on" / "Last changed on"); a blank pane is retried by reopening the profile from the Directory (3 attempts, never `page.reload`). Breadcrumbs: `payroll_info_blank` (pane never rendered), `pay_rate_card_no_default` (multi-card, no label → lowest rate), `directory_status_filter_unchanged` (Terminated/Leave filter ticks didn't take), `directory_active_wins` (exact+alias collision resolved to the single Active record). Per-employee outcomes land in BQ `adp_pay_info_outcomes`; anyone with no `ok` row for **≥3 consecutive CT nights** gets one Slack "blind streak" DM per streak (state key `pay_info_blind_streak`; grep `BREADCRUMB pay_info_blind_streak`, failures `pay_info_blind_streak_failed`). Manual: `python3 -m skills.adp_run_automation.pay_info_backend --from-bq-punchers --write-bq`. **Earnings "No Rows To Show":** when the earnings check-date range holds no regular check (period end + store-profile `check_date_lag_days`), for example a rerun inside the open pay period, the step logs `[adp_bundle] earnings SKIPPED: no regular check date in …` and the run stays green. An empty grid when a check is expected still fails the run.
- **ADP payroll draft (Issue #251):** After the biweek **Sunday** is in BQ (from `bhaga-nightly` 21:30 CT), **Monday 07:00 CT** `bhaga-payroll-draft` runs **headless** Start→Preview and **leaves the draft**. Never Approve/Save. `/payroll`: hide ADP chrome on the **open** biweek; closed unpaid is **Run ADP Preview** XOR **Preview done**, with the **Ready to run payroll?** card comparing hours + total pay to the last Preview (Issue #579; **no Preview URL**, those hashes 404); paid history is **Open ADP payroll** (`#xfm-Payroll Detail`). Operator logs in as themselves. `bhaga-nightly` does **not** Start payroll. Cloud Run Job **default env has no `BHAGA_ADP_PAYROLL_DRAFT`** (verified 2026-08-24 `gcloud run jobs describe bhaga-daily-refresh`); only the Monday scheduler override sets it. Visible Chromium only with `BHAGA_ADP_HEADED=1`. Next auto: **Mon Sep 7 07:00 CT**. Manual: `python3 -m skills.adp_run_automation.payroll_draft_backend --store palmetto --period-start YYYY-MM-DD --period-end YYYY-MM-DD --no-dry-run --allow-prod-draft --allow-start`.
- **Curated views:** `vw_daily_sales`, `vw_tips_by_hour`, `vw_labor_daily`, `vw_labor_weekly`, `vw_sales_labor_daily`, `vw_employee_hours_summary`
- **Model tables:** `model_daily`, `model_labor_daily`, `model_labor_weekly`, `model_labor_period`, `model_tip_alloc_period`, `model_tip_alloc_daily`, `model_period_summary`, `model_forecast_daily`, `model_solo_hours_daily`
- **Solo-shift premium (Issue #309):** `model_solo_hours_daily` (employee × date solo/team split from `adp_punches` occupancy) + `vw_solo_hours_daily` / `vw_solo_hours_period`. Tunables in `store_config`; keying steps above. `solo_hours + team_hours = total_hours` always. `remote_hours` (migration 072) is a slice of `team_hours` for shifts worked away from the shop — excluded from occupancy, never premium-bearing, annotated in `solo_shift_remote_days`.
- **Pipeline run log:** `pipeline_runs` (migration 016) — one appended row per terminal outcome; queried via `vw_pipeline_runs`
- **Source pull log:** `source_pulls` (migration 017) — one appended row per per-source pull attempt; queried via `vw_source_pulls`
- **Model views (Operator Console / BI contract):** `vw_model_labor_daily`, `vw_model_period_summary`, `vw_model_forecast`, `vw_forecast_accuracy`, `vw_forecast_exclusions`, `vw_pipeline_runs`, `vw_source_pulls`
- **Store UI:** Operator Console (`RUNBOOK.md` §17). BHAGA Analytics Grafana retired Issue #276.
- **Jarvis Development Grafana (PR cost):** https://steadyangelfish2985.grafana.net/d/jarvis-dev-cost-v1/jarvis-development
- **Read-only SA (jarvis-dev Grafana BQ):** `grafana-bq-reader@jarvis-bhaga-prod.iam.gserviceaccount.com` (DataViewer + JobUser)
- **SA key:** stored in Secret Manager secret `grafana-bq-reader-key`
- **API token (jarvis-dev only):** macOS Keychain `grafana-cloud-api-token` / GitHub `GRAFANA_API_TOKEN`
- **GitHub secrets for jarvis-dev sync:** `GRAFANA_API_TOKEN`, `GRAFANA_ORG_SLUG`

### Orchestrator SA IAM (BigQuery) — required, easy to miss

The nightly job runs as `bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com`. For the BQ
mirror steps to work it **must** hold both:

| Role | Why | Grant |
|---|---|---|
| `roles/bigquery.jobUser` | `bigquery.jobs.create` — run any read/write query | `gcloud projects add-iam-policy-binding jarvis-bhaga-prod --member=serviceAccount:bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com --role=roles/bigquery.jobUser` |
| `roles/bigquery.dataEditor` | create/MERGE into the `bhaga` dataset tables | `…--role=roles/bigquery.dataEditor` |

> **Incident (2026-06-03, PR #23).** The SA was missing **both** roles, so every BQ job returned
> `403 Access Denied: …does not have bigquery.jobs.create`. Because `load_bigquery` /
> `materialize_model_bq` are **non-fatal**, the nightly stayed green while the BQ mirror silently
> stopped advancing (Sheets ran ahead by a day). The read path (`core.datastore.read_query`) also
> **swallowed** the 403 into `[]`, so `materialize_model_bq` failed with a misleading
> `max() iterable argument is empty` instead of the real cause. Fixes: granted the two roles;
> `read_query` now **re-raises** access errors (only genuinely-empty / not-found degrade to `[]`);
> `materialize_model_bq` raises a precise breadcrumb when raw is empty. **Symptom to grep for:**
> `bigquery.jobs.create` or `BigQuery access denied` in the Cloud Run job logs.

Verify the roles any time:

```bash
gcloud projects get-iam-policy jarvis-bhaga-prod \
  --flatten="bindings[].members" \
  --filter="bindings.members:bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com" \
  --format="value(bindings.role)" | grep bigquery
```

### Daily cron integration

The nightly pipeline is now **BQ-primary for raw data** (hard cutover, no feature flag):

1. **`load_raw_bigquery` step:** `backfill_from_downloads` (with `BHAGA_DATASTORE=bigquery`) loads scrape
   files directly into BQ raw tables. BQ is the system of record.
2. **`render_raw_sheets` step (non-fatal):** `render_raw_sheet_from_bq` renders raw Sheets as projections
   from BQ (Square/ADP tabs, windowed by `--since gap_start`).
3. **Reviews:** `process_reviews` writes `google_reviews` to BQ; then `render_raw_sheet_from_bq --tabs reviews`
   renders the reviews Sheet tab from BQ (non-fatal).

The model compute is a single BQ-canonical path:
- **`materialize_model_bq`** computes the model from BQ raw into `model_*` tables.
- **`render_model_sheet_from_bq`** incrementally upserts Sheet model tabs from BQ (by natural key, `--since` window).

After model writes, `reconcile_model.py` (non-fatal) compares each Sheet model tab against its BQ table and alerts on drift. See `agents/bhaga/scripts/reconcile_model.py`.

**Recovery retrigger (`/bhaga-cloud refresh <date>`):** When BQ raw data is already present and scrape markers are done, `_prepare_projection_recovery` auto-clears projection step markers if the prior run for that date failed (or a drift probe fails). The retrigger skips OTP/login and re-runs `render_raw_sheets` → `materialize_model_bq` → `render_model_sheet_from_bq` only. Operator Console `/pipeline` shows `recovery_retrigger=TRUE` on such runs; an empty Data Source Pulls list is expected (no new scrapes).

### BHAGA Grafana (retired Issue #276)

Operator Console is the store UI. Do not re-push BHAGA Analytics.

```bash
python3 agents/bhaga/grafana/deploy.py --delete-bhaga-analytics   # uid bhaga-analytics-v1
python3 grafana/jarvis_dev/deploy.py   # PR-cost dashboard only
```

See `agents/bhaga/grafana/README.md`.

### Running SQL migrations

Migrations in `core/migrations/*.sql` are applied automatically:

1. **On merge to `main`** — `.github/workflows/deploy.yml` and operator-console deploy run `ensure_schema()` before rollout, once per store dataset (`bq_dataset` in each store profile).
2. **On every Cloud Run nightly / manual job** — `daily_refresh` calls `ensure_schema()` at startup when `BHAGA_SECRETS_BACKEND=gcp`.

Manual apply (one-off / laptop sandbox only):

```bash
python3 -c "from core.datastore import ensure_schema; print(ensure_schema())"
```

Migrations are idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE OR REPLACE VIEW`, `ADD COLUMN IF NOT EXISTS`). Latest: `019_pipeline_recovery.sql` (`recovery_retrigger` on `pipeline_runs`).

### BQ backfill (one-shot)

Backfills all 11 tables (existing + new raw-parity tables from migration 005):
```bash
BHAGA_DATASTORE=bigquery BHAGA_IMPERSONATE_SA=bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com \
  python3 -m agents.bhaga.scripts.backfill_bigquery --store palmetto
```

To backfill specific tables only:
```bash
python3 -m agents.bhaga.scripts.backfill_bigquery --store palmetto --tables square_kds_daily,square_kds_tickets,adp_earnings,google_reviews
```

To load scrape files directly to BQ (primary path, no Sheet write):
```bash
BHAGA_DATASTORE=bigquery BHAGA_IMPERSONATE_SA=bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com \
  python3 -m agents.bhaga.scripts.backfill_from_downloads --store palmetto
```

To render raw Sheets from BQ (projections, non-fatal):
```bash
BHAGA_DATASTORE=bigquery BHAGA_IMPERSONATE_SA=bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com \
  python3 -m agents.bhaga.scripts.render_raw_sheet_from_bq --store palmetto --since 2026-01-01
```

### Materialize model into BQ (one-shot)

```bash
BHAGA_DATASTORE=bigquery BHAGA_IMPERSONATE_SA=bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com \
  python3 -m agents.bhaga.scripts.materialize_model_bq --store palmetto
```

---

## 15. Labor Forecast (added 2026-06-09)

### Overview

Daily order/item forecasts are BQ-authoritative (since 2026-06-10), replacing the retired `labor_daily_forecast`
Sheet tab. The nightly pipeline (`materialize_model_bq.py`) generates a 30-day forward window and
loads it into `model_forecast_daily` (merge key: `date`). **Future rows** are merged each night — they update until the day passes. **Past rows** are gap-fill-only: backfill rows are only inserted for dates not already present, so historical forecasts are immutable. Each row is tagged with `forecast_model_version` so accuracy tracking knows which model predicted a given day.

**Growth model (wow_median_4wk_v2):** `growth = median` of consecutive same-weekday week-over-week order ratios over the trailing 28 days, clamped to [0.80, 1.20]. Each ratio is a true 1-week step (orders[d] / orders[d-7] for matching weekdays). Pooling ~19 ratios + taking the median is robust to one anomalous week (e.g. holiday). Returns 1.0 when fewer than 2 valid pairs exist.

**AOV auto-exclusion:** `compute_outlier_stats` now also detects anomalously-low Average Order Value days (AOV = net_sales / orders). A robust z-score on daily AOV values (same MAD scheme as order volume) flags comped / heavy-discount days that the order-volume signal would miss (`aov_z < -2.5`). These days are set `exclude_default=True` so the nightly pipeline marks them `forecast_exclude=TRUE`.

### Tables and views

| Object | Type | Description |
|---|---|---|
| `model_forecast_daily` | Table | One row per date: `date`, `forecast_orders`, `forecast_items`, `forecast_generated_at`, `forecast_model_version`, `materialized_at_utc` |
| `vw_model_forecast` | View | Next 30 days with COALESCE(actual@-7d, forecast@-7d) prior-week comparison, % change, `goal_shift_hours`, and `scheduled_hours` (from ADP) |
| `vw_forecast_accuracy` | View | Past forecast days joined to actuals (forecast vs actual orders/items) |
| `vw_forecast_exclusions` | View | Recent 60 days of input rows with `forecast_exclude` flag, reasons, `net_sales`, `aov`, and prior-week comparisons |

### Forecast UI

Forecast vs actual is **not** in Operator Console (Issue #213). BQ forecast pipeline
(`model_forecast_daily`, `vw_model_forecast`, …) still runs nightly. BHAGA Grafana
section 7 is retired with the dashboard (Issue #276).

### Applying the migration (one-time)

```bash
BHAGA_DATASTORE=bigquery BHAGA_IMPERSONATE_SA=bhaga-orchestrator@jarvis-bhaga-prod.iam.gserviceaccount.com \
  python3 -c "from core.datastore import ensure_schema; print(ensure_schema())"
```

Migrations `011`, `012`, `013`, `014`, and `015` are all idempotent. They are applied automatically on deploy and at nightly job startup via `ensure_schema()` (see § Running SQL migrations). After applying, the nightly job will populate `model_forecast_daily` on its next run (or trigger a manual refresh — see §6).

Migration `015` adds `dow` (Mon/Tue/…) to `vw_model_forecast` and zero-gates the prior-week actual (`IF(orders > 0, orders, NULL)`) so failed/closed prior days (orders=0) fall back to that day's stored forecast row instead of showing NULL.

### Forecast nightly cadence

Each successful `daily_refresh` (nightly Cloud Run job at 21:30 CT):

1. **Rebuilds `model_labor_daily`** — re-evaluates outlier flags, `forecast_exclude`, and AOV-based auto-exclusion for all historical operating days. The 5/24 AOV exclusion (`aov_z ≈ -7.0`) becomes `forecast_exclude=TRUE` after the first successful full materialize (requires Sheets/ADP creds that are only available in the Cloud Run environment).
2. **Gap-fills `model_forecast_daily`** — writes forecast rows only for dates not already present (historical rows are frozen, model version preserved). **Today is now included in the forward window**, so the current day always has a forecast row — this acts as the prior-week fallback for next Tuesday's panel-71 `prior_wk_orders`.
3. **Re-scrapes ADP scheduled hours** (current + next week) into `adp_scheduled_daily`; `Scheduled Part Time` in panel 71 updates automatically.
4. **`prior_wk_orders` / `prior_wk_items`** in `vw_model_forecast` reflect the actual from 7 days ago (when orders > 0), falling back to the forecast row for that day (covers today-as-prior-week). So these values evolve each night as more actuals land.
5. **Goal Total Hours** follow directly from `forecast_items × $goal_hours_per_item`, so they update whenever the forecast rows are rebuilt.

### Forecast exclusion override

To flag an anomaly day so it's excluded from the forecast seed: set `forecast_exclude = TRUE` on the
`model_labor_daily` BQ row for that date. The forecaster reads `model_labor_daily` via
`_get_parsed_rows(exclude_flagged=True)` and will skip it on the next run.

### Disabling the forecast step

Set `BHAGA_SKIP_FORECAST=1` in the Cloud Run job environment to skip the forecast load entirely
(e.g. during debugging). The step is non-fatal by default — a failure emits a `WARNING` log and
continues.

---

## 16. BQ as single source of truth (added PR #33, 2026-06-05)

### Principle

BigQuery is the **single source of truth** for all BHAGA data:
- **Scraped raw data** — `square_transactions`, `adp_shifts`, `square_kds_daily`, `square_kds_tickets`,
  `square_item_lines`, `google_reviews`, `adp_earnings`.
- **ADP earnings** — `bhaga.adp_earnings`; the model reads actuals from here (not from GCS XLSX).
- **Operator tunables (config)** — `bhaga.store_config`; replaces the Sheet config tab as the
  authoritative read source (Sheet config tab is now a read-only projection).

**GCS retains only:** browser sessions (`_session/`) and failure evidence (`<date>/evidence/`).
No pipeline code reads data files from GCS.

### Coverage-aware gap resolver

The nightly and windowed backfill use `agents/bhaga/scripts/bq_coverage.py` to determine which
business days are already in BQ and scrape upstream **only for missing days**:

```python
from agents.bhaga.scripts.bq_coverage import SOURCE_COVERAGE, missing_ranges
sq_table, sq_col = SOURCE_COVERAGE["square_transactions"]
gaps = missing_ranges(sq_table, sq_col, data_start, refresh_date)
# gaps = [(gap_start, gap_end), ...] or [] if fully covered
```

If BQ is unavailable (e.g. `BHAGA_DATASTORE` unset), falls back to the legacy
sheet-based `_read_data_window_end_from_sheet` / `compute_gap_window` path.

### Retry-skips-rescrape guarantee

If `load_raw_bigquery` fails (BQ upsert error), `daily_refresh` immediately clears the `square.done`
and `adp.done` Firestore markers so the next retry re-scrapes from upstream with fresh data (rather
than failing with no local files in the ephemeral Cloud Run container).

### `load_raw_bigquery` table isolation + breadcrumb (Issue #338)

`backfill_from_downloads` splits its tables into two classes:

| Class | Tables | On failure |
|---|---|---|
| Tip-critical (fatal) | `adp_shifts`, `adp_punches` | Exit 1. Step fails, downstream model/tips skip, scrape markers cleared. |
| Isolated | `adp_schedule` (scheduled daily/shifts), `adp_liability`, `adp_rates` (wage rates + `adp_earnings`) | Exit 3 (`EXIT_PARTIAL`) with `{"failures": [...]}` in `--result-json`. `daily_refresh` alerts, records the run `failed`, clears `load_raw_bigquery` + `adp_reports` so the next run re-scrapes, **and still runs the model + tip allocation**. |

Every failure prints a greppable one-liner — `BREADCRUMB raw_load_failed source=<s> refresh_date=<d> error=<Type: msg>`
from the loader, and the orchestrator's `RawLoadError` carries the child's root-cause line into the Slack
alert and `pipeline_runs.error` (previously only "returned non-zero exit status 1" / NULL).

`adp_earnings` and `square_kds_tickets` have no unique natural key (two `Bonus` lines on one check;
void + re-issue triples; unnamed KDS tickets in the same second), so they load via
`core.datastore.replace_rows_scoped` — one atomic MERGE that replaces every row for each `check_date`
/ `date_local` in the export. `_merge_rows` now rejects a batch whose differing rows share a merge key
(`DuplicateMergeKeyError`) instead of letting BigQuery reject it or a cross-batch pair silently overwrite.

### Operator tunables — edit via Slack

```
/bhaga-cloud config get <key>          — read a tunable from bhaga.store_config
/bhaga-cloud config set <key> <value>  — update a tunable (audit: updated_by + updated_at)
```

Pipeline reads `store_config` via `core.store_config.get_config(store, key)` — BQ first, Sheet as
fallback while the BQ table is being seeded. After seeding, Sheet config becomes display-only.

> **Texas tub pool (migrations 103–106, Issue #599)** — HQ ships both stores' frozen tubs to the
> Houston walk-in; Houston → Austin runs stay Austin restock actuals (`bhaga.inventory_restock_orders`).
> Pick **Texas** in the store switcher on `/inventory` (offered on that page only; elsewhere it reads
> as Austin). Both tables are the store order table: **Run to Austin** (today's run from the walk-in,
> filling Austin's freezer — `order_reco_max_tubs` in Austin's `store_config` — evenly by days of
> cover, capped at what Houston holds) and **HQ order** (Current Qty = Houston + Austin, Avg/day =
> both stores' Order Assistant Avg/day, one column group per upcoming HQ delivery with its order-by
> date), then the pool movements. HQ estimates are trimmed to fit the Houston walk-in: Houston's
> **Capacity** (`order_reco_max_tubs` in Houston's `store_config`, 360; default 360 if unset) plus the
> tubs in Austin's freezer, water-filled by days of cover like Austin's cap. Pins and actuals are not trimmed.
> HQ deliveries repeat every `hq_every_weeks` from the last recorded one, no sooner than
> `hq_lead_days` from today; each covers the days to the next plus `hq_safety_days`;
> `hq_orders_ahead` deliveries are planned. **Record HQ delivery…** writes
> `bhaga.inventory_pool_deliveries`; the **HQ: every N wks** button writes
> `bhaga.inventory_pool_settings` (defaults 4 weeks, 20, 14, 2). Both tables are append-only and shared
> by both stores (always the default dataset): a correction is a new row and the latest per key wins.
> Read the history with `SELECT * FROM bhaga.inventory_pool_deliveries ORDER BY recorded_at DESC`.
>
> **Texas Restock (migration 105)** — the HQ order table has the same options as Austin's: toolbar **Restock…**
> (add/update actuals, edit estimates = pin tubs per base, move, remove, reset a date) and an editable **Current Qty**
> override (expires once either store files a newer closing). Every delivery group also shows **Days left before**
> (on hand ÷ Avg/day) next to **Left after**. Plan tables `inventory_pool_schedule|pins|qty_overrides` are append-only
> and live in the default dataset. Not ported: CSV/photo import.
>
> **Avg/day and miscounts (migrations 104, 106)** — in a partial-tub store (Austin), a count that jumps
> or dips by a tub and is back the next closing (3 → 5 → 3) is tagged **miscount** in Base usage by day
> and skipped. In a whole-tub store (Houston) stock only rises on a delivery (its restock Actuals, or the
> HQ pool deliveries for the walk-in), so between deliveries the longest non-increasing run of counts is
> kept and every other count is a miscount (JS UDF `inventory_kept_counts`; Ube 5 → 3 → 5 → 3 → 3 → 4 → 3
> drops the 5 and the 4). Migration 106 is a `-- jarvis:script` file (the UDF body has semicolons). Houston's
> `store_config` has `usage_count_whole_tubs = true` (a flat day is real zero use, and use is measured
> across a skipped miscount) and `supplies_store = palmetto` (runs to Austin are not Houston use).
> Deploys apply migrations to every store's dataset (see § Running SQL migrations).

> **`order_reco_max_tubs` (default `120`, Issue #137)** — the freezer capacity ceiling for the
> dual-date Order Recommendation (Grafana panels 81/82). Change it with
> `/bhaga-cloud config set order_reco_max_tubs <N>` — expected to change *seldomly* (only when the
> shop's freezer capacity itself changes, e.g. a bigger freezer), never per-day. Setting it triggers
> an immediate recompute (`cloud/webhook/handler.py::_handle_config_set` dispatches
> `_refresh_order_reco` async). **Capacity is a hard cap per delivery date**: on hand at delivery +
> order ≤ capacity, so pinning more tubs on one base lowers the Estimated bases (the console Order
> tubs drawer previews this live). The recommendation is a MATERIALIZED table, `bhaga.inventory_order_reco`
> — see `agents/bhaga/knowledge-base/DOMAIN.md` § migration 031 for why (BQ query-planning complexity
> limit) and `.cursor/rules/bhaga.mdc` for the full invariant. It is recomputed by
> **one atomic BigQuery procedure, `sp_refresh_order_reco` (migration 081, Issue #350)** — all slots
> in one job, MERGE swap + history + runs row in one transaction, re-checks its inputs fingerprint and
> recomputes if an edit landed mid-run, and records `superseded` (not an error) when a concurrent run
> won. Every recompute is logged append-only (`inventory_order_reco_runs`, `inventory_order_reco_history`,
> `inventory_edit_log`; gate `scripts/check_append_only_history.py`). It is invoked by
> `core.order_reco.refresh_order_reco()` / webhook `_refresh_order_reco` / console
> `requestOrderRecoRefresh` from **five** triggers: (1) the nightly `daily_refresh.py`
> step `refresh_order_reco` (runs after `ingest_inventory`, non-fatal), (2) the restock modal's
> `view_submission` handler after any schedule/orders write, (3) this config-set, (4) Operator
> Console `/inventory` page load when the live inputs fingerprint (`vw_order_reco_inputs_fingerprint`)
> ≠ the last committed run's (`ensureOrderRecoFresh`), and (5) post-merge deploy after
> `ensure_schema` (`deploy.yml` + `operator-console-deploy.yml`). If the tables
> on the dashboard look stale, check which trigger last ran via
> `python3 -m agents.bhaga.scripts.status --store palmetto` (nightly step) or re-trigger manually:
> ```bash
> BHAGA_DATASTORE=bigquery python3 -c "from core.order_reco import refresh_order_reco; refresh_order_reco('palmetto')"
> ```
>
> **Order-reco run ledger (Issue #350).** Did a refresh land, and how long did it take?
> ```sql
> SELECT run_id, status, trigger, requested_by, event_at, capacity, passes, error
> FROM `jarvis-bhaga-prod.bhaga.inventory_order_reco_runs`
> WHERE store = 'palmetto' ORDER BY event_at DESC LIMIT 20
> ```
> `committed.event_at − running.event_at` per `run_id` is commit latency (typically ~20 s; the console
> banner shows p95). Failures log `order_reco_failed run_id=<id>` (console, Cloud Run, webhook) and a
> `failed` row with the BQ error; the banner offers Retry and nothing auto-retries. Who changed an
> input: `SELECT * FROM bhaga.vw_inventory_edit_log WHERE store='palmetto' ORDER BY edited_at DESC`.
> A failed run never changes the live table (the numbers go stale, not wrong). Fix the cause and press
> Retry; there is no rollback flag — revert the PR and redeploy if the procedure itself is at fault.
>
> **Troubleshooting: /inventory On hand / Order tubs look like the wrong delivery date.**
> Fixed in migration 041: live next-date headers were painted onto stale Slot 1/2 rows
> (e.g. TOTAL On hand labeled Jul 23 = 120 with Order tubs = prior restock actuals).
> Each reco row now stores `delivery_date`; combined view joins by date.
> Migration **051** (Issue #215): next dates keep **today CT** until a base
> `inventory_closing_daily` row exists for today (restock-morning visibility without
> evening double-count after closing absorbs received tubs). Migration **052**: planning
> slots expand beyond 2 — cap `order_reco_max_slots` in `store_config` (default **4**);
> `sp_refresh_order_reco` (081) loops every live slot in one job (the legacy path loops
> `tvf_order_reco_slot1` then `tvf_order_reco_slot_n`, then DELETEs prior `refreshed_at`
> generations — 067 write-then-swap).
> Grafana `vw_order_reco_combined` stays dual-slot; Operator Console paints only
> dates whose item Order tubs sum to TOTAL (Issue #261).
> Deploy refreshes reco after schema so prod Operator Console updates on merge.
>
> Optional: `/bhaga-cloud config set order_reco_max_slots <N>` to raise/lower the column cap.
>
> **Restock Friday horizon (Issue #416):** `/inventory` header **Deliveries: Fri · 2 ahead**
> (or `/bhaga-cloud config set restock_delivery_weekday friday` + `restock_horizon_dates 2`)
> keeps ≥2 live schedule dates without weekly manual "Register date only". Automation
> INSERT-only (`updated_by=restock-horizon`). Supplier late/early: **Restock… → Move date**
> (carries Actuals/pins) — the moved delivery replaces its Friday and the next regular Friday
> stays the second date. Holiday with no delivery: **Remove date** — it is never re-added. Friday-evening nightly (after closing) already
> adds the Friday after next. Breadcrumbs: `restock_horizon_added`, `restock_horizon_insert_failed`,
> `restock_horizon_ensure_failed`. Unset weekday = off.

> **`data_window_end` is DERIVED — never stored in `store_config`.** It is computed
> live as `MAX(square_transactions.date_local)` via `core.store_config.resolve_data_window_end()`.
> `set_config()` raises `ValueError` if you attempt to write this key. The review crediting
> pipeline (`process_reviews`), status doctor, and Slack `/bhaga status` all use the derived
> value so the review window always tracks the latest Square data.
>
> **Troubleshooting: reviews held back / window frozen at a stale date.**
> Run: `bq query --project_id=jarvis-bhaga-prod 'SELECT * FROM bhaga.store_config WHERE key="data_window_end"'`
> If any rows appear, a past migration wrote a stale value. Remove it with:
> ```python
> from core.store_config import delete_config
> delete_config("palmetto", "data_window_end")
> ```
> Then retrigger: `/bhaga-cloud refresh <date>` (or `gcloud run jobs execute …`). The next run
> will derive the correct window and release any held-back reviews.

**Seed the BQ config from the current Sheet values (one-time, idempotent):**
```bash
BHAGA_DATASTORE=bigquery python3 - <<'EOF'
from core.store_config import set_config
from agents.bhaga.scripts.update_model_sheet import REVIEW_TUNABLE_KEYS, LABOR_TUNABLE_KEYS, _read_config_value
from core.config_loader import resolve_sheet_id
# read current Sheet values and upsert to BQ
store = "palmetto"
sid = resolve_sheet_id(store, "bhaga_model")
all_keys = list(REVIEW_TUNABLE_KEYS) + list(LABOR_TUNABLE_KEYS)
for k in all_keys:
    v = _read_config_value(spreadsheet_id=sid, store=store, key=k)
    if v is not None:
        set_config(store, k, v, updated_by="seed-from-sheet")
        print(f"  seeded {k} = {v}")
EOF
```

### Apply migration 007 (store_config table)

```bash
BHAGA_DATASTORE=bigquery python3 -c "from core.datastore import ensure_schema; print(ensure_schema())"
```

Expected output: `['007_store_config']` (first run) or `[]` (already applied).

### Post-merge cutover checklist (one-time)

After PR #33 merges and the new image deploys, run the **one-time prod cutover**:
migrations → seed `store_config` → **full-history `--replace` rebuild of raw BQ** (retires the
`square_item_lines` double-count; needs OTP) → verify parity → flip `BHAGA_SHEET_FROM_BQ=1`.

The ordered, copy-pasteable runbook is **[`docs/POST_MERGE_BQ_CUTOVER.md`](docs/POST_MERGE_BQ_CUTOVER.md)**.

**Fresh-scrape `--replace` (`BHAGA_RAW_REPLACE=1`).** TRUNCATE-then-load each raw table so a fresh
full-history scrape owns the whole table. This is the correct mode for the cutover rebuild (and for
the `full-history-bq-sandbox` sandbox scenario) because (a) the scrape is authoritative for the full
window and (b) it sidesteps the MERGE "must match at most one source row per target row" error when a
single scrape batch carries duplicate natural keys (e.g. ADP earnings line-items). **Only ever use it
with a full-history window** — a partial-window `--replace` would TRUNCATE then drop out-of-window
rows. Nightly runs never set it (they MERGE-upsert the coverage gap, idempotent by natural key).

### `square_item_lines` dedupe — why a one-time rebuild, then normal incremental

`line_seq` used to be a file-global row index; it is now a **stable per-group counter**
(`skills/square_tips/transactions_backend.py`). Legacy rows with the old global index (e.g. `3500`)
never collided with new per-group rows (`0`) under the merge key, so prod accumulated ~2× duplicate
item lines. The fix is the one-time Step 3 `--replace` rebuild above; after that, nightly MERGE is
idempotent (re-scrapes hit identical keys) and the model self-heals via `materialize_model_bq`. No
daily wipe. Full reasoning in `docs/POST_MERGE_BQ_CUTOVER.md` § "Why a one-time rebuild".

---

## 17. Operator Console (Issue #132, replaces Grafana as the primary UI)

### What it is

A Next.js app (`apps/operator-console/`) reading/writing the same `bhaga` BQ dataset as
this pipeline, deployed as its own Cloud Run **service** (`operator-console`, not a job) with
`--no-allow-unauthenticated` + Cloud Run **direct IAP** (GA, no load balancer). Operators open the
plain `https://operator-console-…run.app` URL in a browser and sign in with Google — no terminal,
no proxy command. The legacy `gcloud iap oauth-brands` API requires a Google Workspace
organization and is deprecated project-wide (confirmed 2026-07-04), but a custom **"External"**
OAuth client — provisioned once via the Cloud Console's Google Auth Platform + the Cloud Run
Security tab's IAP checkbox — works fine without an org (reversing the earlier "no IAP" pivot; see
`docs/operator-console/PLAN.md` decisions log, 2026-07-05). Grafana **is retired for BHAGA Analytics** (Issue #276); the console is the operator UI
(navigation, goal tracking, write-backs). Jarvis Development Grafana remains for PR cost.

### Health banner (2026-09)

Every page renders a server-derived health banner (`components/shell/HealthBanner.tsx` in the root
layout, backed by `lib/bhaga/health.ts`). It shows the breaker state — including whether the halt is
model-scoped, in which case raw ingest is still running — and, failing that, whether the data window
has stopped advancing, naming the date the figures stop at. Derived on the server so it is identical
for every viewer: pipeline health is a property of the system, not of a session. It is computed from
the Firestore `_pipeline_state` doc (read over REST with ADC — the console has no Firestore SDK) plus
the later of `MAX(date)` from `model_daily` and the day before the latest `pipeline_runs` row with
`status = 'success'` — a closed day adds no model row, so the model alone flagged the Oct 31 + Nov 1
closure as stale (2026-11-02). A healthy system shows no banner; a failed health lookup says
"unknown" rather than implying health. This exists because on 2026-09-07 the console rendered
six-day-old numbers as though they were current.

The payroll Tip Exemptions **Update** button is disabled while a `bhaga-daily-refresh` execution is
live (`hasRunningBhagaJob()` at render), since applying exemptions queues a model recompute that the
server would refuse anyway.

### Query cache (2026-10)

Page renders read BigQuery through one shared read-through cache in Firestore
(`apps/operator-console/lib/bq/cache/`, design in `docs/operator-console/ARCHITECTURE.md` §15).
A cached result is addressed by a version counter for every table and view the query reads.
**Any** write to `bhaga` — nightly, Slack, console, a manual `bq` fix, a future webhook — moves
those counters: the console's own writes before the save returns, everyone else's via the
BigQuery audit log → log sink `bhaga-bq-writes` → Pub/Sub subscription `console-cache-versions`
→ `bhaga-webhook` `POST /cache/bq-write` (OIDC as `console-cache-push@`), within seconds.
Server actions (status polls, writes) always read live.

| Need | Do |
|---|---|
| Is it serving? | `GET /api/cache-stats` (IAP-signed-in): hit/miss counts, recent reads (query id, ms, tables — no row data), store state |
| Is the change feed alive? | Firestore `console_cache_meta/audit_feed.last_event_at` (last push); `console_cache_versions/<table>.source` (`audit-log` / `console`); webhook logs `console_cache_bump docs=<…>` |
| Prove an outside write lands | `bash scripts/console_cache_probe.sh` (Cloud Shell): `bq` INSERT into `bhaga.console_cache_probe`, prints how long until `console_cache_versions/console_cache_probe` moves; then `GET /api/cache-probe` on the console shows the new row |
| Prove cached == live | `?cache=verify` on any page → `verify-match` / `verify-diff` in `/api/cache-stats`; a diff also logs `console_cache_verify-diff sql=<id> tables=<…>` |
| Time a page without it | `?cache=off`; previews: `python3 apps/operator-console/scripts/cache_benchmark.py --branch preview/<name>` (or `--pr N`) |
| Turn it off / on | On by default. `gcloud run services update operator-console --region us-central1 --update-env-vars CONSOLE_QUERY_CACHE=off` (config change, no deploy; unset or `=on` to restore). Previews set the env from whether subscription `console-cache-versions` exists |
| Provision / repoint the feed | `bash scripts/provision_console_cache.sh prod` from Cloud Shell (idempotent: topic, sink + publisher grant, push SA, subscription, Firestore TTL on `console_query_cache_entries.expire_at`, `datastore.user` for the console SA, `CACHE_PUSH_*` env on bhaga-webhook). `sandbox` mode builds a private `bhaga-webhook-cachepv` from the checkout for pre-merge proof; `prod` deletes it, runs `console_cache_probe.sh` and, if the bump lands, sets `CONSOLE_QUERY_CACHE=on` on operator-console (redundant once the code default is on, still the enable step) |

Breadcrumbs: `console_cache_store_unavailable op=<…>` (Firestore down → reads go to BigQuery for
60 s, never stale), `console_cache_error`, `console_cache_push_unconfigured` (webhook returns 503 so
Pub/Sub keeps the message), `console_cache_push_malformed`.

Full design/build docs: [`docs/operator-console/`](docs/operator-console/) (`PLAN.md` — living plan
+ decisions log + milestones; `ARCHITECTURE.md`; `EXECUTION.md` — step-by-step; `COST.md`).
App-level dev loop: [`apps/operator-console/README.md`](apps/operator-console/README.md).

### Deploy

Automatic on push to `main` touching `apps/operator-console/**` via
[`.github/workflows/operator-console-deploy.yml`](.github/workflows/operator-console-deploy.yml):
builds the container, applies any pending `core/migrations/*.sql` (same runner as this pipeline —
`core.datastore.ensure_schema()`), deploys `--no-allow-unauthenticated --iap --min-instances=1`
(Issue #175 cold-start mitigation), then **`gcloud run services update-traffic … --to-latest`**
so sticky tags never leave the new revision at 0% (Issue #240), then grants
`roles/iap.httpsResourceAccessor` to each operator account. No manual deploy step. `--iap` is
idempotent against the one-time Console-only provisioning below — it does not redo it.

**Open tabs across deploys** (Issue #401): the build passes `NEXT_DEPLOYMENT_ID=<sha>` and
`NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` from Secret Manager `operator-console-server-actions-key`, so
Server Action ids stay the same across deploys and a tab opened before a deploy can still click
unchanged buttons. A changed or removed action on an old tab shows "The console was updated since
this page loaded — reload…" (`useConsoleAction`); nothing ran. Log signature:
`Failed to find Server Action "<id>"`. Adding a new key version invalidates every open tab once.

**Pre-merge preview** (Issue #384): every PR touching `apps/operator-console/**` gets its own
service `operator-console-pr<N>` from
[`.github/workflows/operator-console-preview.yml`](.github/workflows/operator-console-preview.yml)
— prod runtime SA, prod BQ, `CONSOLE_PREVIEW=1` (every non-GET refused with 403, Preview badge),
`--iap` with the prod service's IAP policy copied, so the same Google accounts sign in (plus the CI
identity on the preview only, for the `smoke` job: every mobile menu tap on the real preview in
iPhone WebKit). `IAP_SERVICE_NAME` is the preview's own name — the IAP JWT audience is per service,
so the prod default would fail identity on the preview. A sticky
PR comment carries the URL and `/home` + `/inventory` screenshots. Deleted on PR close; an hourly
sweep removes any preview whose PR is no longer open. **Access sandbox:** every preview (PR or
branch) saves access to its own `bhaga.console_access_grants_<tag>` table (created from migration
090, 7-day expiry renewed per deploy) and edits its own IAP sign-in list, so `/access` can be tried
end to end without touching prod grants — `POST /api/access` is the one write `CONSOLE_PREVIEW=1`
lets through, and only when `CONSOLE_ACCESS_TABLE` is not the prod table.

**Unreleased scheduling rules in a preview:** the live console cannot read settings it has no code for (its Labor page
would fall back to default rules), so never save them to `labor_schedule_rules` before the release. Copy that table to
`labor_schedule_rules_<tag>` in **both** `bhaga` and `bhaga_houston` (`<tag>` as in the access table), add a version
there and re-push: the workflow sets `CONSOLE_RULES_TABLE`, which only a preview reads. Give the copies an expiry.

**Pre-PR branch preview** (Issue #415): push a short `preview/<issue>-<slug>` (that prefix opens
no PR; the WIF token subject carries the ref and GCP caps it at 127 bytes, so long names fail auth
with `size of mapped attribute google.subject exceeds the 127 bytes limit`) to get the same
read-only IAP service, `operator-console-pv-<slug>-<hash>` (`python3 scripts/console_preview.py
--branch preview/<issue>-<slug> --print-service`), URL in the workflow run summary. It lives at
most 24 h (label `expires`, hourly sweep), and is deleted when the branch is deleted or when a PR
whose branch starts `<prefix>/<issue>-` deploys its own preview (label `issue`). Respawn: re-push
(`git push origin :preview/<name> && git push origin HEAD:preview/<name>`). Never deploy a branch onto `operator-console`
itself: a revision's env becomes the service template (`/prod-ops` refuses `CONSOLE_PREVIEW`).
Cloud Agent prod access: `/prod-read` + `/prod-ops`
([docs/contributing/dev-anywhere.md](docs/contributing/dev-anywhere.md)). Every `/prod-ops` op runs at once,
with no operator approval (Environment `prod-auto`; audit trail in its deployments and the PR reply, which
labels the op `safe` or `changes-prod`). The operator's only gate is PR approval.
`/prod-ops run-job` waits until the Cloud Run job's image tag matches `main` HEAD (polls deploy.yml;
escape hatch `PROD_OPS_SKIP_DEPLOY_WAIT=1`) so a post-merge comment cannot race and run yesterday's
container. `/prod-ops run-job-pr
bhaga-daily-refresh …` runs a PR's code once on a temporary copy of the job (`bhaga-daily-refresh-pr<N>`,
deleted after the run; a failed execution prints its status before the delete — never its log lines,
which carry names and wages; read those with `/prod-read logs --job bhaga-daily-refresh-pr<N>`; if `prod-ops` prints `BREADCRUMB prod_ops cleanup failed`, run
`gcloud run jobs delete bhaga-daily-refresh-pr<N> --region us-central1`). CI also gates
`` `{fq(...)}` `` double-wraps (`check_fq_no_double_backticks.py`) and any `gcloud logging read` /
`textPayload` dump in `prod_ops` or workflows (`check_no_public_job_logs.py`).

### One-time IAP provisioning (Console-only, cannot be scripted)

Three Console steps, done once per project (already done for `jarvis-bhaga-prod` — see
`docs/operator-console/PLAN.md` decisions log, 2026-07-05 + 2026-07-26):
1. **Google Auth Platform branding** — `console.cloud.google.com/auth/overview` → "Get started" →
   App name "Palmetto Operator Console", **External** audience (Internal is greyed out — no
   Workspace org), any contact email you're signed in as.
2. **Enable IAP on the Cloud Run service** — service → **Security** tab → check
   **Identity Aware Proxy (IAP)** alongside IAM → Save. Google auto-creates the OAuth client tied
   to the branding above; no manual client creation.
3. **Publish Audience to In production** — `console.cloud.google.com/auth/audience` →
   **Publish app** → Confirm. Leave publishing status at **In production** (not Testing).
   Testing-mode External apps force short-lived grants and frequent re-consent; on iPhone
   Chrome that re-consent leg (`accounts.google.com/.../signin/oauth/consent`) has been
   observed to 500 after idle, requiring a manual refresh. Production status removes that
   churn. No Google verification is required while Data Access stays on non-sensitive
   scopes only (IAP's openid/email/profile). Do **not** click "Back to testing".

Steps 1–2 only need to happen again if the branding/OAuth client is ever deleted. Step 3
is a one-click publish; re-check it if login starts failing after idle again.

### Accessing the console (Cloud Run direct IAP — browser sign-in)

**Sole operator URL (Issue #208):**
`https://operator-console-887772634501.us-central1.run.app`

Expected behavior every time: if you already have a valid IAP session, the console loads; if
not, Google shows available accounts → tap an allowlisted account → console. Two layers:
IAP IAM (`roles/iap.httpsResourceAccessor`) decides who can sign in; the console's own
per-person grants decide which pages and sections they see (Access page, below).

Do **not** use the Cloud Run hash host (`operator-console-4yl5izovxq-uc.a.run.app`) and do
**not** mix the two hosts across visits. IAP session cookies are host-scoped (`__Host-GCP_IAP_*`);
crossing hosts mid-login forces a second OAuth and is the root of mobile account-picker /
Error-code-9 loops. The app intentionally does **not** 302 between hosts after IAP (that bounce
was removed in Issue #208).

**IAP login diagnostics (Issue #194 / #208)** — failures on Google/IAP often never reach Cloud Run:

1. **Data Access audit logs** for `iap.googleapis.com` (project IAM auditConfigs) — enable once:
   ```
   gcloud projects get-iam-policy jarvis-bhaga-prod --format=json > /tmp/policy.json
   # merge auditConfigs for iap.googleapis.com DATA_READ + DATA_WRITE, then:
   gcloud projects set-iam-policy jarvis-bhaga-prod /tmp/policy.json
   ```
2. **Cloud Logging** greppable `event=iap_auth` / `iap_hash_host_hit` from the console service
   (hash hits are logged only — not redirected).
3. **BQ** `jarvis_dev.console_iap_events` — success beacon after sign-in; fail reports via:
   ```
   curl -sS -X POST https://bhaga-webhook-4yl5izovxq-uc.a.run.app/diag/console-iap \
     -H 'content-type: application/json' \
     -d '{"url":"<failing URL>","host":"accounts.google.com","ua":"<UA>","note":"mobile 400"}'
   ```
   Optional shared secret: set `CONSOLE_IAP_DIAG_TOKEN` on the webhook and send
   `X-Console-Iap-Diag-Token`. Rate-limited by IP+UA.
4. Idle-sim evidence harness: `python3 apps/operator-console/scripts/iap_idle_sim.py --email …`
   (clears IAP cookies, keeps Google session, asserts chooser → allowlisted tap → console).

Mutating controls (restock, tip exemptions, goals, accounting writes, usage-day overrides, …) use the shared
`useConsoleAction` feedback shell; order-reco refresh after restock/capacity/usage overrides is a
`sp_refresh_order_reco` CALL submitted without waiting (Issue #350; pre-#350 it was a Cloud Run Job),
so the click path stays responsive
and the page-level status banner follows the run.

**Granting, narrowing or removing access — the Access page (`/access`, owners only).**
Owners (`CONSOLE_OWNER_EMAILS`, default `adi@mypalmetto.co,aditya.2ky@gmail.com`) always have
full access and are the only people who see `/access` or the **Manage access** button in every
page header. From either place: add a person by Google email, give the whole page or pick
sections, or remove them. Seeing a section means they can use its buttons (each server action
checks `access` keys in `lib/actions/registry.ts`); hidden sections are never rendered or sent to
the browser. **View as** (top bar on every page, or the eye on an `/access` row) shows the console
exactly as that person sees it, on the page you're on (blue strip with a person switcher, **Exit**). The person drawer offers starting points (`lib/access/presets.ts`:
Everything, Store manager, Shift lead, Inventory only) that can then be tweaked per section, and
each save's toast has **Undo** (restores the previous grant as a new version). **Unreviewed**
people signed in before access was managed here and follow `CONSOLE_ACCESS_DEFAULT`.

- **Storage:** append-only `bhaga.console_access_grants` (migration 090) — every save is a new
  version (who, when, note); the newest is live, the rest is the history shown on `/access`.
  Grants are cached 30 s per instance, so another instance can lag a save by up to 30 s.
- **Google sign-in follows the grant:** saving someone with any page adds
  `roles/iap.httpsResourceAccessor` for them on this service; saving with no pages (or **Remove
  access**) revokes the grant and removes that binding (`lib/access/iap.ts`, breadcrumb
  `console_access_iap`). The runtime SA holds `roles/iap.admin` on this one IAP resource (granted
  by the deploy workflow). If that update fails the console grant still saves and the toast says
  so (log `console_access_iap_sync_failed`); fix with the `gcloud` commands below.
- **People with nothing saved** follow `CONSOLE_ACCESS_DEFAULT` (prod is `none` since 2026-12-31; `full`, the code's default, keeps the
  pre-#access behavior: everyone who can sign in sees everything; `none` = nothing until granted).
  They show as **Not set** on `/access`. Both env vars are runtime config:
  `gcloud run services update operator-console --region us-central1 --project jarvis-bhaga-prod --update-env-vars CONSOLE_ACCESS_DEFAULT=none`.
- **Fails closed:** if the grants table can't be read, non-owners get an "Access check
  unavailable" page and every action is refused (log `console_access_store_failed`); owners are
  unaffected. Denied actions log `event=console_access_denied`.

Fallback / bulk (sign-in only — does not change page access):
```
gcloud iap web add-iam-policy-binding \
  --resource-type=cloud-run --service=operator-console --region=us-central1 --project=jarvis-bhaga-prod \
  --member=user:NEW@EMAIL --role=roles/iap.httpsResourceAccessor
```
Deploy also re-asserts the owners from `.github/workflows/operator-console-deploy.yml`
(`adi@mypalmetto.co`, `aditya.2ky@gmail.com`; `lindsay@mypalmetto.co` removed 2026-10-06 after the
account was deleted). Each grant is soft: an account that no longer exists logs a `::warning::` and is
skipped, so the rest are still granted and the deploy stays green. Grants made by hand or from
`/access` are untouched by deploys.
Any Google account works — no domain restriction. IAM changes
can take up to a couple of minutes to propagate; if a just-granted account still sees "no access",
visit `<service-url>?gcp-iap-mode=CLEAR_LOGIN_COOKIE` to force IAP to re-check the current session
against the latest policy instead of a cached session decision. Revoke with
`gcloud iap web remove-iam-policy-binding` (same flags).

### Operating

- **Identity:** the signed-in operator's email is available server-side via
  `lib/auth/identity.ts::operatorEmail()`. IAP forwards the caller's email in the plain
  `X-Goog-Authenticated-User-Email` header (trustworthy because only the IAP service agent holds
  `run.invoker` on the Cloud Run service — end users hold `roles/iap.httpsResourceAccessor`
  instead, never direct invoker), and additionally signs a JWT in `X-Goog-IAP-JWT-Assertion`.
  `operatorEmail()` verifies that JWT via `google-auth-library` (`OAuth2Client.getIapPublicKeys()` +
  `verifySignedJwtWithCertsAsync()`) against the direct-Cloud-Run-IAP audience format
  `/projects/{PROJECT_NUMBER}/locations/{REGION}/services/{SERVICE_NAME}`, and requires the JWT's
  `email` claim to agree with the plain header before trusting either — so a header-forwarding
  misconfiguration can't silently downgrade this to an unverified header. Used as `updated_by` on
  every write, same field the Slack `/bhaga-cloud` commands stamp. Local dev has no IAP headers at
  all — `BYPASS_IAP_EMAIL` in `.env.local` stands in.
- **Caching:** every page uses `export const dynamic = "force-dynamic"`, never `revalidate` —
  Next's Full Route Cache would otherwise serve a cached render at the CDN edge to a new
  unauthenticated caller regardless of Cloud Run's IAM check on *that* request (found + fixed
  2026-07-05 while re-locking the preview after the temporary public-access review window).
- **Write parity with Slack:** every console write in `lib/bq/writes.ts` mirrors the exact
  MERGE/DELETE/INSERT statement `cloud/webhook/handler.py` uses for the equivalent Slack command
  (restock, training, config/goals) — the two paths converge on identical rows, never diverge.
- **New table (M4):** `recognition_bonuses` (migration `033_recognition_bonuses.sql`) — manual
  per-employee bonus, separate from the automated `vw_review_bonus_detail` (migration 026).
- **Plaid Accounting (Issue #158):** migration `037_plaid_transactions.sql` (`plaid_items`,
  `plaid_transactions`, `vw_plaid_spend_by_category_daily`). Home **Goal and Tracking** rows:
  net sales, part-time labor %, total labor %, prep p95 (`goal_kds_p95_min`), bases at risk
  (`goal_bases_at_risk_max`). Accounting page is linked-bank feed only (money in / out / cash
  flow + Palmetto taxonomy #160); Square net sales are not mixed on that tab. Link/sync via
  console; incremental via `bhaga-webhook` `POST /plaid/webhook`
  + `POST /plaid/sync` (shared `PLAID_SYNC_TOKEN` / sandbox trigger token). Skill:
  `skills/plaid_api/`. Env on console + webhook: `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV`.
  **Required on console:** `PLAID_WEBHOOK_URL=https://bhaga-webhook-4yl5izovxq-uc.a.run.app/plaid/webhook`
  (set in `operator-console-deploy.yml`; without it, Link creates Items with an empty webhook and
  Accounting freezes until Manual Sync — Issue #220). After Link (or for an existing Item), ensure
  Plaid `item/get.webhook` matches that URL (`skills.plaid_api.sync.update_item_webhook`).
  **Ingest layers:** (1) Plaid TRANSACTIONS webhook → `/plaid/webhook` (primary),
  (2) best-effort `plaid_sync` catch-up inside `daily_refresh` on `bhaga-nightly` (no dedicated
  Plaid Cloud Scheduler), (3) Manual **Sync now** on `/accounting` for backfill / last resort.
  Access tokens: Secret Manager `plaid_access_token_<item_id>`.
  **Category history (Issue #593, migration 102):** every change to a category rule, a
  taxonomy node or a transaction's override — from the console or from
  `skills/plaid_api/category_changes.py` — appends a row to `plaid_category_edit_log`
  (`entity`, `entity_id`, `action`, `old_value`, `new_value`, `edited_by`, `source`) in that
  store's dataset. Never update or delete it (`check_append_only_history.py`). To see what a
  rule used to be: `SELECT edited_at, action, old_value, new_value, edited_by FROM
  bhaga.plaid_category_edit_log WHERE entity = 'rule' AND entity_id = '<id>' ORDER BY edited_at`.
  Batch changes per store and catch-all rules on Plaid's category code: `skills/plaid_api/README.md`.
  The 2026-12-06 cleanup left `plaid_transactions_bak_i593`, `plaid_category_rules_bak_i593` and
  `plaid_taxonomy_nodes_bak_i593` in `bhaga` and `bhaga_houston` (state before it); drop them once
  the operator has signed off the categories.
  **Current env:** `PLAID_ENV=production` (cutover Issue #168). Production `plaid_secret`
  in Secret Manager; sandbox Platypus Item/txns purged before Chase Link. Ops:
  (1) rotate `plaid_secret` to the dashboard Production secret,
  (2) ensure both `operator-console` and `bhaga-webhook` have `PLAID_ENV=production`,
  (3) `purge_item(store, item_id, dry_run=False)` for any leftover sandbox Item,
  (4) operator Links Chase once on `/accounting`, then Sync.
  Retire a sandbox Item: `BHAGA_DATASTORE=bigquery python3 -c "from skills.plaid_api.sync import purge_item; print(purge_item('palmetto', '<item_id>', dry_run=False))"`.
  **Link note:** production Plaid rejects emails in `user.client_user_id` — console passes a
  SHA-256 opaque id derived from the operator email (sandbox was permissive). Desktop Link uses
  Chase OAuth via **popup → opener** (do not set `PLAID_REDIRECT_URI` while the console is behind
  Cloud Run IAP — a redirect to `/accounting/oauth` never reaches the app). Allow popups; keep the
  Accounting tab open. Prefer **Continue without phone number** on the Plaid phone pane (phone OTP
  is optional returning-user UX, not Chase auth). Optional later: a non-IAP return URL +
  `PLAID_REDIRECT_URI` for mobile webviews.
  **Preflight before asking the operator to Link (dashboard + API):** (1) Link Customization →
  Data Transparency has ≥1 published use case (empty use cases → Link `INTERNAL_SERVER_ERROR` /
  "Something went wrong"); (2) OAuth institutions shows Chase **Enabled**;
  (3) `PLAID_ENV=production` + production secret on console; (4) `/link/token/create` → 200;
  (5) agent smoke on `/accounting`: Link → skip phone → Chase → "Continue to login" opens
  `secure.chase.com` popup (stop before bank credentials).
  **Gotcha:** Node BigQuery client requires explicit `types` for null query params — without
  them, post-Link `upsertPlaidItem(institution_name=null)` throws and the UI shows a generic
  Server Components digest (access token may already be in Secret Manager; recover via
  `skills.plaid_api.sync.sync_item` after inserting `plaid_items`). After creating
  `plaid_access_token_<item_id>`, grant `secretAccessor` to the console compute SA +
  `bhaga-orchestrator` (code does this on create; Sync now 403s without it).
  **Accounting Phase A (#168):** migration `044_plaid_internal_flag.sql` adds `is_internal` on
  `plaid_transactions` and excludes internals from `vw_plaid_spend_by_category_daily`. Console
  Money out / Plaid earned + category rollup follow table column filters and skip internals.
  **Accounting Phase B (#160):** migrations `045_plaid_taxonomy_rules` + `046_plaid_spend_view_effective`
  — Palmetto taxonomy nodes, Copilot-style `plaid_category_rules`, effective category columns on
  txns (`category_id` / overrides). Operator-facing Category/Subcategory replace PFC (PFC columns
  remain for debug). Live seeds are **not in git** — `PLAID_TAXONOMY_SEED_DIR` or
  gitignored `local/plaid-taxonomy-seed/` +
  `python3 -c "from skills.plaid_api.taxonomy_seed import seed_taxonomy, extend_corpus_rules; …"`.
  Reapply: `from skills.plaid_api.categorize import reapply_categories` or console **Reapply rules**.
  Incremental sync (console Sync + webhook `sync_item`) categorizes upserted rows without clearing
  overrides. View groups by effective category label (alias `pfc_primary` kept for Home sum).
  (checking↔own card payments auto-flagged; operator can Mark/unmark). Click PFC category for
  a short definition sheet. Custom taxonomy / rule engine remains Issue #160.
- **Accounting cash flow forecast (Issue #600):** migration `107_cashflow.sql`. At Monthly grain the
  rest of this month + 6 months are hatched bars with a 90% whisker (±1.645·√Σsd²) for Austin, Houston
  and Texas (store switcher → Texas). Lines: deposits and payroll as ratios of the Labor page's weekly
  sales / labor cost; HQ frozen orders from the Texas reorder rule, each delivery split by each store's
  share of the tubs it would use at the forecast orders a day (`hq_split_austin_pct` only when the pool
  can't be planned), paid `hq_terms_business_days` after delivery unless an estimate replaces the line
  (`ovr:<lineId>:<n>`); dry goods every `dry_goods_every_months`; sales tax as a share of last month's
  sales; recurring bills detected in the bank or entered as rules; Houston borrows Austin's ratios with a
  wider band until it has two open months. Estimates, rules and settings are append-only
  (`cashflow_estimates|rules|settings`, latest per id wins; delete = a `deleted` row). Nightly snapshot:
  `.github/workflows/cashflow-snapshot.yml` (04:40 UTC, `workflow_dispatch` to re-run) runs
  `apps/operator-console/scripts/cashflow-snapshot.ts` with WIF and logs
  `cashflow_snapshot ok date=… rows=21`; check with
  `SELECT * FROM bhaga.cashflow_forecast_snapshots ORDER BY recorded_at DESC LIMIT 21`.
  The Track record compares each closed month with the last snapshot saved before it began.
  **Plan the months ahead** (page state, never saved) re-runs the same forecast with what-ifs: orders a
  day and labor (% of sales or hours a week) per store and month, average order, food & supplies (% of
  sales or $ a week), and $ a month for each bill or category's other spend; **Hit a goal** bisects one
  lever to a target average month.
- **New goal keys:** `goal_net_sales_weekly`, `goal_net_sales_monthly`,
  `goal_hourly_labor_pct_max`, `goal_labor_pct_max`, `goal_kds_p95_min`,
  `goal_bases_at_risk_max` (plus legacy food-cost / on-time / runway keys kept for Slack) — all in
  `store_config`, edited via Home → Goal and Tracking drawer.
- **Troubleshooting a stuck write:** every write function in `lib/bq/writes.ts` is a plain
  parameterized query — reproduce it directly against BQ (see `docs/operator-console/PLAN.md`
  decisions log for two real bugs already caught this way: a row-sanitizer that corrupted any
  column literally named `value`, and an INT64-vs-FLOAT64 TVF param mismatch).
- **Local dev against live BQ:** `apps/operator-console/README.md` § Local development
  (`gcloud auth application-default login`, `BYPASS_IAP_EMAIL` for local identity).

---

## Tesla Aladdin garage (Dhanno → Big Peach)

Always-on Cloud Run worker. **One instance only** (`min=1`, `max=1`, `--no-cpu-throttling`).
A second copy would double-open the door.

| | |
|---|---|
| Service | `tesla-aladdin-garage` (`us-central1`) |
| Image | `us-central1-docker.pkg.dev/jarvis-bhaga-prod/jarvis-images/tesla-aladdin-garage` |
| VIN | `TESLA_VIN` (Dhanno) |
| Partner domain | `35.239.192.226.sslip.io` (public key on :443; cars mTLS :8443) |
| Door | Big Peach `ALADDIN_DEVICE_SERIAL=F0AD4E3E7403` / `ALADDIN_DOOR_INDEX=1` |
| Home | `HOME_LAT` / `HOME_LON` · enter **300 m** · hysteresis 80 m (exit 380 m) · cooldown 600 s. Radius is **runtime config**: Firestore `config.enter_m` wins, `cloud/tesla_aladdin_garage/geofence.json` is the bootstrap seed, `GEOFENCE_ENTER_M` env is ignored. `/health` reports `enter_m_source`. |
| Telemetry delta | `LOCATION_MIN_DELTA_M=40` — metres between Location publishes. **Deploy-time only** (workflow-scope env in the deploy YAML, consumed by both the Cloud Run env and the signed-config step). Takes effect only when the "Signed fleet_telemetry_config" step reports `http=200`; that step is `continue-on-error`, so a green deploy alone does not prove it landed. |
| Persist | Firestore named DB `garage` (`GARAGE_FIRESTORE_DB=garage`), collection `tesla_aladdin_garage`. BHAGA stays on `(default)`. Do **not** set `FIRESTORE_DB=(default)` on Cloud Run — REST double-encodes it to `400 Invalid database id %28default%29`. Usage falls back in-memory if persist fails. |
| Live | `ALADDIN_DRY_RUN=0` |
| Aladdin auth | Cognito AccessToken TTL **24 h**. Client re-logins before expiry and once on HTTP 401 (`skills/aladdin_connect`). Recurring `open_error` with `HTTP 401 .../devices` after #310 means a real credential problem, not expiry. |
| Notify | `aditya.2ky@gmail.com` (`GARAGE_NOTIFY_TO`). **Only the deployed service emails** — `K_SERVICE` (Cloud Run) or `GARAGE_NOTIFY_FORCE=1` required, else `skip reason=notify_not_deployed`. A repeat of "0 m from home (enter 400 m)" mail means someone ran the garage unit suite in a shell with `GARAGE_GMAIL_*` exported (Issue #316), not a real crossing. **Email only** a real live `opened`. Simulated enter, already-open, and `open_error` are log-only (`skip reason=notify_quiet`). Simulate while Tesla is already inside the fence is `skip_already_inside` (no open, no mail). Subject of the remaining mail includes Tesla metres-from-home and Tesla Fleet month spend vs the **$10** developer discount (Jarvis-counted Data/streaming; Tesla has no usage API). |
| Notify creds | `GARAGE_GMAIL_CLIENT_ID` / `_SECRET` / `_REFRESH_TOKEN` (from `gmail-client-id`, `gmail-client-secret`, `gmail-refresh-token`). Garage-scoped on purpose: pup-watch mails from the bare `GMAIL_*` names, and the garage has **no** fallback to them, so neither service's shell can drive the other's mailer (Issue #316). `GET /health` → `notify.configured` / `notify.unscoped_present` reports which names the live revision actually mounted — `configured: false` with `unscoped_present: true` means a stale rollout is still passing the bare names and no real open will mail (also logged as `skip reason=notify_unconfigured`). |
| Admin | Secret `garage-admin-token` → header `X-Garage-Token` |
| Proving a deploy **before** it serves traffic | A credential rename or env change here fails *silently* (the sender logs `notify_unconfigured` and no real open ever mails), and the only true e2e — `POST /simulate/enter` — physically opens Big Peach. Verify on a zero-traffic tagged revision instead, with the worker loop off so it cannot reach the door: `gcloud run deploy tesla-aladdin-garage --image <branch image> --no-traffic --tag <name> --set-env-vars "GARAGE_WORKER=0,ALADDIN_DRY_RUN=1,GARAGE_PERSIST=0,…" --set-secrets "GARAGE_GMAIL_*=…"`, then `curl -sS "https://<name>---<service-host>/health" -H "X-Garage-Token: $GARAGE_ADMIN_TOKEN"` and read the `notify` block. 100% of traffic stays on the serving revision throughout (`--format='value(status.traffic)'` to confirm). Delete the revision when done. |

```bash
# Health (last event, enter_m, persisted Firestore snapshot)
curl -sS "$URL/health"

# Live Tesla distance from home (does not open the door)
curl -sS "$URL/location" -H "X-Garage-Token: $GARAGE_ADMIN_TOKEN"

# Simulate enter → OPEN Big Peach (live; cooldown 600 s; no Gmail).
# If last Tesla metres are already ≤ enter_m this returns skip_already_inside (no open).
curl -sS -X POST "$URL/simulate/enter" -H "X-Garage-Token: $GARAGE_ADMIN_TOKEN"

# Radius: no deploy needed. Applies immediately and survives restarts.
curl -sS -X POST "$URL/config" -H "X-Garage-Token: $GARAGE_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"enter_m": 300}'
curl -sS "$URL/health"   # confirm enter_m + enter_m_source=firestore
# 400 invalid_radii = outside 50-2000 m. 503 config_not_persisted = Firestore write failed,
# the change did NOT stick; fix persistence before trusting the value.
# geofence.json is only the seed for a fresh instance with no Firestore config.

# Re-auth if needs_reauth=true (add the callback URL on the Tesla app first)
open "$URL/oauth/tesla"

# Logs (greppable skip/open/fail)
gcloud run services logs read tesla-aladdin-garage --region us-central1 --limit 50 \
  --format='value(textPayload)' | grep tesla-aladdin-garage
```

One-time secrets (values from `local/tesla-aladdin-garage.env`; never commit). **Not from a
Cursor Cloud Agent** unless `gcp_access_probe.py` prints `surface=adc_ready`. Canonical
recipe: [docs/contributing/gcp-access.md](docs/contributing/gcp-access.md) B.

```bash
python3 scripts/gcp_access_probe.py   # must be adc_ready
set -a && source local/tesla-aladdin-garage.env && set +a
python3 scripts/secret_manager_put.py --secret tesla-fleet-client-id --from-env TESLA_CLIENT_ID
python3 scripts/secret_manager_put.py --secret tesla-fleet-client-secret --from-env TESLA_CLIENT_SECRET
python3 scripts/secret_manager_put.py --secret aladdin-connect-username --from-env ALADDIN_USERNAME
python3 scripts/secret_manager_put.py --secret aladdin-connect-password --from-env ALADDIN_PASSWORD
# If TESLA_REFRESH_TOKEN is empty, put a placeholder then finish via /oauth/tesla
python3 scripts/secret_manager_put.py --secret tesla-fleet-refresh-token --from-env TESLA_REFRESH_TOKEN
python3 scripts/secret_manager_put.py --secret garage-admin-token --data-file /path/to/admin.token
```

Deploy: `.github/workflows/tesla-aladdin-garage-deploy.yml` (push to `main` or `workflow_dispatch`).
Do **not** run a laptop Docker copy at the same time. Stale-poll log metric
`tesla_aladdin_garage_poll` is created by the deploy job (`continue-on-error` — a
`logging.logMetrics.create` deny must not fail a successful Cloud Run deploy).

Location path: Tesla Fleet Telemetry push, not 20 s REST polls. Set
`TESLA_TELEMETRY=1` `POLL_INTERVAL_S=0` `TESLA_TELEMETRY_HOST=35.239.192.226.sslip.io`
`TESLA_TELEMETRY_PORT=8443`. Cars (awake only) stream `Location` to GCE
`tesla-fleet-telemetry` (`e2-micro`, us-central1-a; public key :443, mTLS :8443).
Official fleet-telemetry MQTT-forwards to `$URL/telemetry` with
`X-Garage-Token`. Cloud Run cannot terminate vehicle mTLS. See
`cloud/tesla_aladdin_garage/telemetry_host/README.md`. Cloud Run **does not** POST
unsigned `fleet_telemetry_config` (Tesla 400). Re-subscribe via the GCE
`tesla-http-proxy` (`127.0.0.1:4443`):

```bash
python3 -m cloud.tesla_aladdin_garage.gce_signed_telemetry_config
```

Expect `http=200` and `updated_vehicles 1`. Deploy runs the same step
(`continue-on-error`). Cloud Run logs `skip reason=telemetry_config_needs_proxy`
on boot. Asleep car → no stream, no wake, ~$0. Heartbeat still logs
`tesla-aladdin-garage poll`.

```bash
# Ingest a dispatcher fix (does not wake the car)
curl -sS -X POST "$URL/telemetry" -H "X-Garage-Token: $GARAGE_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"vin":"'"$TESLA_VIN"'","latitude":29.464,"longitude":-95.517}'
```


## Store Tasks (shift checklists)

Design, access rules, history days and Slack setup: [`cloud/store_tasks/README.md`](cloud/store_tasks/README.md).
Day-list select/bulk and the Done filter (incl. manager `POST /v1/tasks/photo-rule`) are documented there.
Store days and project lists (`/p/<id>`) share one Done filter: open work always shows; done work by Hide / 1 / 3 / 7 days / date range / All.
Project tasks need a due date: adding one without it, or clearing it, returns 400 `pick a due date` (a repeating task takes its first day from the schedule). Who moved a date or reassigned a task is under Activity in the task.

| What | Where |
|---|---|
| Staff app | Cloud Run `store-tasks-app`, behind Google sign-in (direct IAP); proxies `/v1/` to the API |
| Tasks API | Cloud Run `store-tasks-api`, runtime identity `store-tasks@` (its database, bucket and topic only; read-only on `adp_scheduled_shifts` and `adp_directory_status`) |
| Data | Firestore database `storetasks`; photos in `gs://jarvis-store-tasks-photos` |
| Schedule | Cloud Scheduler `store-tasks-tick`, every 10 minutes → `POST /internal/tick` |
| Google reviews | Cloud Run job `store-tasks-reviews`, every 15 minutes (Cloud Scheduler job of the same name), own identity `store-tasks-reviews@`: the only one here that can use the Google Business Profile grant (`google_business_adi_palmetto`) |
| Instagram posts | Cloud Run job `store-tasks-instagram`, 7 AM and 7 PM (Cloud Scheduler job of the same name), own identity `store-tasks-instagram@`; reads through Apify (`store-tasks-apify-token`, account "jarvis" in Apify, free $5 a month) and Gemini. Run now: `gcloud run jobs execute store-tasks-instagram --region us-central1`. It also reads both running channels through the Slack bridge (`STORE_TASKS_SLACK_URL`) for creators marketing announces, and checks their pages; how long and how often is set in the console under Automations > Reviews and Instagram. `skipped creators=` in its log = the month's reading money ran low; at 90% used, if it will not last, the owner gets one Slack message with the amount to buy (state `all.money`). Details: `cloud/store_tasks/README.md` § Instagram posts. The link to the console page is on the Instagram and review goals in the task app (`GET /v1/goals`, `insights`), not in the project switcher. |
| Goals & bonus | `/goals` in the app. Shown from December 2026 (an example), paid from January 2027: change with `python3 -m cloud.store_tasks.admin goals-pay-from --month YYYY-MM`. Cloud Run jobs `store-tasks-goals-watch` (Square, every 10 minutes 6 AM–10 PM) and `store-tasks-goals-facts` (timecards, charges, order emails, 5 AM and 1 PM), own identity `store-tasks-goals@`: the only one here that reads `adp_punches`, `plaid_transactions`, `square_palmetto_oauth` and the shops' order inbox (`gmail_texas_orders`) |
| Secrets | `store-tasks-signing-key`, `store-tasks-internal-token`, `store-tasks-push-token` |

```bash
# Is it up, and did the tick run?
curl -fsS https://store-tasks-api-887772634501.us-central1.run.app/health
gcloud logging read 'resource.labels.service_name="store-tasks-api" AND textPayload:"store-tasks fail"' \
  --project jarvis-bhaga-prod --freshness 1d --limit 20

# Let a Google account in (or a manager does it in the app: Manage → Sign-in)
GOOGLE_CLOUD_PROJECT=jarvis-bhaga-prod STORE_TASKS_PHOTO_BUCKET=jarvis-store-tasks-photos \
  python3 -m cloud.store_tasks.admin account --store palmetto --email <google account> --label "Front iPad"
python3 -m skills.google_signin.access list --service store-tasks-app   # who Google lets through

# Why was someone refused?
gcloud logging read 'resource.labels.service_name="store-tasks-api" AND textPayload:"STORE_TASKS_SIGNIN_REJECTED"' \
  --project jarvis-bhaga-prod --freshness 1d --limit 20
```

- **Goals & bonus numbers look wrong or old:** `store-tasks fail reason=goal_job_watch|goal_job_facts|goal_orders_inbox|goals_refresh`
  in the logs names the source that failed. Both jobs can be run again at any time:
  `gcloud run jobs execute store-tasks-goals-facts --region us-central1 --project jarvis-bhaga-prod --wait`
  (`--args="-m,cloud.store_tasks.goal_job,facts,--month,2027-01"` for one month). A run replaces facts only; excuses,
  comments, awards and payroll entries are kept elsewhere and never touched. With the order inbox unreadable, Amazon and
  WebstaurantStore charges count in full until the grant works again.
- **Goals & bonus for payroll:** approving a bonus records the amount and its paycheck. It does not enter anything in ADP.
- **Shop iPad code:** Manage → Sign-in lists every store you manage with the 6-digit code in
  plaintext (Copy / Issue new / optional custom digits). One active code per store; issuing or
  changing it signs that store’s shop devices out. A code set before digits were kept shows
  “needs rotate” until you issue a new one. Same link for every store:
  `https://store-tasks-887772634501.us-central1.run.app` — the code picks the store.
- **A lost or stolen iPad:** Manage → Sign-in → remove its Google account (and change that
  account's password). A new grant can take a minute to apply; "You don't have access" right
  after adding someone usually just needs a reload. For a shop device (no Google), issue a new
  shop code so the old enrollment stops working.
- **Someone forgot their PIN:** a manager sets a new one in Manage → People.
- **A manager in more than one store:** make them a manager in each store (Manage → People, or
  `admin manager --store <id> --name "<name>"`), then add their own Google account on each store's
  Sign-in page (or `admin account --store <id> --email … --staff "<name>"`). The second store is
  added to the same account; removing it there leaves their other stores and their Google sign-in.
- **New Google reviews are not posting:** look for `reason=review_google` in the job's log
  (`resource.labels.job_name="store-tasks-reviews"`). `review_google_access` means the grant stopped working: sign in again as
  adi@mypalmetto.co and save a new version of `google_business_adi_palmetto`. Reviews older than
  3 days are saved but not posted, unless a post was already tried. `reason=review_post` means Slack did not take it: it is
  tried again after 15 minutes, then up to hourly, until it does. Run it now: `gcloud run jobs execute store-tasks-reviews --region us-central1
  --project jarvis-bhaga-prod --wait` (safe to repeat; a review posts once).
- **Alerts:** a Slack DM to the owner when something stops, one when it is back. Store Tasks' bot covers reviews, sold-out items,
  goal facts, Slack links, stuck review posts and payroll not reading bonuses (`watch.py`, with every tick). The BHAGA bot
  covers Store Tasks itself: Austin's hourly payroll reconcile (8 AM–8 PM) checks that the tick finished in the last 45 minutes
  (`store_tasks_check.py`). What was already told: `jobs/watch` in the `storetasks` database, and `store_tasks_down` in BHAGA's notify state.
- **Review post settings:** Operator Console `/automations/google-reviews`, per store: on/off, Slack channel (drafts until
  one is picked), right away or once a day. Nothing to deploy. A channel is offered only once the bot is in it.
- **Duty summary settings:** Operator Console `/automations/duty-summaries` (on/off, time, channel and
  task due times per store; preview; test to drafts). The page needs `STORE_TASKS_API_URL`,
  `STORE_TASKS_SLACK_URL` and `STORE_TASKS_INTERNAL_TOKEN` on `operator-console`; its service account
  (`887772634501-compute@`) must be able to read `store-tasks-internal-token`. "Data unavailable" on the
  page means one of those is missing. A channel is offered only once the bot has been invited to it.
- **Duty summaries (Slack):** opening, shift change and closing, 30 minutes after the shift's last
  task is due. Missing one? Check that the store is in `store-tasks-slack-channels`, that the bot is in
  the channel (`store-tasks-slack fail reason=post … channel_not_found` means invite it), and that
  someone opened that day's list. To move a post, change a task's "Due by". To stop a store's posts,
  take it out of the secret and redeploy the bridge. Clear stuck events with
  `gcloud pubsub subscriptions seek store-tasks-slack-push --time=$(date -u +%Y-%m-%dT%H:%M:%SZ)`.
- **Tasks from Slack ("Make this a task", `/task`):** the form opens within three seconds or not at all, so
  `store-tasks-slack` keeps one instance up; "The task form did not open" with `reason=task_open … expired_trigger_id`
  means it was slow or down. `reason=task_ai` means the suggestions failed (secret `operator-console-gemini-token`, or the
  model in `task_ai.py` was retired): the form still opens with the message text. `reason=task_create` or `task_save`: the
  Tasks API did not answer; pressing Create again adds nothing twice. "doesn't know this Slack account" means the person has no
  Slack account saved in Manage → People and their Slack email is on no project. Someone who can't see a list isn't on it.
  **Copy** stays on the same store list for someone who has only one store, and is hidden once the form holds 10 tasks.
  The maker gets no message by design. A store task with no reply in its thread: the bot isn't in that channel
  (`store-tasks-slack not announced`).
- **Someone named but not tagged in a duty summary:** they have no Slack account saved. Manage → People
  lists everyone ADP employs without one, and anyone in the store's channel linked to nobody; open the
  person and pick their Slack account. The tick links clear name matches hourly (`slack_people` in its
  response: `linked`, `unlinked`) and never guesses between two. The API reads members through the
  bridge (`STORE_TASKS_SLACK_URL`, set in `store-tasks-deploy.yml`); when that fails it logs
  `store-tasks fail reason=slack_people`.
- **Closing counts missing from inventory:** the nightly reads them from Store Tasks, so
  `bhaga-daily-refresh` needs `STORE_TASKS_API_URL` and `STORE_TASKS_INTERNAL_TOKEN` (`deploy.yml` sets
  both; the token from secret `store-tasks-internal-token`, readable by `bhaga-orchestrator@` through its
  project-level `secretAccessor`). Backfill: `python3 -m agents.bhaga.scripts.ingest_inventory
  --store houston --backfill-from <date>`. A count sent after midnight stays on the day it counts
  (`business_date`).
- **Closing count fields (units / quantities):** Manage → Counts picks the unit
  (`tubs + %`, `boxes + stacks`, …). Staff only type numbers; units stay on the field.
  Blank units fall back to section defaults (Bases → tubs + %, Bowls → boxes + stacks, …).
  The form shows yesterday’s count beside each field (“last …”) so the crew can see what moved.
  Houston with blank units copies Austin’s once on bootstrap. The count is a normal row on the
  closing list (not pinned); send requires a person (shop must pick who).
- **Assign before done:** Start / Mark done needs a person first (store days and leadership).
  A shop tick without an assignee opens Who; completed_by is never `shop`. Managers delete
  recurring tasks under Manage → Tasks (from today on; history kept), or **Edit task** on the
  open sheet (photo required / recurring / delete). Named people add a task from the day list
  (**Add** in the header, **Add task** bottom-right on a phone, or **Add a task** at the end of the
  list); the bare shop identity cannot. `PATCH /v1/tasks/<id>` updates a one-day task (manager or creator).
- **History days:** days before the store's `cutover_date` (Austin 2026-12-07) stay viewable and are
  read-only; stored records are never rewritten. Austin's Slack posts need its channel in
  `store-tasks-slack-channels` (`{"houston": "...", "palmetto": "..."}`).
- **Rotating the internal token:** add a secret version, redeploy (the workflow re-reads it and
  updates the scheduler job header).

## pup-watch (daycare yard → email)

Emails when a dog is out **alone** in either watched daycare yard. He is only
ever put out on his own, so "exactly one dog in the yard" is the primary signal,
not a proxy. People in the yard are expected and never suppress an alert.

**Two yards are watched** (`cloud/pup_watch/cameras.json`): `sm-yard` (S/M YARD,
alias `5ee276849d4bf`) and `b-yard` (Montrose outside-big group yard, alias
`5ee27f3358677`). Every sighting email names the yard and links it, so "which
camera" never needs looking up. The big yard normally holds a dozen dogs, so the
one-dog veto keeps it quiet during group play and it alerts when a single dog is
left out there.

Coat colour and the Gemini identity check are **advisory** — they annotate the
email ("looks like Chai" / "does not look like Chai" / "could not tell") and
cannot suppress it. Only the dog count can. So a wrongly-labelled email is
possible by design; a silently-withheld one is not.

Full design, thresholds and the measurements behind them:
`cloud/pup_watch/README.md`.

Unlike `tesla-aladdin-garage` this service is **scale-to-zero** — no
`--min-instances`, no `--no-cpu-throttling`. Cloud Scheduler job
`pup-watch-tick` POSTs `/tick` once a minute (`* 6-20 * * *`, America/Chicago)
and the handler does almost nothing unless a monitoring session is open. That is
what keeps it inside the Cloud Run free tier; the cost is up to 60s of
notification delay. Since email control landed, an idle tick costs ~1s rather
than ~1ms (it reads the mailbox so that an emailed `start` can wake an idle
service) — still free, but now ~16% of the free tier instead of ~0%.

State lives in the **named `pupwatch` Firestore database** (`pup_watch/session`,
`pup_watch/state`, `pup_watch/config`) — never BHAGA's `(default)`.

```bash
URL=$(gcloud run services describe pup-watch --region us-central1 \
  --project jarvis-bhaga-prod --format='value(status.url)')
TOKEN=$(gcloud secrets versions access latest --secret=pupwatch-admin-token \
  --project jarvis-bhaga-prod)

# Start / status / stop
curl -sS -X POST "$URL/session/start" -H "X-PupWatch-Token: $TOKEN" \
  -H 'Content-Type: application/json' -d '{"hours": 9}'
curl -sS "$URL/session" -H "X-PupWatch-Token: $TOKEN"
curl -sS -X POST "$URL/session/stop" -H "X-PupWatch-Token: $TOKEN"

# Force one poll now instead of waiting for the tick
curl -sS -X POST "$URL/tick" -H "X-PupWatch-Token: $TOKEN"
```

Sessions auto-expire at `stop_after_ts` and in any case after
`session_max_hours`, so a forgotten session stops polling.

**From a phone, skip all of the above: reply to any pup-watch email.** First
line `start`, `start 4h`, `stop` or `status`. Both recipients get an emailed
acknowledgement of every accepted command, so neither person can silently switch
monitoring off for the other. A fresh email with subject `pup start` works too,
for the first session before any sighting mail exists.

A bare **`start` is open-ended** — it watches until someone replies `stop`.
`session_max_hours` (12h) bounds only `start 4h`-style sessions; open-ended ones
are bounded by `session_absolute_max_hours` (7 days). **Every** automatic stop
emails both recipients — if monitoring is off, nobody has to guess.

If monitoring ever needs to outlive the deployed ceiling *without* a deploy,
`session_max_hours` is a runtime overlay: write it to the Firestore `config` doc
(`persist.save_config({"session_max_hours": 168.0})`) and the next tick picks it
up. That is how prod was restored on 2026-09-18 while #322 was still unmerged. Leaving one on permanently is what breaks the free tier,
by more than previously documented: an active two-camera tick measures ~52s wall
on 4 vCPU = ~208 vCPU-seconds, so **one full day with a session open exceeds the
entire monthly free vCPU allowance** and costs ~$1.30/day after that. `stop` when
he is home. (Corrected 2026-09-18; the earlier figure was laptop-timed and ~10x
optimistic.)

The service runs **4 vCPU with `PUPWATCH_ORT_THREADS=4`** and the two must stay
equal. On 1 vCPU a two-camera tick took 100-120s against the 60s schedule, so
ticks overlapped, Cloud Run logged `The request was aborted because there was no
available instance`, and `b-yard` was starved of polls. If you ever see that
warning, check `--cpu` against tick latency first.

Already-handled mail is tracked with a hidden Gmail label (`pupwatch-handled`),
**not** the unread flag: Gmail pre-reads mail the operator sends himself, so an
`is:unread` query ignored every command he issued (see PROGRESS 2026-09-16).
Our own alerts are labelled but never marked read — the unread badge is the
notification.

Commands are accepted only from `PUPWATCH_NOTIFY_TO` senders that are provably
who they claim: either the message carries Gmail's `SENT` label (only the account
holder can produce one) or Gmail recorded `spf=pass` **and** `dkim=pass`. If a
command is ignored, the reason is in the logs:

| Log line | Meaning | Fix |
|---|---|---|
| `reason=control_email_unauthenticated` | Failed the SPF/DKIM branch — expected for a non-owner sender whose mail Gmail did not authenticate | Check the `Authentication-Results` header. Last resort: overlay `control_require_email_auth: false` in `pup_watch/config`, which weakens the guarantee to "allowlisted `From`" |
| `reason=control_command_stale` | Older than `control_max_age_minutes` (30) — an outage backlog must not start monitoring hours late | Resend it |
| `reason=control_no_allowlist` | `PUPWATCH_NOTIFY_TO` is empty | Fix the deploy env |
| `reason=control_no_gmail_token` / `control_poll` | Gmail creds or API problem; the poll fails soft so monitoring continues | Check the Gmail secrets; the token needs `gmail.modify`, not just send |
| `reason=control_mark_handled` | The command ran but could not be labelled, so it may re-apply next tick | Check `gmail.modify`; re-applying `start`/`stop` is harmless, but investigate |
| `reason=control_announce` | An automatic-stop notice could not be sent | Monitoring really did stop — check Gmail creds |

No command found at all usually means the wording did not parse: it must be the
**first** line, so "please stop" and "stopped raining" are deliberately not
commands. Nothing is silently double-applied — a command is consumed by clearing
its Gmail unread flag, so it fires exactly once even if the acknowledgement fails.

Turn the whole path off without a redeploy with `control_email_enabled: false`
in `pup_watch/config`.

Deploy config it needs — **all provisioned 2026-09-16**, listed so it can be
rebuilt from scratch:

| Where | Name | Why |
|---|---|---|
| Secret Manager | `pupwatch-admin-token` | Control endpoints + Scheduler header. Service refuses everything if unset |
| Secret Manager | `pupwatch-gemini-token` | Identity re-ID. API key `pupwatch-gemini-reid-v2`, restricted to `generativelanguage.googleapis.com` on the billed project — **paid tier**, because free-tier prompts are used for training and these frames contain other people's dogs and staff |
| GH repo secret | `PUPWATCH_NOTIFY_TO` | Comma-separated recipients. Kept out of git because they are personal addresses |
| GH repo variable | `PUPWATCH_REFERENCE_URIS` | Five `gs://jarvis-pupwatch-refs/chai-*.png` reference photos (private bucket, public-access-prevention on) |
| Reused | `gmail-client-id` / `gmail-client-secret` / `gmail-refresh-token` | Same Gmail OAuth as tesla-aladdin-garage (`aditya.2ky@gmail.com`). Sends alerts **and** reads start/stop replies — verified 2026-09-16 to carry `gmail.modify`, which the read/mark-read path needs |

`bhaga-orchestrator@` holds `secretAccessor` on both secrets and
`objectViewer` on the refs bucket.

Three caveats worth knowing before you trust an alert:

- **The Gemini model name expires.** `gemini-2.5-flash-lite` was retired for new
  API keys mid-flight and returned `404 … no longer available to new users`,
  which fails open. If `/health` is fine but every poll logs
  `reason=gemini_confirm`, overlay `gemini_model` in `pup_watch/config` (no
  redeploy) rather than editing code.
- **Re-ID does not identify *him*, only "a cream Golden".** Measured against a
  different English cream Golden it answered `is_pup=True` at 0.99. Fail-open
  means the failure mode is a false alert, never a miss — so treat the
  one-dog-in-the-yard veto as the real signal.
- **Email control is proven for the owning mailbox only.** `start 3h` and `stop`
  from `aditya.2ky@gmail.com` were verified end-to-end 2026-09-16 against real
  Gmail and real Firestore. A reply from the second recipient takes the SPF/DKIM
  branch, which has not been observed here yet — if her commands are ignored,
  see the `control_email_unauthenticated` row above.

Triage a quiet watch:

```bash
# Is monitoring even on, and did the last tick see anything?
curl -sS "$URL/health"
gcloud logging read \
  'resource.labels.service_name="pup-watch" AND textPayload:"pup-watch poll"' \
  --project jarvis-bhaga-prod --limit 20 --format='value(textPayload)'
```

Every poll logs one greppable line with `camera`, `seen`, `hits/frames`,
`dogs`, `persons`, `decision` and `reason`, which is enough to tell "camera
offline" from "dog seen but identity rejected" from "already emailed this
visit" without reproducing anything locally.
