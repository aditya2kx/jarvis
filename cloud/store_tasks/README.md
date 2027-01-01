# Store Tasks

Shift checklists for the stores (opening, shift change, closing), the closing count, and
deep-clean photos. The stores' task app. Three deployables, one job each:

| Piece | Code | Runs as | Job |
|---|---|---|---|
| Tasks API | `cloud/store_tasks/` | Cloud Run `store-tasks-api` | The only reader and writer of task data. All rules live here. |
| Staff app | `apps/store-tasks/` | Cloud Run `store-tasks` (static files, public) | **The one link** everyone opens: "Sign in with Google", or "Set up this iPad for the shop". Talks only to the Tasks API. |
| Google sign-in hop | the same image | Cloud Run `store-tasks-app` (Google sign-in) | Only `/v1/handoff`: Google proves who you are, then the browser goes back to the one link. Its pages redirect there. |
| Old shop link | the same image | Cloud Run `store-tasks-shop` | Redirects to the one link, so a bookmarked iPad still lands there. |
| Slack bridge | `cloud/store_tasks_slack/` | Cloud Run `store-tasks-slack` | Turns task events into Slack posts and Slack messages into tasks. |

Nothing here imports from, or is imported by, BHAGA or the Operator Console. Other systems
reach it through its HTTP API or its events.

```
iPad (staff app) ──HTTPS──▶ Tasks API ──▶ Firestore database "storetasks"   (tasks, templates, staff, counts)
                               │      ──▶ GCS jarvis-store-tasks-photos     (photos)
                               │      ──▶ Pub/Sub store-tasks-events ──▶ Slack bridge ──▶ Slack
                               ◀── BigQuery adp_scheduled_shifts (read-only copy in shared_shifts)
nightly inventory (BHAGA) ──GET /internal/stores/<s>/closing-counts──▶ Tasks API
```

## How it works

- **Templates → daily lists.** A manager edits task templates (title, how-to, shift, order,
  weekdays, photo needed). Each day's list is built from them the first time anyone opens
  the day. Document ids are `{store}_{date}_{template}`, so building twice changes nothing.
  A task that needs a photo cannot be marked done without one, by anyone — a manager who
  wants an exception turns the requirement off for that task.
- **One link, every kind of sign-in.** "Sign in with Google" on the one link goes to
  `/signin`, which hops through the Google-gated `store-tasks-app` (Cloud Run direct IAP, the same
  building blocks as the Operator Console: [`skills/google_signin/`](../../skills/google_signin/README.md)).
  There the API verifies Google's signed assertion, checks the account is on the store's list
  and sends the browser back with a 30-day device token in the URL fragment (never sent to a
  server); the app keeps it and it is renewed whenever the app loads. Removing the account stops
  it at the next call. The hop always uses the gate's deterministic host, never the hash host.
- **Who ticked.** A shared Google account (a store iPad) asks for a name and PIN; a person's own
  Google account goes straight in as them, no PIN. The tick records that person and the time.
  Sessions last 12 hours and a shared account locks after 3 idle minutes.
- **The shop device.** The shop iPad has no Google account. On the one link it taps "Set up this
  iPad for the shop" and enters the store's 6-digit shop code once (a manager sees and issues it in
  Manage → Sign-in — every store they manage is listed, digits in plaintext, or leave blank to
  auto-issue); it then keeps a device token, renewed whenever the app loads, and works as "Shop".
  Crew never sign in there: they pick who is doing each task, and a tick from the shop counts for
  the task's assignee. A manager taps Manager and enters their PIN to manage; it falls back to the
  shop after 3 idle minutes. Changing the code signs every shop device on that store out (prior
  codes stay in `shop_code_history`). Ten wrong codes within 15 minutes, from anywhere, pause shop
  sign-in for 15 minutes; devices already signed in keep working. A code set before digits were
  stored shows as “needs rotate” until a manager issues a new one.
- **One origin.** The app's nginx passes `/v1/` on to the API. On the sign-in hop it re-sends
  Google's signed assertion as `X-Signin-Assertion` (Google's front end drops `x-goog-*` headers
  between services) and the API verifies it against the hop's audience. Calling the API without
  a device token or a Google sign-in is refused.
