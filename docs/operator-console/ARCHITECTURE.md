# Palmetto Operator Console — Architecture

> **Status:** Design / alignment draft (pre-milestones). This is the high-level
> component + technology design for the website that replaces the Grafana BHAGA
> Analytics dashboard. Milestones and execution plan follow **after** we align
> on this doc. See [`PLAN.md`](PLAN.md) for the living project plan.

The console is a single operator-facing web app (title: **Palmetto · Texas —
Operator Console**) that unifies data currently fragmented across Square, ADP,
Slack, Google, and Grafana into one navigable surface, and adds first-class
**write-backs** (goals, training shifts, recognition bonuses, restock schedule /
actuals) that today live only in Slack slash-commands or nowhere.

**Design reference:** [BHAGA Operator Console — Designs](https://www.figma.com/design/Mdlm8YGTIvi6WzgLcNdaXI/BHAGA-Operator-Console-%E2%80%94-Designs?node-id=0-1)
(fileKey `Mdlm8YGTIvi6WzgLcNdaXI`) — see [`PLAN.md`](PLAN.md) § Design status for
per-screen node IDs and the Figma-tooling path-length caveat.

---

## 1. Design principles

1. **The app is a thin, read-mostly skin over the existing BHAGA warehouse.** All
   analytics already exist as `jarvis-bhaga-prod.bhaga.*` BigQuery views. The app
   does **no** metric math — it renders views, exactly like Grafana does today
   (`apps/operator-console` + BQ views; no metric math in the app). New numbers = new BQ view, not
   app logic.
2. **Every write goes through the sanctioned MERGE layer.** Writes reuse the exact
   idempotent BQ MERGE / replace-per-key patterns already in
   `cloud/webhook/handler.py` (training shifts, `store_config`, restock schedule /
   orders). The app is another caller of the same contracts — never a new,
   divergent write path.
3. **Prod runs on hosted infra.** Cloud Run (native IAM) + BigQuery + Secret Manager.
   No laptop runtime. (Matches the repo-wide convention.)
4. **Config-driven, multi-store from day one.** `store` is a first-class filter;
   goals and capacity live in `store_config`, never hardcoded. Each store has its own BigQuery
   dataset (`bhaga` Austin, `bhaga_houston` Houston; `lib/config/stores.ts`). The top-bar switcher
   sets the `oc_store` cookie, `currentStore()` reads it, `forStore()` rewrites dataset references
   in each query, and jobs launched for a non-default store get its dataset / collection / bucket
   via `withStoreEnv`. Order Quality and Automations stay Austin-only (`austinOnly()`).
   Tables named in `SHARED_TABLE_PREFIXES` (`lib/bq/bigquery.ts`) stay in the default dataset
   for every store: access grants, the cache probe and the Texas tub pool (`inventory_pool_*`,
   Issue #599). A view that spans stores reads each one with `qStore(store, …)` instead of `q()`.
   The switcher can also hold a region (`REGION_SCOPES`, today only Texas on `/inventory`):
   `currentScope()` returns it, `currentStore()` still returns a data store (the default one), so
   pages without a region view are unchanged.
5. **Grafana BHAGA Analytics is retired (Issue #276).** Operator Console is the store UI.
   Jarvis Development Grafana (`grafana/jarvis_dev`) remains for PR cost. Both console and
   leftover Grafana (if any) read the same BQ views.

---

## 2. Technology stack (with trade-offs)

### 2.1 Framework

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **Next.js 15 (App Router, RSC)** | Server Components query BQ directly (no separate API tier); server actions for writes; one deployable; great DX | React Server Component learning curve | **Chosen** |
| Remix | Great data loaders/mutations | Smaller ecosystem for our chart/table libs | No |
| Vite SPA + separate API | Clean split | Two deploy units, must hand-build API + auth plumbing | No |

**Why:** RSC lets each screen fetch its BQ views on the server (credentials never
reach the browser), and **server actions** give us typed, CSRF-safe write-backs
without a bespoke REST layer.

### 2.2 UI, charts, tables

| Concern | Choice | Alternatives considered |
|---|---|---|
| Component kit | **shadcn/ui + Tailwind v4** | MUI (heavier), Chakra |
| Charts | **Recharts** via shadcn `Chart` | visx (lower-level), ECharts, Tremor |
| Tables (sortable, frozen cols) | **TanStack Table v8** | AG Grid (heavy/licensed) |
| Icons | **lucide-react** | — |

TanStack Table's column pinning covers the Order Assistant "freeze Item / Current
Qty / Avg per day while scrolling the date column-groups" requirement (mirrors
Grafana panel 83's `frozenColumns.left = 3`).

### 2.3 Data, auth, infra

| Concern | Choice | Notes |
|---|---|---|
| Warehouse client | **`@google-cloud/bigquery`** (server-only) | Parameterized queries; ADC on Cloud Run |
| Reads | RSC, `export const dynamic = "force-dynamic"`; query results (not routes) cached by `lib/bq/cache` (§15) | Not `revalidate` — Next's Full Route Cache would serve a cached render at the CDN edge to a *new* unauthenticated caller even after Cloud Run's IAM check passed for the original request, bypassing auth for that path (found 2026-07-05 while re-locking the preview: `/home` kept returning cached 200s after IAM was re-enabled). Views still refresh nightly; the per-request BQ read is cheap enough that always-dynamic has no material cost here. |
| Client interactivity | **TanStack Query** (only where needed) | Most screens are static RSC |
| Writes | **Next.js server actions** → BQ MERGE | Same contracts as `handler.py` |
| Auth | **Cloud Run direct IAP** (`--no-allow-unauthenticated --iap`, custom External OAuth client) | Reverses the 2026-07-04 "no IAP" pivot: that pivot hit the Google-managed brand flow, which needs a Workspace org; a custom **External** OAuth client (Console-only, one-time) works without one — see PLAN.md decisions log 2026-07-05. Browser-native Google sign-in; access is `roles/iap.httpsResourceAccessor` IAM, no app-level allowlist |
| Secrets | **Secret Manager** + ADC | No secrets in image/git |
| LLM ingestion | Server route → Gemini/Claude (vision) | CSV/photo → structured rows → operator confirm |
| Hosting | **Cloud Run** (Next.js `output: standalone` container) | Autoscale to zero |
| CI/CD | **GitHub Actions** (build → deploy) | Mirrors existing `deploy.yml` |

### 2.4 Proposed repo location

```
apps/operator-console/          # Next.js app (new)
  app/                          # App Router routes (one dir per screen)
  components/                   # shared UI (charts, tables, KPI, drawers)
  lib/bq/                       # BigQuery data-access layer (query fns per view)
  lib/actions/                  # server actions (write-backs)
  lib/auth/                     # IAP identity extraction (JWT-verified) + store scoping
  Dockerfile
docs/operator-console/          # this doc + PLAN.md
```

---

## 3. System context

How the console sits in the existing BHAGA data flow. The **left half already
exists** (nightly pipeline → BQ). The console is the new read/write client on the
right.

```mermaid
flowchart LR
  subgraph Sources
    SQ[Square POS]
    ADP[ADP RUN]
    KDS[KDS times]
    CU[Store Tasks closing counts]
    GR[Google reviews]
  end
  subgraph Pipeline["Nightly pipeline (Cloud Run) — existing"]
    DR[daily_refresh.py]
    OR[order_reco.refresh]
  end
  subgraph BQ["BigQuery: jarvis-bhaga-prod.bhaga — existing"]
    V[(analytics views vw_*)]
    T[(state tables:\nstore_config, training_shifts,\ninventory_restock_*, inventory_order_reco)]
  end
  FS[(Firestore:\nrun state / locks)]

  SQ & ADP & KDS & CU & GR --> DR --> V
  DR --> OR --> T
  DR <--> FS

  subgraph Console["Operator Console (Cloud Run direct IAP) — NEW"]
    RSC[Server Components\nread]
    ACT[Server Actions\nwrite]
  end
  IAP{{Cloud Run direct IAP\niap.httpsResourceAccessor}}
  OP((Operator)) -->|browser: Google sign-in| IAP --> Console
  V --> RSC
  T --> RSC
  FS -. freshness .-> RSC
  ACT -->|idempotent MERGE| T
  ACT -.triggers.-> OR
```

**Key point:** the console does not replace the pipeline or the Slack command —
it's a parallel, richer client on the same tables. A restock uploaded in the app
and one uploaded via `/bhaga-cloud restock` converge on the same rows.

---

## 4. Read architecture

Each screen is a route whose Server Component calls typed query functions in
`lib/bq/` that `SELECT * FROM vw_*` (plus store/date params). No math in the app.

```mermaid
flowchart TD
  Screen[Route / Server Component] --> Q[lib/bq query fn]
  Q --> C{cache\nrevalidate 5-15m}
  C -->|miss| BQ[(BigQuery view)]
  C -->|hit| R[rows]
  BQ --> R --> Screen --> UI[shadcn Chart / TanStack Table]
```

### Screen → data source → write-back matrix

| Screen | Reads (BQ `vw_*` / tables) | Write-backs |
|---|---|---|
| **Home** (Goal and Tracking) | labor/sales (Square from `vw_model_labor_daily`; labor $ `vw_labor_daily_live`), **Finance** bank in/out/cash flow (`vw_plaid_money_in_daily` + spend view, exclude-from-accounting), **Cost** taxonomy parents, **Labor** PT/FT/Total rates + bank payroll twin; prep p95; bases at risk; goals | Goals → `store_config` (also revalidates `/labor`) |
| **Accounting** | Square net sales (`vw_model_labor_daily`), Plaid spend/in (`plaid_transactions`, spend + money-in views), `plaid_items`, taxonomy exclude; ledger From/To last-4 via amount sign. Cash flow forecast (Issue #600): `cashflow_estimates|rules|settings|forecast_snapshots`, `vw_labor_daily_live` trend, schedule rules, Texas pool HQ plan → pure `lib/cashflow/forecast.ts` (`cashflowForecast`, `combine`, `narrowing`, `monthPlan`, `solveGoal`, `spendGroups`) run client-side by the Cash planner; Texas scope reads both stores via `qStore` | Plaid Link; category override; propose-rule (name regex ± from/to masks); taxonomy exclude toggles; estimates, estimate rules, forecast settings (append-only) |
| **Sales** | `square_transactions` + `square_item_lines` via `salesByGrain` (Source multi-select; **Composition** bars with Aggregate/By-source stacks, or **Trend** lines with optional prior-period compare; unfiltered Composition totals match `vw_model_labor_daily`) | — |
| **Labor** | Square from `vw_model_labor_daily`; labor $ / % `vw_labor_daily_live`; `adp_scheduled_shifts` (actual vs schedule, concurrent, coverage); `adp_open_shifts` (open / unassigned slots — hatched violet stack on upcoming Hours-chart days except Hour/Weekday, dashed lanes in coverage incl. past gaps; Issue #342); Sync scheduled → `BHAGA_ADP_SCHEDULE_ONLY`; Sync clocked hours → `BHAGA_ADP_TIMECARD_ONLY` (Timecard + Team Schedule) | Sync scheduled/clocked; weekly hours goal → `store_config.goal_labor_hours_week` (same as Home) |
| **Order Quality** | `vw_kds_per_item_min` (grain percentiles + avg), live by-source from `square_kds_tickets` | — |
| **Payroll & People** | `vw_model_payroll_period` (+ per-review), `training_shifts` (tip exemptions), `adp_shifts`, `employee_perks`; period status = unpaid / submitted (`adp_payroll_liability` check date) / paid (`adp_total_paid`) | `training_shifts` (batch tip exemptions + recompute), recognition bonuses, `employee_perks` (reimbursements; `pay_period` `''` or dated), `employee_aliases`; Sync clocked hours (`BHAGA_ADP_TIMECARD_ONLY`); ADP Preview only while unpaid and not submitted |
| **Inventory / Ordering** | `vw_order_assistant_table`, `vw_inventory_order_assistant`, `vw_order_reco_combined`, `vw_order_reco_next_dates`, `inventory_restock_schedule/orders`; **Ordered tubs (Actuals)** = header Period-filtered `inventory_restock_orders` (no estimates; reco/usage ignore Period) | `inventory_restock_schedule`, `inventory_restock_orders` (+ trigger `refresh_order_reco`), `order_reco_max_tubs` → `store_config` |
| **Pipeline Health** | Firestore run state, per-view `refresh_date`, `status.py` logic | (optional) trigger refresh |
| **Monthly recognition** (`/automations/monthly-recognition`, per store) | `chat_messages`, `chat_members`, `chat_sync_runs` (Slack copy, migration 110), `recognition_gift_cards`, `automations` row `monthly-recognition` (store `texas`: the common channel for threads and nominations) | Winners tagged and matched to payroll by the Slack account saved in Store Tasks; Sync Slack; find-or-create the store's monthly thread; draft to `#palmetto-app-drafts`; confirmed team post to the store's running channel (default), another channel the bot is in, or as a reply in the thread, the choice saved in the store's own `automations` row (once per place+store+month); gift cards Austin only — all Slack calls go through the `store-tasks-slack` bridge |
| **Reviews & Instagram** (`/reputation`, Issue #664) | No console tables: one store's reviews and posts come from Store Tasks (`GET /internal/stores/<s>/reputation`), pictures through `/api/reputation/picture/<id>` | Store of a post, add by link, undo, and the note on a low review, all saved in Store Tasks |
| **Automations** | `automations`, `automation_posts`, `model_review_bonus_period` (selected `?period=` leaderboard + `materialized_at_utc` freshness; schedule still open-period) | MERGE `automations`; Preview/Post once compose from Payroll period filter rollup (no once/day cap on manual Post); Gemini single-message vary (multi-draft rejected); Post once → Slack through the `store-tasks-slack` bridge (`lib/slack/`) + INSERT `automation_posts`; morning webhook still once/CT-day. **Duty summaries** (`/automations/duty-summaries`, Issue #645): no console tables; settings and due times are read and saved over HTTP in Store Tasks, channels / preview / test come from its Slack bridge (`lib/storeTasks.ts`). **Google reviews** (`/automations/google-reviews`, Issues #659, #664): same, for new-review and Instagram posts. **Channel dropdown** (Issue #691): every page uses `app/automations/ChannelField.tsx` with `lib/automations/channels.ts`; `automations` rows are checked on save by `lib/automations/saveChannel.ts` |

---

## 5. Write architecture

Writes are **server actions** that call the same idempotent contracts as
`cloud/webhook/handler.py`. Nothing is written to BQ until the operator confirms.
Issue **#175 (Option B):** every mutating control uses the shared
`useConsoleAction` shell (`lib/actions/`); heavy follow-ups enqueue Cloud Run
Jobs (`bhaga-daily-refresh`) instead of blocking the click path. Audit + gate:
`lib/actions/MUTATING_ACTIONS.md`, `scripts/check_operator_console_actions.py`.
Server Action ids are salted with a stable Secret Manager key so tabs opened before a deploy
keep working; a changed action on an old tab gets reload copy from `useConsoleAction`
instead of Next's raw "was not found" error (Issue #401, `RUNBOOK.md` §17 Deploy).

```mermaid
flowchart LR
  UI[Drawer / form + useConsoleAction] --> SA[Server Action ActionAck]
  SA --> AU{IAP-verified identity\n= updated_by}
  AU --> M[BQ MERGE / replace-per-key]
  M --> OK[revalidate screen]
  SA -. restock/capacity/pins/qty/self-heal .-> SP[BQ CALL sp_refresh_order_reco\nsubmitted, not awaited]
  SA -. tip exemptions .-> Job2[Cloud Run Job\nFORCE_MODEL_RECOMPUTE]
  SA -. sync clocked hours .-> Job3[Cloud Run Job\nBHAGA_ADP_TIMECARD_ONLY]
  SP --> RUNS[(inventory_order_reco_runs\nrunning → committed)]
  RUNS --> BAN[OrderRecoStatusProvider\npolls 2s → repaint + toast]
```

Reused write contracts (already proven in `handler.py`):

- **Tip exemption** → batch MERGE/DELETE into `training_shifts` (key: store, employee, date;
  optional `exempt_start`/`exempt_end` HH:MM window) via Payroll Detail **Update**, then
  Cloud Run Jobs recompute-only for touched dates. Editable only for the open pay period.
- **Goals / capacity** → MERGE into `store_config` (key: store, key). Capacity =
  `order_reco_max_tubs`; changing it requests an order-reco refresh (Issue #350).
- **Restock schedule** → MERGE into `inventory_restock_schedule` (key: store, date).
- **Restock actuals** → **replace-per-date**: DELETE `inventory_restock_orders`
  for (store, date), INSERT parsed rows, then enqueue `refresh_order_reco`.
- **Reset to estimated** → DELETE actuals for (store, date), then enqueue refresh.
- **Move date** (console-only) → read Actuals + Manual tub overrides for `from`,
  DELETE schedule (+ orphans) for `from`, MERGE `to`, re-INSERT carried rows on
  `to`, then enqueue `refresh_order_reco`. Works when `from` already has Actuals
  (e.g. wrong-date upload 8/17 → 8/20). Slack modal does not expose this.
- **Remove date** (console-only) → DELETE schedule + actuals + overrides for a
  date, then enqueue refresh. Requires an explicit confirm in the drawer.
- **Replace estimated date** (console-only, Estimated-only) → same as Move but
  refuses dates that already have Actuals. UI prefers **Move date**.
- **Recognition bonus** → *new* MERGE table (mirror `training_shifts`) — no write
  path exists on `main` yet (flagged in PLAN.md).

### 5.1 LLM restock import (CSV or photo) — the superset of the Slack modal

The Slack `/bhaga-cloud restock` modal accepts a **CSV** (`base,quantity`). The
console generalizes this to **CSV or a photo of the delivery slip**, parsed by an
LLM, with a mandatory human confirm step before any BQ write.

```mermaid
sequenceDiagram
  actor Op as Operator
  participant UI as Import drawer
  participant API as Server route (LLM)
  participant BQ as BigQuery
  participant RR as refresh_order_reco
  Op->>UI: upload CSV / photo + pick date + action
  UI->>API: file bytes
  API->>API: CSV → skills/inventory_parse rules\nphoto → vision LLM → rows+confidence
  API-->>UI: parsed rows (editable, per-row confidence)
  Op->>UI: review / correct / Confirm
  UI->>BQ: replace-per-date INSERT (inventory_restock_orders)
  BQ->>RR: recompute dual-date reco
  RR-->>UI: updated recommendation
```

---

## 6. Order Assistant coverage (dual-date model)

The Inventory / Ordering screen must render the **dual-date** recommendation from
`vw_order_reco_combined`, not a single list. Layout:

- **Frozen identity columns** (left, pinned): `Item`, `Current Qty`, `Avg per day`.
  **Current Qty** is editable when `FEATURES.writeRestock` is on (Issue #240): click the
  cell or header pencil → right Sheet listing **all bases** (same pattern as Order Tubs)
  → Apply once → `inventory_current_qty_overrides` MERGEs → order-reco refresh requested;
  the status banner shows progress and the table repaints when the run commits.
  `vw_inventory_order_assistant` applies an override only until the next closing count
  for that base (migration 093, Issue #438); while one is in force the cell shows a
  "Manual" badge. Reset all clears overrides immediately.
- **Restock horizon (Issue #416):** on page load, `ensureRestockHorizon` reads
  `store_config restock_delivery_weekday` / `restock_horizon_dates` and
  INSERT-only tops up live `inventory_restock_schedule` dates (same planner as
  `core/restock_horizon.py`, wired into `refresh_order_reco`). Unset weekday =
  off; skipped in preview and when `FEATURES.writeRestock` is off. Live dates
  start tomorrow once today's base closing is in, so Friday evening already
  adds the Friday after next. Every Friday is a slot: a removed date (latest
  edit-log row is a `restock_schedule` clear — cancel or Move source) is never
  re-added, and an off-Friday date stands in for the removed Friday beside it
  (a slipped delivery moved via **Move date**) or else the nearest Friday, so the
  second date counts from where deliveries really are. Header control
  **Deliveries: Fri · 2 ahead** (`DeliveryCadenceEdit`, `setRestockCadenceAction`)
  edits weekday / Off and 1–4 upcoming dates. When it inserts, the page
  requests the refresh itself (`ensureOrderRecoFresh(..., { pageEdited })`,
  trigger `restock-horizon`) instead of waiting out the 60 s edit grace.
  Never deletes dates or touches Actuals.
- **Per-date column group ×N** (live dates from `vw_order_reco_next_dates`,
  capped by `order_reco_max_slots` default 4 — migration 052; includes
  **today** until a base closing for today exists — migration 051): `On Hand
  at Restock`, `Order Tubs`, `Order Weight (lbs)`, `After Restock`, `Days Left
  After Restock` (header **Days left after**, to distinguish it from the
  burn-down `Days left` identity column), and a **Source badge** (`Estimated` / `Manual` / `Actuals`).
  `Manual` is a per-base pin on an Estimated date (`inventory_order_tub_overrides`,
  migration 055) — does not flip the date to Actuals. Console
  pivots `inventory_order_reco` long-format so adding another registered
  schedule date adds another column group automatically. Refresh is one
  atomic BigQuery procedure (`sp_refresh_order_reco`, migration 081, Issue #350)
  so the table only ever holds a complete generation. `OrderRecoStatusBanner`
  (page-level `OrderRecoStatusProvider`) reads the `inventory_order_reco_runs`
  ledger: **Updating** (elapsed vs typical p95, "safe to keep editing — the latest
  edit always wins"), **Inputs changed** + Update now (live inputs fingerprint ≠
  the painted run's), **Last refresh failed** + Retry, or **Up to date · updated X
  ago · 10/09: 29 → 31 tubs** from `inventory_order_reco_history`. A page reload
  mid-refresh shows the same state — it is read from BQ, not tab memory.
- **Edit estimates / actuals** (Issues #225 / #238): click an **Order tubs**
  cell (or the header pencil) to open a batch Sheet for that date. Estimated
  dates: set Estimated vs Manual tubs, then Apply → replace-per-date overrides +
  one refresh. The drawer previews the result live (`lib/inventory/waterFill.ts`,
  same water-fill as the procedure, golden fixture shared with Python): per-base
  `→ N` with a ±delta chip and "After Apply: N tubs · M fit under capacity C with
  X on hand", because capacity is a hard cap and a pin on one base takes tubs from
  the Estimated bases. Actuals dates: edit qty → replace-per-date
  `inventory_restock_orders` (same write as Restock Add actuals). Water-fill
  budget shrinks by pinned tubs on Estimated dates; pinned items (incl. 0) are
  excluded from candidates.
- **TOTAL row** per date incl. pallet weight (`Σ weight + 50·CEIL(Σtubs/40)`).
- **Restock schedule panel** with the three shared operator actions from the Slack
  modal (**Register date (estimated)**, **Add / update actuals** (estimate-prefilled
  form; optional CSV/photo → §5.1), **Reset to estimated**) plus console-only
  **Move date** (rekey schedule + Actuals/Manual pins `from → to`, then refresh
  dual-date reco) and **Remove date** (delete schedule + Actuals + overrides after
  confirm).
- **Days left** (burn-down): fixed identity column after `Avg per day`, shown
  whether or not a delivery date is registered. `ROUND(Current Qty / Avg per
  day, 1)`, derived in `orderRecoSlots()` from the two columns beside it so the
  row divides out on screen (`inventory_order_reco` is materialized while
  `vw_inventory_order_assistant` is live, so a join could disagree). Answers
  “how long do we last with no restocking at all”, which `Days Left After
  Restock` cannot — that one assumes the order arrives. Thresholds
  (`lib/inventory/daysLeft.ts`): warn ≤ 7, bad ≤ 4, `lower-bad`.
- **Base runway table removed** (was Issue #164, `vw_inventory_base_runway`).
  Its `Days left` is the column above; Stockout 1/2, Restock 1/2, Qty 1/2 and
  Status 1/2 were dropped as noise. Home’s **Bases at risk** now counts bases
  at or below the bad threshold from `vw_inventory_order_assistant` instead of
  `Status = 'Risky'` — a filter that had matched nothing since migration 036
  split the column, so the metric read 0 regardless of stock. The view still
  exists in BQ with no reader.
- **Capacity control** bound to `order_reco_max_tubs` (default 120); editing it
  recomputes the recommendation. Capacity is a hard cap per delivery date
  (on hand at delivery + order ≤ capacity).
- **History (Issue #350, migration 080, append-only — `check_append_only_history.py`)**:
  every committed generation lands in `inventory_order_reco_history` (with `run_id`,
  `Source`), every run in `inventory_order_reco_runs` (inputs JSON + fingerprint +
  capacity), and every operator edit (console `lib/bq/editLog.ts`, Slack
  `handler._log_inventory_edit`) in `inventory_edit_log`; `vw_inventory_edit_log`
  derives `old_value` with `LAG`.

Freshness for the closing-form source (`inventory_closing_daily` /
`vw_inventory_base_latest_daily`) and the restock schedule is surfaced on
**Pipeline Health**.

---

## 7. Auth & deployment

```mermaid
flowchart LR
  Op((Operator)) -->|browser: https://…run.app| GFE[Google Front End + IAP]
  GFE -->|"not signed in"| Consent[Google sign-in]
  Consent --> GFE
  GFE -->|iap.httpsResourceAccessor?| CR[Cloud Run: operator-console]
  CR --> BQ[(BigQuery)]
  CR --> SM[(Secret Manager)]
  CR --> FS[(Firestore)]
  GH[GitHub Actions] -->|build + deploy --iap + bind iap.httpsResourceAccessor| CR
```

- **Cloud Run direct IAP** (custom External OAuth client, no load balancer, no
  added cost — reverses the 2026-07-04 "no IAP" pivot, see PLAN.md decisions log
  2026-07-05) fronts the service; only the IAP service agent holds
  `run.invoker` on Cloud Run itself, so `X-Goog-Authenticated-User-Email` is
  trustworthy. The app additionally verifies the signed `X-Goog-IAP-JWT-Assertion`
  via `google-auth-library` and cross-checks its `email` claim against the plain
  header before using it as `updated_by` / for store scoping.
- **Cloud Run** service account has least-privilege BQ (dataset-scoped) +
  Firestore read + Secret Manager access via ADC.
- **CI**: build the standalone container, push to Artifact Registry, deploy with
  `--iap`, grant `roles/iap.httpsResourceAccessor` per operator — a new workflow
  modeled on the existing `deploy.yml`.

---

## 8. Open decisions (for alignment)

1. **Repo location** — `apps/operator-console/` (proposed) vs a separate repo.
2. **Recognition-bonus storage** — new `recognition_bonuses` MERGE table + ADP
   bonus reconciliation (no write path exists today).
3. **LLM provider for photo parsing** — Gemini (native GCP) vs Claude.
4. **One-shot PR vs staged** — you asked for one-shot; §PLAN captures how we keep
   it reviewable (feature-flag unfinished screens, land read-only first internally).
5. **Goals model granularity** — per-store weekly + monthly targets in
   `store_config` (keys like `goal_net_sales_weekly`).

---

## 9. Responsive design

The console is used on operator phones as much as the office desktop, so every
screen must render without horizontal page-overflow at **390px** (mobile) and
**768px** (tablet).

- **`< md` (768px):** sidebar is hidden; navigation is the `Sheet`-based
  `MobileNav` hamburger in the topbar (unchanged).
- **`md+`:** docked left sidebar with an **icon-rail collapse** toggle
  (`components/shell/Sidebar.tsx` + `useSidebarCollapsed.ts`). Expanded =
  `w-60` with group labels + icon + text; collapsed = `~w-14` icons only
  (still navigable, tooltips on hover). Preference persists in
  `localStorage` key `oc_sidebar_collapsed`. When unset, viewports below
  **`lg` (1024px)** default to collapsed.

- **Dense tables keep horizontal scroll, not a stacked-card redesign.** Pinned
  identity columns (`DataTable` `pinLeft`) stay `sticky`, but their `left`
  offset is **measured from rendered header widths** (`useLayoutEffect` +
  `ResizeObserver` in `components/tables/DataTable.tsx`), not hardcoded to
  `left:0` — a fixed offset made every pinned column collapse onto the first
  one as soon as the table scrolled. A right-edge fade (`bg-gradient-to-l`)
  signals there is more to scroll; it disappears once the container reaches
  `scrollWidth`.
- **Stat-card grids default to 2-up on mobile** (`grid-cols-2 …`) instead of
  1-up, so KPI tiles stay legible without an oversized single column
  (Pipeline Health, Payroll reconciliation).
- **Tap targets** (mobile nav rows, filter pills) target ~44px per the
  standard mobile hit-area guideline.

## 10. Filter-control convention

One rule, applied everywhere a screen exposes a filter:

| Option count | Control | Examples |
|---|---|---|
| ≤4 fixed options | `components/filters/FilterPills.tsx` | Payroll `View` (Reconciliation / Detail) |
| ≥5 options, or a dynamic/data-driven set | `components/filters/FilterSelect.tsx` (dropdown) | `Period` (7 date-range presets + Custom, incl. Last 90 days — Home goals on 90 days are 3 × the monthly goal, Issue #508; every Performance screen + Home); Order Quality `Source` (9 channels) |

Both are thin client components that read/write the same URL search param via
`useRouter`/`usePathname` (so filters are shareable/bookmarkable links, and the
Server Component re-fetches on navigation) — `FilterSelect` differs only in
rendering a `ui/select.tsx` trigger instead of a pill row, which keeps a
long option list from wrapping into multiple rows at narrow widths.

## 11. Grafana / console shared dataset

The console and the Grafana BHAGA Analytics dashboard read the **same**
`jarvis-bhaga-prod.bhaga.vw_*` views, populated by the **same** nightly
`daily_refresh.py` run (§3). There is no separate sync layer and none is
needed: a write from the console (goals, training shifts, restock) lands via
the same idempotent MERGE contracts the Slack path uses (§5), so the next
Grafana panel render and the next console page render both see it — they are
two read clients of one warehouse, not two warehouses.

## 12. Date range + aggregation

Every Performance screen (Sales, Labor, Order Quality) shares one
range/grain contract from `lib/filters/range.ts` + `lib/filters/period.ts`:

- **Cross-page persistence**: Period is stored in cookie `oc_range` (and
  `oc_from`/`oc_to` when custom). Aggregation is stored in `oc_grain`.
  `resolvePageRange` / `resolvePageGrain` prefer URL params, then cookies,
  then defaults (`this_month` / `day`). Home exposes Period only; Performance
  pages that show Aggregation inherit the shared grain cookie when the URL
  omits `?grain=`.
- **Range**: the 6 calendar presets (`7d`/`30d`/`this_week`/`this_month`/
  `last_week`/`last_month`, Monday-start weeks, America/Chicago) plus
  `custom`, which reads `?from=&to=` (two `<input type="date">`s in
  `DateRangePicker`) instead of a fixed window. Invalid/missing custom bounds
  fall back to the page default — never a thrown error on a malformed URL.
- **Grain** (`day`/`week`/`month`/`weekday`/`hour`/`all`, `AggregationSelect`): NOT a
  bind param — `bucketSql(grain)` returns one of the **whitelisted** SQL
  fragments (`date`, `DATE_TRUNC(…, WEEK(MONDAY))`, `DATE_TRUNC(…, MONTH)`,
  weekday DOW anchors, or `DATE '1970-01-01'` for **Entire period**), never
  string-interpolated from user input. **Hour of day** (Issue #227) is on
  Sales + Labor (`options={GRAINS}`); Accounting / Order Quality keep
  `GRAINS_WITHOUT_HOUR`. Sales Hour buckets on the **ops clock**
  (`ops_hour_local` / `ops_at_local_iso`, migration 056 — promised
  `pickup_at`/`deliver_at`, else ready/closed/created), falling back to
  `created_at_local_iso` when ops_* is null. Labor Hour explodes ADP
  `adp_shifts` in→out across clock hours (same DATE anchors) and pairs %
  with ops-hour Square net sales; schedule stacks / scheduled concurrent are
  hidden (JSON ranges aren't hour-bucketed). Hour extract always goes through
  `DATETIME(..., 'America/Chicago')` — bare `EXTRACT(HOUR FROM TIMESTAMP(...))`
  returns UTC and during CDT maps 7pm CT → hour 0 / "12am". `hourBucketSql`
  maps 0–23 onto DATE anchors `1970-01-01`…`1970-01-24`; labels are `12am`…`11pm`.
  **Stat** (`?stat=avg|total`, Issue #227): on Weekday / Hour of day only
  (Sales + Labor), FilterPills Average | Total — **Average** (default) = sum /
  calendar days in Period (hour) or / weekday occurrences in Period (weekday);
  **Total** = sum across the Period. Sparse hours no longer make Average ==
  Total. Day/week/month/all ignore `stat`. Labor % ratios are unchanged by
  Stat (num and denom scale together).
  `formatBucket(date, grain)` renders the bucket label
  (`"Jun 30"` / `"Wk of Jun 29"` / `"Jan 2026"` / `"Monday"` / `"2pm"` /
  `"Entire period"`) by parsing the `YYYY-MM-DD` string with a regex,
  deliberately bypassing `Date`/`Intl.DateTimeFormat` — those convert through
  UTC and shift the displayed calendar date by up to a day (and, for month
  grain, sometimes the wrong month) once a timezone offset is applied.
  **Entire period** (Issue #225) collapses the selected Period into one chart
  bar / table row across every Performance page that uses `AggregationSelect`.
- **Labor hours chart unit** (Issue #227): `/labor?unit=hours|pct` FilterPills —
  Hours (default) keeps PT/FT (+ schedule) stacks; **% of net sales** switches the
  Y-axis to BQ `hourly_pct`/`fulltime_pct`/`labor_pct` (completed actuals only —
  no schedule stacks / weekly hours goal).
- **Composition / Trend chart modes** (Sales first; reuse on other screens):
  Shared stack — do **not** fork per page:
  - Mode gating: `lib/filters/chart-mode.ts` (`parseChartMode`, `parseCompare`,
    `COMPARE_OPTIONS`, `assertModeFilterCoherence` — Breakdown only in Composition;
    Compare only in Trend as Off / Previous day / week / month dropdown).
  - Prior window: `priorWindow(win, displayGrain, compareGrain)` + `enumerateBucketStarts`
    in `lib/filters/range.ts` (Compare lag independent of Aggregation; e.g. day
    grain + previous week = each day vs same weekday last week).
  - Overlay + `% change`: `lib/charts/compare-series.ts` (`mergePriorSeries`,
    `pctChange`, `compareGrainLabel`) — two lines only (current + dashed prior);
    `% change` is tooltip-only (no third line / no right axis).
  - Rendering: `LineChartCard` (tooltip shows abs + `% change` when Compare is on)
    and `BarChartCard` for Composition.
  - Domain spine fillers stay page-local (e.g. Sales `fillSalesSpine`); merge
    helpers stay shared.
  Sales today: Composition may stack by Source (`breakdown=1`); Trend Compare
  uses `compare=day|week|month` (legacy `compare=1` = lag-1 Aggregation). Goal line only in Composition at day grain with all sources
  and no breakdown.
- **Rollup correctness**: additive metrics (`net_sales`, `orders`,
  `total_hours`, …) are `SUM()`-ed per bucket in `lib/bq/queries.ts`
  (`laborByGrain`, `forecastByGrain`, `forecastForwardByGrain`, `forecastAccuracyByGrain`); ratios
  (`labor_pct`, `orders_vs_prior_wk`, …) are **recomputed** from the summed
  components with `SAFE_DIVIDE`, never averaged — averaging a ratio across
  days silently gives the wrong number the moment day-to-day volume varies.
  `dow` (day-of-week) is `NULL` for `week`/`month` grain and the column is
  hidden client-side rather than shown blank.
- **Percentiles cannot be rolled up from a daily view** — `orderQualityByGrain`
  instead re-derives `APPROX_QUANTILES` per bucket from the raw per-ticket
  `vw_kds_per_item_min` view (migration 034), so weekly/monthly percentiles
  are exact, not an average-of-medians approximation.

## 13. Order Quality parity

Grafana's "Order KDS Times" panel (`dashboard.json` panel 52) is a per-order
investigation table filtered by date range, `order_source`, and a "Min /
Item" threshold — this had no console equivalent before. `kdsOrderInvestigation`
reproduces it: one row per ticket (`date_local`, `ticket_name`, `order_source`,
start/end, item counts, `min_per_item`, and a correlated `staff_on_shift`
lookup), filtered server-side by the same `source`/`onTime` params as the
percentile chart above it — so the Source dropdown now drives **both** the
aggregate percentile table and the per-order drill-down, matching Grafana's
"one filter row governs every panel on the tab" behavior instead of the two
diverging independently.

Issue #225: the dual line charts (aggregate + by-source) are replaced by **one
`BarChartCard`** with **Metric** (P95 | Average = `AVG(per_item_min)`) and
**View** (Aggregate | By-source, grouped bars). On-time goal defaults to **8m**
(pills 5/8/10). **Source** is a multi-select (`FilterMultiSelect` / `?sources=`,
same contract as Sales).

## 14. Labor page (Issue #213)

`/labor` shows historical ADP hours plus forward ADP Team Schedule (no forecast-model numbers):

- **Scheduled vs actual** cut at yesterday CT. **Sync ADP** (Labor + Payroll, Issue #337; `syncAdpAction` / `lib/bhaga/adp-sync.ts`) runs `BHAGA_ADP_SYNC_ALL` (local or Cloud Run) → Timecard XLSX + `adp_shifts`/`adp_punches`, Team Schedule (`adp_scheduled_shifts`, `adp_open_shifts`, `adp_unavailability`), Earnings, Liability and pay_info rates in one login; never a payroll draft. The button polls until that Cloud Run execution finishes (usually about 20 minutes; it keeps watching up to the job's 60-minute task timeout) and does not report a timeout while the execution is still running (Issue #399, `lib/labor/sync-adp-poll.ts`).
- **Scheduling (Issue #337)** lives in `LaborCoveragePanel`: `ScheduleInputsPanel` edits per-store rules (`labor_schedule_rules`, append-only versions via `saveScheduleRulesAction` / `lib/labor/schedule-rules-store.ts`; unsaved edits preview in the draft), `ShiftDraftSummary` shows `draftDay` output (roster = people on the ADP schedule in the next 8 weeks; ADP unavailability trims candidate shifts via `lib/labor/unavailability.ts`). `AdpAvailabilityCard` lists pending/expiring ADP requests and scheduled-while-unavailable conflicts. `AdpScheduleFinalize` (the suggested week's card) only stages: `suggestedChanges` turns suggested shifts ADP lacks into `shift-add` / `open-add` and the week's ADP drafts (`adpDrafts`) into `shift-publish`, which join the **Changes to ADP** tray below — the old Save-as-drafts / Publish-week actions are gone (Issue #434). Its **Send schedule message** starts `BHAGA_ADP_SCHEDULE_WRITE=dm` and polls `schedulePushStatusAction`. Weeks saved by the retired drafts flow keep their locked plan (`savedPlan` over `labor_schedule_pushes`). **Draft options & open-shift assign (Issue #412):** `ShiftPersonPicker` lists every eligible person per draft shift (`DraftShift.options`); picks are pins (`labor-draft-picks:v1:<store>`) that re-draft the week. `OpenShiftDayList` lists the selected day's ADP open shifts (slot ids `openShiftSlot`) with checkbox + picker, per-row Edit / Delete, staged adds and **Add open shift**; the selection persists in `labor-open-assign:v1:<store>`. **Changes to ADP** (Issue #434): every staged change — `ShiftChange` (`lib/labor/adp-changes.ts`: open-add/assign/edit/delete, shift-add/edit/delete/reassign/publish/to-open) or unavailability `StagedChange` — is one `AdpChange` in `labor-adp-changes:v1:<store>` (pruned against the ADP read by `pruneQueue`); ticked open shifts join as open-assign lines. `EntrySheet` hosts the person drawer (**Upcoming shifts**) and the shift / open-shift sheets. `AdpChangesTray` (sticky) reviews them (`trayLines`) and confirms in a `Sheet`; `applyAdpChangesAction` validates (`validateAdpChanges`), checks per-area access (`holdsAccess`), queues `adp_shift_changes` / `adp_unavailability_changes` under one batch (`lib/labor/adp-change-store.ts`) and starts `BHAGA_ADP_SCHEDULE_WRITE=apply`; the tray polls `adpChangesStatusAction`, drops applied/skipped changes and `router.refresh()`es. The **Suggestions** switch (`labor-show-suggestions:v1:<store>`) hides every draft/suggestion surface. **Open shifts** (Issue #342): `laborOpenShiftHoursByGrain` (schedule window, gate `showChartOpenShifts`) feeds the `open` series (`Series.pattern: "hatch"` in `BarChartCard`); tooltip adds Open (unassigned) + Total if filled, which the weekly Goal compares against. `laborOpenShiftDays` (whole chart window) feeds `LaborCoveragePanel` open lanes (`buildOpenLanesForDate` greedy packing; chip `+N open`; headcount stays people-only). `adpScheduleHorizonEnd` also considers `adp_open_shifts`. Target date = past coverage chip or closed period end, else yesterday CT. Horizon: up to **8** forward weeks (stop when the Team Schedule › chevron does not advance); draft weeks are included when ADP shows them in the same grid (Issue #230). **New-hire training (Issue #450):** `StaffingBasics.training` (versioned in the same rules; `NewHireTrainingRules` edits it) feeds `lib/labor/new-hire-training.ts` — `trainingProgress` counts supervised openers/closers over actuals since `TRAINING_HISTORY_FROM` + upcoming ADP shifts for people hired on or after `TRAINING_FROM` (hire date from `adpHireDates` → `adp_hire_dates`, else first shift); `draftDay` / `fillOpenShift` take a `DraftTraining` and only place a trainee beside experienced coverage, otherwise leave the slot open with `DraftShift.blocked` reasons; `buildDrafts` carries the remaining count across weeks. `StaffTagsContext` (`components/labor/StaffTag.tsx`) tags people in `ShiftPersonPicker` / `ShiftDraftSummary` / lanes. **First-month cap (Issue #539):** `lib/labor/first-month.ts` — `firstMonths` finds people whose first ADP shift (same history as training) is on or after `FIRST_MONTH_FROM`; `buildDrafts` runs each week on `capFirstMonth(roster, weekStart, …, staffing.firstMonthWeekHours)`, which lowers `maxWeekHours` / `targetWeekHours` for weeks starting before first shift + 1 month; `startDraftedMonths` starts the month of someone with no ADP shift at their first drafted shift (weeks draft in order).
- **Paid PTO** (ADP “Approved Time Off” / PERSONAL cells) counts toward scheduled hours so emp sums match the ADP footer; rows are tagged `hour_kind` (`shift` | `pto`). Labor page **PTO** filter defaults to Include; **Exclude PTO** drops `hour_kind=pto` from scheduled charts/coverage.
- **Wall → paid**: per-employee week chip scales wall-clock ranges down (unpaid meal); never inflates when days are missing.
- **Avg concurrent** uses per-bucket first→last span (one FT ≈ 1); schedule concurrent from wall-clock ranges.

- **L1** one bar chart: Period + Aggregation (incl. Weekday / Hour of day) +
  Stat Average|Total on those grains; Hours | % of Square net sales
  (`labor $ / net_sales`); schedule stacks omitted on Hour.
- **L2** avg concurrent (same Aggregation/Stat; Hour = fractional headcount
  in that clock hour).
- **Staffing coverage** (day chips + swimlanes): always shows ADP scheduled
  segments when the schedule window has rows — **not** gated by Aggregation
  (Hour included). Hours/Concurrent keep Hour schedule-hide (#227 / #243).
  Open/refresh selects **today** (America/Chicago) when that day is in the
  Period strip; a chip click still sticks until the next full load.
- **L3** hours-per-person bar for the same Period, stacked like L1 (Issue #335):
  clocked hours (`laborHoursPerPersonDaily` over the actual punch window) plus
  ADP scheduled hours for the days after the handoff (`scheduleTakesOverFrom`;
  the same `laborScheduledShiftDays` rows the coverage/concurrent views use),
  **cut at Period end** — no date axis, so the schedule-horizon extension is not
  counted. PT/FT actual + slate scheduled palette; honours Labor type and PTO.
  Scheduled names resolve through `employee_aliases` (ADP schedule says
  "Johnson, Dolce J", clocked says "Johnson, Dolce") — which also fixes the
  Staffing coverage swimlanes. Totals round half-up on exact minutes (87.35 h
  shows 87.4, not float-truncated 87.3).
- **L3b** single-person hours chart (`?person=`, `FilterSelect` in the card
  header; defaults to the top L3 bar): `LaborHoursChart` with `person` set, on
  L1's spine and handoff — same Aggregation, Stat, Labor type and PTO. No labor
  % or weekly Goal (store-level). Hour of day shows a note instead (would need
  per-shift clock-hour allocation per person). Built in
  `lib/labor/hours-per-person.ts` from the day-level rows L3 already loads.
- Forecast nav/page removed from Operator Console; BQ/Grafana forecast pipeline kept.
- Forward Wage/Paid/Blended lenses and `laborForwardSummary` are no longer
  surfaced on the Labor page (scheduled-shifts UI deferred).

Legacy spike notes for ADP schedule / burden: `docs/operator-console/adp-forward-labor-spike.md`.


## 15. Query cache (one shared layer, table-versioned)

Each page view used to run 10–30 BigQuery jobs, and BigQuery charges ~0.5–2 s of fixed
overhead per job however small the data. `q()` (`lib/bq/client.ts`) now reads through
`lib/bq/cache/`; writes (`mutate`, `submitQuery`, any non-SELECT `q()`) are unchanged.
Routes stay `force-dynamic`, so IAP still checks every request — only query *results* are cached.

There is **one** cache layer, in Firestore, shared by every console instance: no per-instance
memory, so two people (or two Cloud Run instances) never see different numbers.

```mermaid
flowchart LR
  R[Page render q()] --> K{key = SQL + params\n+ version of every table/view read\n+ ~schema + UTC hour}
  K -->|hit| FS[(Firestore console_query_cache)]
  K -->|miss| BQ[(BigQuery)] --> FS
  W[Any writer: nightly · Slack · console · bq CLI · future webhooks] --> BQ
  BQ -->|audit log| SINK[log sink bhaga-bq-writes] --> PS[Pub/Sub] -->|OIDC push| WH[bhaga-webhook /cache/bq-write]
  WH -->|v += 1| V[(Firestore console_cache_versions)]
  C[console mutate()] -->|v += 1, before returning| V
  V --> K
```

- **Versions, not deletes.** `console_cache_versions/{table}` `{v, updated_at, source}` holds a
  counter per table; `~schema` moves on any table/view/routine (re)definition. Every committed
  write to the `bhaga` dataset — whoever makes it — lands in BigQuery's data-access audit log
  (always on), which the sink forwards to Pub/Sub and `cloud/webhook/cache_versions.py` turns
  into atomic increments. A bump changes every key that read the table; the old entry is never
  addressed again and expires by Firestore TTL (`expire_at`, 6 h). A future Square
  webhook that writes BigQuery is covered with no cache code. Provisioning:
  `scripts/provision_console_cache.sh`.
- **Freshness.** The console's own writes bump before `mutate()` returns, so the re-render after
  a save is fresh. Outside writes are fresh once the audit log → push lands (seconds; the agreed
  bound is ≤ 60 s). Each request reads the versions once (`React.cache`).
- **Dependencies.** `deps.ts` gets each query's tables from a free dry run (`referencedTables`,
  views and table functions expanded by BigQuery), plus every `bhaga.<name>` the SQL names.
- **Server actions never use it** (`next-action` header): status polls and writes read live.
- **Clock.** Keys carry the UTC hour, which covers `CURRENT_DATE('America/Chicago')` in views;
  SQL reading the clock (`CURRENT_TIMESTAMP` …) gets a per-minute key; `RAND` / `GENERATE_UUID`
  is never cached. `__tests__/query-cache-policy.test.ts` fails if a migration adds a view or
  table function that reads the clock beyond `CURRENT_DATE`.
- **Exactness.** Only results that survive a JSON round trip unchanged are cached; a hit is a
  fresh parse, so callers can mutate rows. `?cache=verify` (header `x-console-cache: verify`)
  re-runs reads live and records `verify-match` / `verify-diff` (`/api/cache-stats`);
  `?cache=off` bypasses.
- **Fail live, never stale.** Firestore unreachable, a failed dry run, other datasets or ≥ 50
  referenced tables → the read goes to BigQuery. Previews read the shared versions but write
  entries under their own namespace and never bump.
- **On by default**; kill switch `CONSOLE_QUERY_CACHE=off`. Previews set the env from whether the
  feed subscription exists.
- Operating it (stats, probe, switch `CONSOLE_QUERY_CACHE`): `RUNBOOK.md` §17.