- **Who is doing it.** Anyone signed in picks a person for a task, or for every unassigned
  task on a list at once. Only people Active in the latest ADP directory
  snapshot (`adp_directory_status`) can be picked; the hourly sync sets `adp_active` on each
  person, adds anyone employed who is missing, and changes nothing if the snapshot is empty.
  A nickname is linked to its ADP name through the person's `adp_name`. Nothing is assigned
  automatically. The ADP schedule (copied hourly from BigQuery into `shared_shifts`, so the
  tablet never waits on the warehouse; BigQuery stays the source) only puts the people
  scheduled today at the top of the picker. **Start / Mark done needs a person first** (store
  days and leadership projects): the task sheet shows Who → photo (if needed) → done. On the
  store day list the left control **selects** tasks (not one-tap done); Mark done is from the
  open sheet or the bulk bar (Assign / Mark done / Reopen; managers also Need photo). Each row
  shows when it was last updated. One **Done** filter (`DoneFilter`, `ui.doneShown`) picks which
  done work shows — Hide, the last 1 / 3 / 7 days, a date range (From any past day, To today
  unless moved back), or All; open work always shows, however old. `POST /v1/tasks/photo-rule` is the
  manager bulk photo-required path. The shop device never credits "Shop" — it always counts
  for the assignee. Shop is never in the assignee list.
- **Manage → Tasks / Counts.** A manager adds, edits, reorders and **deletes** repeating tasks
  (delete stops them from today on; history stays). Opening any Store Tasks–owned task also
  shows **Edit task** for managers (same form: photo required, recurring, delete). Named people
  add from the day list (**Add** in the header or bottom row); the shop identity cannot.
  Manage → Counts
  edits closing-count fields (name, section, unit, example); staff type quantities only (units
  shown beside the inputs); blank units get section defaults; Houston with blank units copies
  Austin's once. The closing count sits as a normal row on the closing list (not pinned), shows
  yesterday beside each field, requires who did it, and requires every stock field (tubs + % /
  boxes + stacks need both numbers). The form is a wider sheet with fixed-size quantity boxes
  so iPad and desktop stay tappable.
- **One task.** Opening a task shows how to do it, example photos or short videos (up to 30 MB)
  of how it should look, photos from earlier days, today's photos (any task takes photos, from a phone camera or a
  computer's files), its steps and the team's notes. A manager edits the how-to and example
  photos there; on a recurring task the edit applies every day from today. A task added for
  one day can be deleted by whoever added it or a manager.
- **Adding, repeating, copying.** One form creates, copies and changes tasks. Anyone adds a
  task for the day. A manager can make it repeat: every day, chosen weekdays every 1–12
  weeks, or a day of the month, with optional first and last dates. A day's list holds only
  what is due that day. Changing a repeating task's schedule or shift updates lists already
  built from today on (open, untouched tasks only). Duplicate on any task opens the form
  filled in from it, and a copied repeating task keeps its example photos.
- **Order of work.** Each shift lists tasks in the order the crew does them (the definition
  `order`, also applied to how history days are shown). A manager moves a task up or down in Manage → Tasks (`POST /v1/templates/order`), which
  keeps the previous order in the template history and re-orders lists from today on.
- **Finding a task.** "Find a task" above the list filters the shift by words in the title and
  offers a jump to other shifts that also match. A task with steps shows folded; "Show steps"
  opens it, and it opens by itself when only its steps match the search or filter.
- **Photo-needed ticks.** Ticking a task that needs a photo opens the camera; the photo is
  saved and the task ticked in one step.
- **Feedback.** One Feedback button, on the day list and in Manage: "Something's wrong" or "Idea", text and an
  optional photo. The app sends with it where the person was (screen, day, shift, open task,
  app build, device, offline queue) and their last 100 steps (screens, taps, API calls with
  status and time, JavaScript errors), kept only in the tab's session storage. It is stored in
  the `feedback` collection, logged as `store-tasks feedback id=…`, and DMed to the operator by
  the BHAGA bot (`SLACK_BOT_TOKEN` from secret `slack-bot-token`,
  `STORE_TASKS_FEEDBACK_SLACK_USER`); a failed DM logs `reason=feedback_notify` and never
  fails the send. Managers read and close it in Manage → Feedback.
- **Projects.** Apart from the stores, a project is a private list of action items for a few named
  people (`tracker.py`, collections `trackers` and `tracker_items`), at `/p/<id>` on the same link,
  created with `admin project`. A member is known only by their own Google account: they need no
  staff record, PIN or store access, and a Google account that is on a project but not a store is
  sent to its project from the front page. Someone on more than one place (their store's tasks and a
  project, or two projects) gets a workspace switcher top left on every screen (`GET /v1/projects`,
  `Projects.tsx`): a tile with the place's name; a menu on wide screens, a sheet on a phone. Everyone else, and the shop device, sees nothing of projects.
  A project is built from the same pieces as a store's day (`parts.tsx`: task row, search, All / Mine /
  Unassigned with the Done filter, the side panel or sheet, done bar, who is doing it, notes; `People.tsx`
  picker, which picks several people on a project; `Photos.tsx` grid, viewer and Add photo), so both
  work alike. A task has the people doing it, store tags, a due date (mandatory), points, photos and
  notes, an optional priority (Urgent / High / Normal / Low), and Duplicate; it
  stays open until ticked, and Start marks it In progress (`started_by`) on the way; Undo on a tick goes
  back to In progress if it had been started.   Who is doing it is one choice — the tabs All / Mine / Unassigned / Person ▾ (`PersonSegment`; picking someone lights that
  segment and releases the others). The list also narrows by priority and by when work was done (`FilterSelect`,
  the same Done filter as the store day list, by `done_at`), and
  sorts urgent first within each person's group. Open rows show an Updated line. It can repeat with the store tasks' picker
  (`Repeat.tsx`) and schedule rules (`Tasks._schedule`, `model.due_on`): ticking a repeating task
  adds a fresh open copy (`repeat_of`) due on the schedule's next day after the later of its due
  date and today, and undoing the tick takes that copy back unless someone has noted, changed or
  photographed it. Its photos are kept under `_projects/<id>/` and
  served only to members (`GET /v1/projects/<id>/photos/<path>`), never by a store's photo route; Done
  starts on the last 7 days, and the list is open work by due date (none last) then priority, done work below, as a project never starts over like a day. A task can't be added without a due date, or have it cleared; a repeating one takes its first day from the schedule. No priority means Normal (`Tracker.add`). The task's **Activity** lists every change from its `log`, such as a moved due date or a new assignee, with who and when (`taskActivity.ts`). Due date, priority and who is doing it can be changed right on the list (`RowFields.tsx`); a changed row keeps its place until the filter changes. `admin project-defaults --id <project> [--apply]` fills the same on open items that lack them (done items and set values untouched; `updated_at` unchanged). **Add a task** opens one form (title, points,
  who, priority, store, due, repeat) and saves in one step. **Or add several from meeting notes…**
  still uses `tracker.parse` (a line of only names starts a group, numbered/plain lines are tasks,
  indented lines are points) and a **Review tasks** step before anything is added. Report a problem
  works there too (`POST /v1/projects/<id>/feedback`): it lands in
  Manage → Feedback and the Slack DM of the store whose manager runs the project (`Tracker.home`). Each change to an item keeps
  what it said before (`log`), and each change to who is on it is added to the project's `history`.
  No reminders.
- **Any screen.** Phone: one column, a task opens as a sheet. iPad landscape and desktop:
  the list and the open task side by side.
- **Pull to refresh.** Pull down at the top of a list and let go: the app reloads (fresh tasks
  and any new version; queued ticks are kept). Each screen's list scrolls, not the page, so
  neither Safari nor the home-screen app has a built-in one.
- **Offline.** The app shell and the day are kept on the device. Ticks and assignments made
  offline queue on the device and send when the connection returns; a repeated tick is a
  no-op. Photos and notes need a connection.
- **Closing count.** Includes its photos. The nightly inventory job reads it through
  `closing-counts`: one record per count sent in the app, with `business_date` (the day counted)
  and each field's `section`; the ingest keeps only `Bases` (the Fruit section's "Mango" is boxes,
  not tubs). Counts from history days are already in inventory and are not served again.
  Bases are entered as `tubs + %` (e.g. `38+20%` → 38.2 tubs: whole tubs plus the open tub's fill).
- **Events.** `task.completed`, `task.reopened`, `task.created`, `shift.summary`,
  `count.submitted` on Pub/Sub. A failed publish is logged and never fails the tick.

## Access

| Caller | Proof | Can do |
|---|---|---|
| Anyone | none | `GET /health` |
| Google account not on the list | Google sign-in | Nothing (Google refuses; the API also answers 403) |
| Shared account (store iPad) | Google sign-in → device token (`X-Shop-Device`, kind `google`) | See the store's shifts and staff names |
| Shop device | shop code → device token (`X-Shop-Device`) | Tick, assign, add photos and notes as "Shop" (no PIN); cannot add or change tasks; managers sign in on it with their PIN |
| Crew | Google sign-in + PIN session (`X-Staff-Session`) | Read days, tick, undo own ticks, assign anyone, add photos and notes, remove own photos, send the count, add a one-off task and delete their own |
| Manager | Google sign-in + 6-digit PIN session, or their own Google account | Also: how-to text and example photos, templates, people and PINs, sign-in accounts, **see and issue shop codes** (plaintext on Manage → Sign-in for every store they manage; omit digits to auto-issue; rotate signs that store’s shop devices out), history, undo anyone's tick, remove any photo or one-off task |
| A project member | Their own Google account (sign-in hop → device token, kind `google`); no staff record, PIN or store access | `/v1/projects*`: see, add, change, tick and comment on that project's action items. Everyone else, the shop device included, gets 404; store routes still refuse a project-only account. Only its admin changes who is on it, which also adds or removes them on the Google sign-in list |
| Scheduler, nightly job, Slack bridge | `Authorization: Bearer` internal token | `/internal/*` |

PINs are stored as scrypt hashes; shop codes keep a scrypt hash for enroll plus the plaintext
digits for managers on Manage → Sign-in. Five wrong PINs lock that person for five minutes. An
account can only see its own store. Adding or removing an account in Manage → Sign-in also
adds or removes it on the app's Google sign-in list, so the two never drift.

**More than one store.** A person's own account has a home store and may also open others
(`also`: store → their staff id there, set by `admin account`, or by a manager adding the email on the Sign-in page, for an email whose
home is another store; removing it there drops only that store, and Google sign-in stays while one is left). The switcher lists each of their stores; picking one sends `X-Store` on every request and
the API treats the account as that store's (`Tasks.account_in`), so roles, PIN-free sign-in and
sessions are per store. A change queued offline in one store still lands there after a switch (its
session names the store). The shop device and shared accounts have only their own store.

## History days and new stores

`cutover_date` on the store is the first day built here. Earlier days are **history**: everything
stored for them stays viewable, shown with the task definition's current how-to, order and photo
rule, and nothing about them can change (ticks, assignment, photos, notes, edits, one-day tasks
and the closing count are refused). Stored records are never rewritten. A store with no
`cutover_date` has no history.

```bash
python3 -m cloud.store_tasks.admin seed --store palmetto            # store config from stores/<id>.json
python3 -m cloud.store_tasks.admin manager --store palmetto --name "First Last" --pin 123456
python3 -m cloud.store_tasks.admin account --store palmetto --email ipad@example.com --label "Front iPad"
python3 -m cloud.store_tasks.admin account --store palmetto --email me@example.com --staff "First Last"   # own account, no PIN
python3 -m cloud.store_tasks.admin cutover --store palmetto --date 2026-12-01
python3 -m cloud.store_tasks.admin photo-sizes --store palmetto      # thumbnail + screen-size copies of stored photos
```

A new store: add `stores/<id>.json`, run `seed` with its `cutover_date` set, copy another
store's task list and closing-count fields, then add people and its iPad's Google account.

```bash
python3 -m cloud.store_tasks.admin seed --store houston
python3 -m cloud.store_tasks.shared_sync --store houston                       # ADP crew from bhaga_houston
python3 -m cloud.store_tasks.admin copy-templates --from palmetto --store houston
python3 -m cloud.store_tasks.admin manager --store houston --name "First Last"  # no --pin: signs in with Google
python3 -m cloud.store_tasks.admin account --store houston --email me@example.com --staff "First Last"
```

Photos are served at `?size=thumb` (480 px) or `?size=view` (1600 px); copies live under
`<store>/_sized/<size>/` and are made on first request when missing. Originals (up to ~8 MB)
are only sent for downloads. Latency target: p99 ≤ 500 ms per action (`/v1/days` reads in parallel;
the API's startup probe `/health/ready` opens Firestore and Storage before an instance takes traffic).

## Operate

- **Deploy:** `.github/workflows/store-tasks-deploy.yml` on merge to `main`.
- **One-time setup:** `bash cloud/store_tasks/provision.sh` (service account, database,
  bucket, topic, secrets). Run `python3 scripts/gcp_access_probe.py` first.
- **Schedule:** one Cloud Scheduler job, `store-tasks-tick`, every 10 minutes →
  `POST /internal/tick` (duty summaries every call, schedule copy and Slack account links hourly).
- **Failures** log one line starting `store-tasks fail reason=…` with the store and cause.
- **Local run:** `STORE_TASKS_BACKEND=memory` uses in-memory storage; tests use the same.

```bash
python3 -m pytest cloud/store_tasks cloud/store_tasks_slack -q
cd apps/store-tasks && npm test && npm run build
```

## Duty summaries

Three posts a day in each store's Slack running channel
(`summaries.py` decides when and what, the Slack bridge words and posts it): tasks done and left,
shoutouts (ticks per person), and the first five tasks still to do.

- **Settings:** Operator Console → Automations → Duty summaries, per store and shift: on or off, when
  (minutes after the last task is due, or a set time), the Slack channel, and each task's due time;
  also preview, a test to `#palmetto-app-drafts`, and what was sent. Saved here in `summary_settings`
  (last 20 versions kept) through `GET|PUT /internal/stores/<s>/duty-summaries`; the console gets
  channels and wording from the bridge (`GET /internal/channels`, `POST /internal/summary`, which
  only sends its test to the drafts channel). Automations that tag people read the saved Slack accounts
  from `GET /internal/stores/<s>/slack-accounts`. The bridge's read and post routes accept only the
  channels `internal_access` lists (recognition plus the store profiles' own).
- **When:** unless changed there, 30 minutes after the last task on that shift's list is due, checked
  by the 10-minute tick. A task added with a later due time moves the post.
- **Due times:** a repeating or one-day task can have its own ("Due by" in the task form); without
  one it is due when its shift is. `admin due-times --store houston --from palmetto` copies another
  store's times by title, moved by the gap between the stores' shift times. `--apply` saves.
- **No post** when nobody opened the day's list (closed), or when it would be over 2 hours late.
- **Once:** recorded in `posts` (`<store>_<date>_<shift>_duties`) before publishing; the record is
  removed if publishing fails, so the next tick tries again.
- **Link:** every post ends with a link to that store, day and list
  (`/?store=<id>&date=<YYYY-MM-DD>&shift=<id>`). It survives Google sign-in; a reload shows today again.
- **Tags:** each person ADP employs has one Slack account, saved as `slack_id` on their staff record, and no
  two people share one (one person working in two stores keeps the same account in both). The hourly
  `slack_people` job links anyone with exactly one free account of the same first and last name (or ADP
  name). Manage → People lists who is still unlinked, and who is in the store's channel but linked to
  nobody; a manager picks the account on the person. Unlinked people are matched by name, else shown untagged.
- **Credit** goes to the person the task is assigned to: reassigning a done task moves it (`Tasks.assign`).
  Headlines are a fixed set picked by progress.

## Customer reviews

Every review, any rating, is saved in `reviews` and posted once to Slack (`reviews.py` decides when and where,
the bridge's `format_review` words it: thanks for 5 stars, no names, no blame, the shared bonus on every post, and a
soft-nudge reminder unless the review is low). Each links to that one review on Google Maps, which opens without signing in.

- **Source: Google's Business Profile API**, both stores, read every 15 minutes by the Cloud Run job `store-tasks-reviews`
  (`review_google.py`): the 50 reviews last written or changed go to `POST /internal/stores/<s>/reviews`, and the total and
  rating Google shows go to Goals & bonus. When fewer are saved than Google shows (first run, long outage) it sends them all.
  Each store's listing is `google` in `stores/<store>.json` (`location`, and `cid`, its public Google Maps id).
- **Which API:** `businessprofilereviews.googleapis.com/v1alpha`. The older `mybusiness` v4 reviews API can't be switched on for
  this project. It is an alpha version, so Google may change it; `reason=review_google` in the log is where that would show.
- **Access:** secret `google_business_adi_palmetto`, readable only by that job's identity. Google has no read-only permission
  for this, so the code only ever sends GET.
- **A review already saved** (some came from Google's emails, with a short comment and no exact time) is completed, not
  repeated: both carry the same public id. If a customer edits a review the saved copy follows; the Slack post is not changed.
  Another source uses the same route with its own `source` and `key`; sending a review twice changes nothing.
- **Settings** per store (`review_settings`, last 20 versions kept), changed in the Operator Console (`/automations/google-reviews`) through
  `GET|PUT /internal/stores/<s>/review-settings`: `enabled`; `mode` `right_away` or `daily` with `at`; `channel_id` and
  `channel_name` (none = the drafts channel). Not on that page: `bonus`, the dollars shared by the
  crew on shift for a 5-star review, and `bonus_from`.
- **Posting:** straight through the bridge (`POST /internal/reviews`), not the event queue. A review counts as posted only once Slack
  has it; until then it is tried again, and the bridge first looks in the channel so one is never posted twice.
- **Bonus:** the post announces it; payroll pays it from the same saved reviews (`GET /internal/stores/<s>/review-bonuses`,
  [`docs/google-reviews-source.md`](../../docs/google-reviews-source.md)).
- **Alerts:** `watch.py`, with every tick, messages the owner once when something stops and once when it is back.
- **Failures:** `reason=review_google_access` (the grant), `reason=review_google` (one store; the other still runs) and
  `reason=review_google_id` (a review whose public id could not be read; it is left out, not saved under another id).

## Instagram posts

Posts about each store, read twice a day (7 AM and 7 PM) by the Cloud Run job `store-tasks-instagram` (`instagram_job.py`)
through Apify, a paid reader of public pages. No Instagram account of ours is used. Shown with the Google reviews in the
Operator Console (`/reputation`); the rules agreed with the owner are in
[`docs/plans/i643-goals-bonus-decisions.md`](../../docs/plans/i643-goals-bonus-decisions.md).

- **Finding them:** posts and stories that tag `@palmettosuperfoods`, our own posts, and a weekly search for the rest. A post
  that names us nowhere is not looked for; add it by its link.
- **Which store** (`instagram_place.py`): the words first (tag, place, caption, creator), from each store's `instagram` block in
  `stores/*.json`; then the pictures or the video, read by Gemini and compared with photos of the stores kept in the private bucket
  (`social-reference/<store>/`, never in git: they show customers). Not sure = saved with a question for a person (`check`).
- **Creators marketing announces** (`instagram_visits.py`): each run reads the last 30 days of both running channels through the Slack
  bridge and picks out creators said to be visiting, whatever the wording; a handle must really be in the message. Their posts go to that
  store unless the post itself points elsewhere. Their own pages are read too, so one that shows our cup without tagging us is found:
  for 21 days after the visit, stories every day and posts every 3 days, each until one is found. Those three numbers are set in the
  console (`/automations/google-reviews`) for every store, and a store can have its own (`social_settings/all`, and `lookup` on the
  store's document). Newest visits go first. Once 90% of the month's money is used, only half of what is to spare goes to them (`skipped creators=` in the log), and if the
  money will not last until Apify's month renews, `watch.py` messages the owner once (state `all.money`) with the dollars missing (`to_buy`), and again when it is back. A story we also shared is kept once.
- **What a person sets wins** over every later read, and can be undone. `social_posts` keeps each change and each reading.
- **Counting** (`social.facts`, goal kind `social`): creators' and customers' posts only. Palmetto's own never count. `posts` is how many were
  posted in the period; `reach` is the likes and views gained in it. A number Instagram hides is unknown, not zero.
- **Slack:** the new posts of one check go out together, never Palmetto's own. Settings per store (`social_settings`, last 20 versions
  kept), changed in the console (`/automations/google-reviews`): `enabled`, the channel, and `managers`, which shows that
  store's managers the link to the page on their Instagram and review goals. They also need console access, limited to their store.
- **Cost:** each run has a spending cap and the job stops reading extras when Apify's month runs low. `python3 -m cloud.store_tasks.instagram_job
  --dry-run` shows what a check would save; `--links FILE` loads older posts without posting them.
- **Alert:** `watch.py` messages the owner after 26 hours without a good read. Failures: `reason=instagram…`, `reason=social_link`, `reason=social_post`.

## Goals & bonus

Each manager's monthly and quarterly goals, what happened, and what the owner decided, at `/goals`. What was agreed with
the owner, and why: [`docs/plans/i643-goals-bonus-decisions.md`](../../docs/plans/i643-goals-bonus-decisions.md).

- **Who sees it:** the owner, and managers he ticks under Access. A manager gets only their own goals and bonus. Anyone else
  gets a 404 and no entry in Switch project. Only the owner excuses, counts, awards, edits goals and approves for payroll.
- **Three records, kept apart** (`goals.py`): the program (`goals/main`, superseded versions in `goal_history`), facts
  (`goal_facts`, written only by jobs) and what people said (`goal_says`, one document each, never edited; undo marks it).
  Reading facts again can't lose a decision.
- **Example months:** the program is shown from `starts` and pays from `pays_from` (`admin goals-pay-from --month 2027-01`). A period before that
  asks the owner for nothing, and the API refuses to award it or send it to payroll.
- **Judging** is on the screen (`apps/store-tasks/src/goalRules.ts`); the payroll amount is worked out again in the API from
  the owner's awards.

| Facts | From | By |
|---|---|---|
| Shifts covered, late starts | Schedule against clock-ins (`goal_shifts.py`) | `goal_job facts` |
| Store hours | First and last clock-in; Square's posted hours for planned changes | both jobs |
| Slack messages behind flagged shifts and hours changes | Each store's running and coverage channels, read through the bridge (`goal_slack.py`) | `goal_job facts` |
| Sold-out items | Square's catalog (`goal_stock.py`); already off at the first reading is menu setup | `goal_job watch` |
| Purchases | Bank and card charges, matched to order emails (`goal_buys.py`, `goal_orders.py`) | `goal_job facts` |
| Leadership tasks, reviews | This service's own data (`goal_own.py`) | the tick |
| Events | Entered in the goal, with photos | people |

Slack links are shown only and never excuse or count. One is added only when the author, the wording and the day all fit;
otherwise the item has none. They are kept in state `<store>.slack`, apart from the facts; an entry with `by_hand` is never replaced.

Limits: a callout is seen only through timecards, so a timecard that shows a shift nobody worked hides it. Google's total and
rating are what was last read there (state `<store>.google`) plus the reviews since. Approving a bonus records it with its
paycheck; it isn't entered in ADP.

Set-up, once: `provision.sh`, then `python3 -m cloud.store_tasks.admin goals --file program.json` (people and amounts stay out of git).

## Slack

The bridge posts as **Palmetto Texas Operator** (app `A0CKMG7KKHD`) in
palmettosuperfoods.slack.com, defined by
[`cloud/store_tasks_slack/slack-app-manifest.yaml`](../store_tasks_slack/slack-app-manifest.yaml).
Change the app by editing the manifest and pushing it with `apps.manifest.update` (an app
configuration token from api.slack.com/apps); the icon is `apps/store-tasks/public/icon-512.png`,
uploaded on the app's Basic Information page. Secrets: `store-tasks-slack-bot-token`,
`store-tasks-slack-signing-secret` and `store-tasks-slack-channels` (JSON
`{"houston": "C0CLVRS97NC", "palmetto": "C0CMU7EC3JQ"}`); the deploy workflow deploys the bridge once they exist. Then add
a Pub/Sub push subscription on `store-tasks-events` to
`<bridge url>/events?token=<store-tasks-push-token>`. The Houston channels are private, so the
bot is invited (`/invite @Palmetto Texas Operator`) rather than joining. The same bot token posts
Houston's BHAGA automations (`skills/slack_chat`).

| In Slack | Result |
|---|---|
| 30 minutes after a shift's last task is due | The duty summary (above) |
| Message → ⋯ → "Make this a task" | The task form, filled in from the message and its thread |
| `/task wipe the front door at closing` | The same form, filled in from what was typed |
| Edit on a confirmation | The task's form again |

Nothing else posts on its own: closing counts and new tasks are still published as events, but the
bridge ignores them (`format_event`). An event older than an hour is dropped rather than posted late. An error a retry cannot fix (the bot
is not in the channel) is logged once as `store-tasks-slack fail reason=post` and not retried.

### Tasks from Slack

One message can become up to 10 tasks, each with its own list, location and people. The form (`cloud/store_tasks_slack/`:
`task_flow.py` steps, `task_views.py` layout, `task_ai.py` suggestions) shows one task's fields, or a list when there are several;
nothing is saved until **Create**. The rules are the app's own and live in the API (`slack_tasks.py`).

- **Who:** Slack signs each request; the person is matched by the Slack account on their staff record or by email. A project's
  list is offered only to its members. Repeating store tasks are for managers. A one-day store task is edited by its author or a manager.
- **Fields:** a project task has several people, locations, due, priority, repeat; a store task has one person, shift, day, due time,
  photo needed, repeat. A repeating store task has no person: it is assigned each day in the app.
- **Copy:** repeats a task with every field filled in, opened to change. The copy is for the other location (a store task goes to the
  other store's list, if the person has it) with nobody assigned, and its title and details name that location unless they name both.
  Copying a task for several locations splits it: it keeps the first, and its people; the copy takes the rest.
- **Suggestions:** Gemini reads the thread and is told which store's channel it is. Ids it returns that are not on offer are dropped,
  unclear fields stay blank, and if it fails the form opens with the message text. A project task with no date is due in a week.
- **All or none:** every task is checked before any is written, and each one's id comes from the form, so a retry adds nothing twice.
- **Told where:** store tasks in the message's thread, so the crew sees them; nothing is posted where the bot can't, or in a direct
  message. Project tasks post nothing: the form lists what was made, and whoever made them gets no message. `slack_tasks` records which message a task came from, so using it again shows what exists.
- **Three seconds:** Slack allows that long to open a form, so one bridge instance stays up and slow steps run in a second request the
  bridge sends itself (`POST /internal/slack/work`). Open forms are kept in `slack_forms` until sent or closed.
- **Limits:** outside channels the bot is in, only the picked message is read. Slack photos are not copied; the task links to the message.
- **Failures:** `store-tasks-slack fail reason=task_open | task_fill | task_ai | task_create | task_save | task_receipt | task_work`.

## Cost

Cloud Run scales to zero and bills per request, except one Slack bridge instance that stays up (about $10 a month at list price); Firestore bills per document read and
write (a named database has no free quota). At one store's volume — about 100 tasks a day,
one or two iPads refreshing once a minute — that is roughly 3 million reads a month, about
$1, plus cents for storage, photos and the scheduler job. This is an estimate from list
prices, not yet a measured bill.
