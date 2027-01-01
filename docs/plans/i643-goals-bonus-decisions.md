# Goals & bonus tracker: decisions (Issue #643)

The record of what the owner has decided, category by category. The implementation is built from
this file.

**How to use it**
- Read this before asking the owner anything about goals. If the answer is here, use it.
- Update it in the same turn a decision is made. When a decision changes, move the old one to
  "Changed decisions" with the date; don't delete it.
- Only the owner's own words or explicit agreement go under **Decided**. Agent ideas stay under
  **Proposed** until he agrees.
- No staff names, pay details or message text from real people (this repo's no-PII rule).

## Status

| # | Category | Status |
|---|---|---|
| 1 | Shift coverage & store hours | Agreed 2026-12-27 on real December data ("everything else looks great") |
| 2 | Popup & sampler events | Agreed 2026-12-27 |
| 3 | Menu in stock & under budget | Agreed 2026-12-27 on real December data ("looks good") |
| 4 | Tasks done on time | Agreed 2026-12-28 on real December data ("this looks good") |
| 5 | Google reviews | Rules decided 2026-12-28, real numbers in the preview; the owner said to build after seeing them |
| 6 | Instagram influencers | Rules settled 2026-12-30 from the owner's content tracker (below); not built yet, [#664](https://github.com/aditya2kx/jarvis/issues/664) |

One category at a time; the next one starts only when the current one is agreed.

## Decided: applies to every goal

| Decision | Date |
|---|---|
| Lives as its own section of the Store Tasks app. UX agreed on mock data ("looks great"). | Dec 2026 |
| Measures are very easy to measure, objective, and simple enough that anyone can see why a goal was or wasn't met. | 2026-12-27 |
| Every item behind a goal is visible (each shift, event, post, task). | Dec 2026 |
| **No fixed split between the parts of a goal.** Show the facts for each part; the owner picks one % (100, 90, 80…) for the whole goal. | 2026-12-27 |
| The owner approves and submits the bonus to payroll with a description, and the app shows which paycheck carries it. | Dec 2026 |
| The owner can add and change goals from the UX. | Dec 2026 |
| Program starts Jan 1, 2027. Goals recur monthly or quarterly; the next period shows once the current one is over. | Dec 2026 |
| **Goals & bonus is its own entry in the app's project switcher,** next to the store lists and the leadership tasks. Only people the owner gives access to see it; for everyone else it isn't listed and its link doesn't open. | 2026-12-28 |
| **A manager sees only their own bonus and the goals they are on.** The owner sees everything and controls access. | 2026-12-28 |
| **The bonus shows where it stands,** to motivate: hit and only needs the owner's OK, on track (pays if the rest of the period goes the same way), still to earn, or missed. While a period runs, the big number is what they have so far, out of what is possible. | 2026-12-28 |
| **Nothing gets built for real until every detail is agreed** and the owner says to build. **He said to build on 2026-12-28.** | 2026-12-28 |
| **One way to handle anything flagged, on every goal:** each item is excused or counted on its own. **Only the owner can excuse.** Everyone on the goal can comment on an item or on the goal, so the owner can review and decide. | 2026-12-27 |
| **The bonus card should feel motivating and exciting.** Big money in green once some is on track, one badge per goal that lights up as it is earned, and a confetti burst when the full bonus is on track or hit. | 2026-12-28 |
| **An excused item is as good as a covered one.** It never lowers the score; once everything is excused, the goal says so instead of a %. | 2026-12-28 |
| **One filter for the whole page, by store and by person.** It sits at the top and narrows Needs you, bonus cost, bonus cards and goals together. A shared goal shows for each person on it. | 2026-12-28 |
| **Several flagged items at once.** Pick items (or all of a section) within a goal, then excuse, count or comment with one shared reason. Each item keeps its own record, and a bulk decision can be undone in one tap. Managers can only comment in bulk. | 2026-12-28 |
| **One shared record for a shared goal.** When people at a store share a goal, there is one copy of it: same items, comments, excused status and %. Nothing is entered or synced twice. | 2026-12-27 |
| **Sharing is set on the goal itself,** when creating or editing it: one shared goal, or one each. A shared goal can span stores. | 2026-12-27 |
| **Share preview links, never localhost links.** The owner steers from his iPhone. | 2026-12-27 |
| **Link the source wherever there is one** (Slack thread, Google comment, document) on items and comments. | 2026-12-27 |
| **Wording is written for the people reading it:** plain store language, no system names such as ADP. | 2026-12-27 |
| As each category is agreed, its part of the screen is filled with real December data so the owner can see it. The backend comes after all categories are agreed. | 2026-12-27 |
| **One set of status words on every goal:** On track, Needs attention, Met, Not met. No "Flagged" on one goal and "At risk" on another. "Not met" shows only once the period is over. | 2026-12-27 |
| **Nothing is counted in two goals.** A task that another goal already measures (weekly budget, popups and their photos) is left out of "Tasks done on time". It confuses the managers and is more to maintain. Applies to every goal and anything added later. | 2026-12-28 |
| **No redundancy between goals and tasks:** if a goal already captures the information and how often it repeats, the separate recurring task goes away. | 2026-12-27 |
| **Past months stay as history, and the next 3 months can be opened ahead of time.** An upcoming month shows what is already known (shifts scheduled, tasks due and where their dates moved from, events planned, the budget). Nothing in it is judged and its full bonus stays open until it starts. | 2026-12-28 |
| **Editing a goal asks what it applies to:** all future months (the default, starting with the month being viewed) or only that month, after which the goal goes back to how it was. Earlier months never change. Who has the goal, and monthly or quarterly, always apply onward. | 2026-12-28 |
| It should motivate: staff can see how much they will earn, when, and what to do next. | Dec 2026 |
| Included: Needs you, year-to-date, bonus cost. Slack reminders were offered and not picked. | Dec 2026 |

## 1. Shift coverage & store hours

$150 a month at both stores.

**Decided (2026-12-27)**
- **Shifts:** show how much of the schedule was covered. Any shift that isn't covered is flagged, however
  early or late the callout came. There is no 12-hour rule. How long before is shown as a fact only.
- A manager calling out is treated the same as anyone else.
- Both Austin AMs share one result.
- **Late starts:** up to 1 hour late is fine, and the grace is configurable on the goal. Coming in
  early or staying later is always fine.
- **Leaving early is not flagged:** it can be an emergency or a slow day.
- **Covered means no flag:** if the shift was covered, nothing is flagged.
- **Callouts that changed store hours stand out.** An uncovered shift that led to a store-hours change is the
  worst case and must be easy to spot. Either one without the other is fine and shown as usual.
- **Nothing is told twice.** An uncovered shift and the hours change it caused are one item with one
  decision, one set of comments and one link. Callouts a teammate covered are collapsed to one line.
- **Not needed:** when nobody took an open shift but there were enough people, staff can say the
  shift wasn't required. This is a comment on the flagged shift; it stays flagged until the owner
  excuses it.
- **Store hours:** assume hours stay the same and flag every change, holidays included. The owner
  excuses the planned ones with a reason. No hours calendar for now; it may come to the Operator
  Console later.

**Used in the December trial, not confirmed by the owner**
- A shift is linked to an hours change when it had no one at a time the store should have been open but
  wasn't: same store, same day, overlapping times.
- A late start is measured by how long the store was short of people because of it. If enough people were
  in, it isn't flagged.
- On a goal shared across stores, everyone on it sees both stores' items in that goal. Each person can
  earn the full bonus. The store access rule is unchanged for everything else.
- Splitting a shared goal gives each person their own store's facts and a copy of the comments; joining
  goals merges both.
- A goal only one person is on (tasks) keeps its comments between that person and the owner.
- An excuse reason is optional, since the comments usually explain it.

**How it works today (from the owner)**
- Shifts and open shifts are published from the Operator Console. Callouts and swaps are posted in each
  store's running and shift coverage channels. The owner's bot opens the shift; someone picks it up, or
  a manager finds cover.
- Planned hours changes are made through that bot (Square, DoorDash, Uber Eats, Grubhub, ClassPass, Per Diem).

**Where the facts come from (checked on December data)**
- **Slack messages are linked twice a day** (5 AM and 1 PM Central, with the timecards), for flagged shifts and hours changes at both
  stores. An unclear match gets no link. Slack only adds context; it never excuses or counts anything (owner, 2026-12-29).
- Callout time: the Slack message timestamp, read by the Palmetto bot (`store-tasks-slack-bot-token`).
- Who worked: `adp_punches` against `adp_scheduled_shifts`. The two spell some names differently, so
  match on a normalized name. ADP can show a full shift for someone who called out, so Slack callouts
  must be checked against clock-ins.
- Hours changes: Slack plus Square. `square_location_hours` misses one-day changes: it caught Dec 24 but
  not the late openings, the Dec 25 hours or a one-day closure.
- `adp_shift_changes` is missing some shifts the bot moved, so it can't supply callout times.
- **Built:** the facts job compares published shifts with clock-ins and the hours changes. A callout that timecards hide
  (ADP shows a full shift) is not seen; one in Austin in December is missing for this reason.

## 2. Popup & sampler events

At least 4 a month, $50 a month, both stores.

**Decided (2026-12-27)**
- **Events are tasks.** A recurring monthly task where managers add the details of an event once it is decided:
  name, address, short description, and photos on completion. The task types get extended for this.
- **What counts:** the goal is visibility and doing events. Samples or a popup away from the store, or an event
  hosted at the store, **free or paid**.
- **Event tasks count only here,** not in the tasks goal (changed 2026-12-28, see "Nothing is counted in two goals").
- The Austin AMs share one count, as with coverage.
- **Same place, same day is one event,** however many classes or sessions it has.
- **Fewer than 4:** the app suggests no %. The owner decides.

**Proposed, shown in the trial, not confirmed by the owner**
- A new "Event" task type in the leadership tasks. Each month starts with one empty event task per event in the
  goal's target (4), and more can be added.
- An event task is done, and counts, once its day has come and it has at least one photo.
- The owner can mark an event as not counting, with a reason; everyone on the goal can comment.

**Where the facts come from (December)**
- Austin: one event found, a pilates studio anniversary on Dec 5 (leadership chat, timecards, store chat).
  The owner confirmed it was free samples. Houston: none found.
- Event photos go to the Texas marketing Slack channel, which the Palmetto bot is not in.

## 3. Menu in stock & under budget

Nothing runs out; spend under budget; $100 a month, both stores.

**Decided (2026-12-27)**
- **Stock:** every sold-out menu item is flagged, including ones that weren't prepped. The owner excuses the ones
  outside the team's control.
- **Budget (changed 2026-12-28):** one amount for the calendar month, set by the owner on the goal. **Austin $4,000,
  Houston $2,000**, the same however long the month is. No weekly amounts or weekly totals. Not a share of sales.
- **What counts:** everything the store orders (produce, WebstaurantStore, Amazon, Instacart, Favor, DoorDash and
  the like), using the accounting categories. **What doesn't:** anything from HQ in California (frozen tubs, dry goods).
- **Only inventory counts.** Food, dry packaging and anything bought again and again count: food labels, napkins, trash
  bags, bottles, storage containers. One-offs such as decor, a blender or an appliance don't. HQ orders stay out.
- **Items and order links are read for Amazon and WebstaurantStore only, for both stores.** Brothers, Favor, Instacart,
  Terrasoul and the like are nearly all inventory, so their charges count in full from accounting. Their order links can
  come later.
- **No redundancy with the weekly tasks:** "Weekly Food Supply Cost Budget $1000 / $500" already repeats every Monday
  in the leadership tasks. The goal captures the budget, so **the tasks are removed**.
  Remove them when the real goal goes live, not before: until then they are the only live record.

**How orders work (agreed 2026-12-27 with the trial)**
- A nightly job reads only new order emails and stores a short record per order: vendor, order number, date, items,
  amounts, link. No vendor passwords. The bank charge stays the source for the amount.
- Products the app can't place go to the owner once, and the answer is remembered. The owner can change any product.
- An order counts for the store it was delivered to, whichever store's card paid.
- Sales tax goes on the non-food products; shipping and discounts are shared by all of them.
- Left out as one-offs in the trial: blender jars, shelving, scales, whisks, measuring cups, scoops. Also the $99 a month
  WebstaurantStore charge, which looks like a membership.
- Artisana Market is counted; it is uncategorized in accounting.
- Cancelled before being charged: never counts. Refunds come off the month they are credited in.

**Used in the December trial, not confirmed by the owner**
- One item per product group per day, with how long it was off and the Slack link.
- Spending early in the month is not a warning; only going over is.
- A purchase counts in the month it was charged; pending charges and refunds are included.
- The goal lists the month's purchases, newest first.
- Meals, Cintas, equipment, rent and software are not counted.

**Where the facts come from (December)**
- Sold-out items: the store's running and coverage channels, where the bot posts each item turned off and on.
  Closing counts cover bases only, and a 0 at Houston means no full tub, not proof that it ran out.
- Spend: `plaid_transactions` by subcategory against `vw_daily_sales`. No budget for this exists today; the
  console's monthly cost targets cover labor and operations, not food.
- Brothers Foodservice for Houston is filed under "Palmetto inventory purchases" in accounting, and WebstaurantStore
  under store operations, so the goal needs its own vendor list or those categories fixed.
- **Spike result (2026-12-27):** the shared Texas shop inbox gets Amazon, WebstaurantStore and Austin Brothers order emails
  with items, prices and ship-to store. 32 of 35 December Amazon and WebstaurantStore charges matched an order by amount;
  one order can be several charges (one per shipment).
- **Use the ship-to store, not the card:** a $356.71 WebstaurantStore order on Houston's card shipped to Austin.
- Brothers Austin charges weekly for several orders, and emailed prices are estimates: $4,703.65 ordered against
  $4,709.95 charged over four weeks. Show the orders under the weekly charge; the charge is the amount.
- Match a split order only on products listed together in the email. Trying any mix of products gave a false match.
- Not in that inbox: Favor and Terrasoul (another manager's login) and Houston's Brothers orders.
- Links: Amazon order page from the order number; WebstaurantStore tracking link and invoice PDF; Brothers has no link.
- Houston's Brothers spend is read from bank transfers to "FOODSERVICE HOU"; whether those invoices include any HQ
  stock is not checked.
- Every Austin week from Sep 28 on was over $1,000 (lowest about $1,390).

## 4. Tasks done on time

None late; $100 a month, both stores.

**Decided (2026-12-27)**
- **Only leadership tasks** assigned to the manager count, not the daily store checklists.
- **Late means more than 1 day after the due date.** The grace is configurable on the goal.
- **The latest due date counts,** whoever moved it.
- **Task activity shows every change** of due date and of who the task is assigned to: who changed it, when, from what to what.
- A late task shared by both Austin AMs **counts for both**.
- **A due date is mandatory** on leadership tasks: adding one without it is refused, and it can't be cleared. A repeating
  task takes its first day from the schedule.

**How it is built**
- A task counts in the month of its due date. An open task is flagged once it is past the grace.
- Each Austin AM has their own goal and record, so a shared late task is excused on each one separately.
- Activity comes from the change log every task already keeps, so past changes show too.
- An item links to the task (`/p/leadership?task=<id>`). Until this ships, the live app opens the list instead.

**December facts (due Dec 1 to 26, 1-day grace, read Dec 28 after the owner moved dates)**
- Counts leave out the weekly budget tasks and the popup photos task, which other goals measure.
- A task whose due date moves to January leaves December and counts in January.
- No open task is missing a due date; 48 finished ones have none, and those are left out.

## 5. Google reviews

$150 a quarter for each Austin AM, $200 for the Houston manager.

**Decided (2026-12-28)**
- **January to March:** the total Google shows by the end of March. Austin 250, Houston 150.
- **From April:** 100 new reviews each quarter ("for now").
- **Rating:** 4.8 or higher on the last day of the quarter. A dip before then can be recovered.
- Reviews also feed the staff review bonus at both stores, and later sources (Yelp, Instagram) use the same path.
- **Source: Google's own Business Profile API, both stores. Make.com is retired** (the owner switched it off 2026-12-28); no
  interim feed through it.
- Every review, any star rating, is saved in the app and posted to Slack **right away**. Whether it posts right away or as a
  summary must be a setting.
- **One Slack post per review, never edited afterwards, with no staff names** (2026-12-28).
  - 5 stars: thank the team and say "If you were on shift when it was posted, you're sharing
    $20", which stays true before the exact time is known. Every other review, low ones included,
    says how the bonus works: every 5-star review means $20 shared by the crew on shift.
  - Asking for reviews is a soft nudge, never a push: a one-line reminder on 4 and 5 star posts, pointing to the script the
    managers will put by the POS.
  - The link opens that one review on Google Maps.
  - 4 stars: a thank-you and "what would have made it a 5?". No bonus.
  - 1–3 stars: no blame and no mention of who was working. "Let's understand what happened and do better next time", and
    ask for ideas in the thread.
- **Switched from Google's emails to the API on 2026-12-29**, once it had been read for both stores and matched what Google
  shows. It gives the full comment and the exact time, which the staff bonus needs. Old reviews are saved without being posted.
- **Build now, posting only to the drafts channel** until the owner says otherwise (2026-12-28).
- **Staff review bonus restarts January 1, 2027**, both stores. Reviews posted between Oct 30 and Dec 31 pay nothing.
- Access: the Google project stays on the owner's personal account; the application must come from the account that manages
  both store profiles.
- **Approved by 2026-12-29** (applied 2026-12-28, Google case `8-4800000041828`, project `887772634501`). Reviews come from
  the newer Business Profile Reviews API; the older v4 one can't be switched on for this project.
- Staff bonus rule: $20 in total per 5-star review, split equally among everyone clocked in when it
  was posted. Same rule at both stores.
- **A 5-star rating without a comment pays too** (2026-12-29). Before, the rule said "with a comment".
- **Managers share it like everyone else clocked in, and reviews written by staff count like any other** (2026-12-29: "lets
  keep it simple"). No exclusions, trainees included.
- **Missed punches are filled in before payroll**, so the split follows the current timecards until payday (2026-12-29).
- **A review counts as posted only once Slack confirms it,** and the owner gets a Slack message when reviews, goals or
  posting stops working and another when it is back (2026-12-29).

**Facts (Google, 2026-12-28)**
- Austin 4.8 with 153 reviews, one of them since Oct 30. Stored reviews by month: May 49, Jun 45, Jul 13, Aug 14, Sep 12, Oct 5.
- Houston 5.0 with 7 reviews. Needed by March: Austin 97 more, Houston 143 more.

**The old Make.com feed (studied 2026-12-28, nothing changed in it)**
- Google Business Profile "Watch Reviews" (Austin, by creation time, up to 10 a run) then ClickUp "Send a Chat Message" to
  the Austin running channel. Hourly from 8 AM to 9 PM. Still on, and every visible run succeeds; a new review would go to ClickUp.
- The message had the time (Central), rating with stars, reviewer, comment and a link to the store's reviews page.
- Its Google login can also read Houston, so no new approval from Google is needed.

## 5–6. Starting points from the owner's sheet

| Category | Austin AMs | Houston manager |
|---|---|---|
| Instagram influencers | 20+ posts, 20,000+ likes and views; $100 a month | 100+ posts, 150,000+; $400 a quarter; media day and grand opening count |
| Google reviews | 4.8+ rating, 250 reviews; $150 a quarter | 4.8+ rating, 150 reviews; $200 a quarter |

## 6. Instagram: rules settled 2026-12-30

The owner's content tracker (a Google Sheet his Muse agent updates twice a day) already defines the numbers, so the goal uses its definitions.

- **No dependency on Muse or its sheet** (owner, 2026-12-30): our own job reads Instagram directly, as it does Google reviews.
- **What it must do** (owner, 2026-12-30): count content and impressions, and give the type of content, as accurately as possible per
  store, without getting us flagged. `@palmettosuperfoods` is a public profile.
- **No Instagram login of ours.** Instagram's terms ban automated reading, and a lock can spread to accounts with the same owner, so this
  replaces the owner's earlier choice of an own login.
- **Being tried: Apify, a paid reader service** (owner opened a free account, 2026-12-30). No account of ours is involved. Nothing is built
  in the console until the owner has seen the trial and agreed the approach.
- **Trial results, 2026-12-30** (about $0.52 of the free $5), against the tracker:

  | Check | Result |
  |---|---|
  | Tracked posts read by link | 68 of 68 |
  | Type of content | 68 of 68 match |
  | Reel views | All 53 reels (tracker: 52). Total 360,230 against 364,773; single posts can differ more (37,469 against 47,200) |
  | Likes | 55 of 68; the tracker has 62. The creator hides the rest |
  | Photo and carousel views | Not public (15 of the 68) |
  | Live stories, reshares included | 9 found, the same count from two readers. No views. None shows a Texas store |
  | Store, from caption, tags and place alone | 59 of 68 match. The other 9 need the photo looked at (tried in the shadow test below) |
  | Posts the tracker doesn't have | 3 since December 1: two Austin, one Houston |

  - Tagged posts: the free plan returns only the newest 21 or so, about 11 days' worth. Enough for a daily read, not for history, so
    finding older posts is untested.
  - 3 of the 62 tracked creator posts don't tag the account, so the tagged page misses them. The Mueller place page returned 18
    posts, none newer than September 12, so it doesn't fill that gap.
  - **Finding posts the way Muse does** (second trial, 2026-12-30, about $0.33 more):
    - Tagged page, five weeks (November 26 on, 60 posts): both tracked creator posts in that window were found, plus Texas posts the
      tracker lacks. 11 of the 60 give no place clue in text, so they need the photo check.
    - Keyword search with Muse-style phrases, four hashtags and eleven place pages: 14 of the 68. A backup, not a replacement.
    - Not tested: tagged posts before November 26. Every reader tried caps the free plan; a paid month removes that.
  - **Shadow test** (third trial, 2026-12-30; $1.97 of the $5 used in all). Finding posts comes first, pricing later (owner). Results are in a
    [copy of the tracker](https://docs.google.com/spreadsheets/d/1TBIgifC4baCEOxbR7bJmHJGkEyFLyQ43YLNkeKL3iR0) with the same tabs, plus "Compare with Muse" and "Not Texas or unsure".
    - Sources: tagged page, own page, keyword and reel search, Google, and the profiles of known creators. The tracker's list was not an input,
      but the photo check was tuned on its 68 posts.
    - Store check with photos: 67 of 68 (59 from text alone). No California post was claimed for Texas in 104 checked.
    - Since May 1: 195 Palmetto posts checked, 48 Texas (43 Austin, 3 Houston, 2 Both). 33 of the tracker's 68 found, all with the same store;
      15 it doesn't have; 35 of its posts not found.
    - Of those 35, 33 tag Palmetto but are older than the free plan lists. The other 2 (`DdbuFpXxVGE`, `DaYvcFiB-AZ`) mention
      `@palmettosuperfoods` in the caption without tagging it. **That is the gap for new posts too:** the tagged page doesn't list caption mentions,
      and three more searches (Google, the brand hashtag, keyword reels) missed both again. Muse found them with Meta's own place search.
      Of the tracker's 62 creator posts, 59 tag, 2 only mention, 1 only names the store in the caption (we found that one).
    - **A post with no tag and no mention or name anywhere is ignored** (owner, 2026-12-30): it doesn't help people discover the stores.
    - **Read at least daily** (owner, 2026-12-30). Muse reads every 12 hours, about 7 AM and 7 PM Central.
    - Content chart, 48 against 100: 32 stories that expired before we started, plus the 35 missed, less our 15 extra. Engagement is built from
      likes, comments and views, with gains before the first reading estimated by Muse's method (36-hour half-life); our rebuild of it matches Muse's views and comments.
    - Since November 26, the only span the tagged page covered: both tracker posts found, plus 4 it doesn't have.
    - Still open: 5 of the 15 extras are Palmetto's own posts, which the tracker's rules may skip on purpose; one (`Da8ceKfPb1k`) looks filmed in California.
    - Use Instagram-only views (`igPlayCount`): some readers add Facebook plays (9,116 against 27,879 on one reel).
    - A post with no tag, no mention, no place and no recognisable store can't be found by any of these.
  - Apify's page lists a story reader of its own, but its link was dead on 2026-12-30. The one tried is by another maker (`data-slayer/instagram-stories-scraper`).
  - **Choices checked against Apify's own page** (2026-12-30; $2.00 used in all):
    - `apify/instagram-scraper` stays the main reader: tagged posts, own posts, and likes and views by link. Stories, Google and keyword search need other readers.
    - Its "newer than" filter works on tagged posts: 3 results for the last 3 days, one posted that day. About 60 posts tag Palmetto in 5 weeks,
      so a daily read stays far under the free plan's 21.
    - Its brand-name search returned only Palmetto's own posts (8 of 8), so it is not used.
    - Plain API, not Apify's MCP: that is for AI assistants calling readers in a chat; a scheduled job runs the same readers without one.
    - **Expected cost, about $3 a month, inside the free $5:** tagged and own posts daily $0.50, stories daily $0.70, Google and keyword search
      weekly $0.95, likes and views of 83 posts weekly $0.97. Re-reading all 83 daily would add about $5.75. The $19 plan is only needed for
      tagged posts before November 26. The photo check is billed by Google, not Apify, and is not measured yet.
  - **Houston's December posts don't count toward its first quarter** (owner, 2026-12-31). It starts January 1: only posts from then on count,
    and only likes and views gained from then on.
  - **Console access** (owner, 2026-12-31): each store's managers see Reviews & Instagram for their own store and no other console page.
    An account with nothing saved now sees nothing (`CONSOLE_ACCESS_DEFAULT=none`).
  - The two sources count some reels differently, so gains must start from a fresh first reading, never from the tracker's last number.
  - **The tracker's history is loaded too** (owner, 2026-12-30: "you should have used data which we already have"):
    - Its 32 expired stories: 21 from creators, 11 from Palmetto. They count as posts, with no views, likes or picture, because none can be read again.
    - Its September to November month-end numbers for 66 posts. Each is moved by the difference between the two sources' last numbers, so only
      growth the tracker saw counts as growth; its own number is kept beside it. Austin's December goal rose by 2,862, to 13,585 likes and views.
- 59 of the 62 tracked creator posts tag `@palmettosuperfoods`, so its tagged page, own posts and stories are the main sources.
- A failed read never becomes a zero; an alert goes to the owner on Slack.
- Why not the official API alone (Meta's docs, read 2026-12-30):
  - Numbers for a known post: likes, comments and reel views, through any professional account of ours, if the creator's account is professional too.
  - Finding posts: only those that tag or @mention an account we are connected to (here `@palmettosuperfoods`, run by the franchise), or by
    hashtag after Meta's app review. There is no search by place, and other accounts' stories can't be read.
- **How much was posted:** everything the tracker logs for the store in the period: posts, reels, carousels and stories, by posted date, as on its
  Charts tab. An item marked "Both" counts for each store.
- **Likes and views:** what was gained in the period on all of the store's posts, old and new, as on its Engagement tab. Comments are not in the goal.
- **Worked out from Metrics History, not read off the Engagement tab.** The tab books readings that never reached the history (from late October,
  about 900 views) to the current month, so its past months can move. A post's first reading counts in the period it was posted.
- **Targets stay** as in the owner's sheet, as a stretch: Austin 20+ and 20,000+ a month, Houston 100+ and 150,000+ a quarter.
- Each item shows with its link and numbers and can be left out by the owner, like events. An alert goes out if the reading stops.

| Austin | Posted | Likes and views gained |
|---|---|---|
| Sep 2026 | 20 | 27,597 |
| Oct 2026 | 20 | 7,129 |
| Nov 2026 | 10 | 6,071 |
| Dec 2026, to the 30th | 3 | 1,148 |

Houston, October to December: 2 posted, 3,980 gained. September to November are the tab's figures; the history gives the same within 1%.

**December is an example (owner, 2027-01-01):** once January began, December's flags and bonuses showed under "Needs you". They no longer do, and
December can't be awarded or sent to payroll. Bonuses start January 2027.

**December after January 1:** stays as it is, like any finished month (owner, 2026-12-30). The app opens on the current month by itself.

**Where it shows (owner, 2026-12-30):** a new Operator Console page holds Google reviews, Instagram content and what stands out in both.
Goals & bonus keeps the tracker and links to that page. New Instagram posts go to the store's Slack channel the way Google reviews do.
The owner sees the design before anything is built; the mockup is on `preview/664-social`.

**The page, first version (owner, 2026-12-30):** one page to scroll, Google reviews then Instagram, no toggle between them. No goals on it: they
live in the task app only. Essentials only, easy to understand. Each section has four numbers, what stands out, a chart and a table; the
only filters are the shared Aggregation and Period.

- People can add a missed post by link (duplicates caught) and set a post's store: this store, the other, Both or Neither. Neither
  is how a post is left out of the goal. Every change can be undone, and who changed it is kept.
- Left for later: story screenshots, changing many posts at once, search, notes, more filters.
- A store set by hand is never overwritten by a later read. A payout already decided doesn't change.

**How managers get there (owner expects, 2026-12-30):** from the task app, by the link on each Instagram and Google reviews goal.
It is not a project, so it is not in the project switcher (owner, 2026-12-30).
They need console sign-in with only this page. The console can't limit someone to one store today, and a person without saved access
sees everything, so the store limit comes first and each grant is saved before sign-in is turned on. A private preview of the task app
side runs as `store-tasks-pv-664`, open to the owner only; delete it, and its images, when the real change ships.

**Approved to build (owner, 2026-12-30, evening).** No further design review. What he added:

- The page serves two jobs: find poor reviews and work out what to improve, and see which posts and creators get the most views so
  they can be invited back. Both are done in place, with as few extra panels as possible.
- Palmetto's own posts don't count toward the managers' goals, which are about finding creators with the marketing team. They show
  only in the Operator Console, behind a filter: Creators (the default), Palmetto, or All.
- Stacked charts show the total.
- Likes and views gained in a period are the last reading in it minus the last reading before it. A post's first reading counts in the
  month it was posted.

**December so far, corrected:** at least 10,646 likes and views for Austin and 9,089 for Houston's quarter, from posts made in those
months. The tracker's 2,013 for Austin missed a reel with 9,123 views and a carousel with 1,523 likes.

**Captions:** the reader can search captions by keyword, but can't list every caption that mentions the shop. Keyword searches found 3
posts with only a caption mention. Tagged posts are read directly; the weekly searches are for the rest.

## Changed decisions

| Date | Was | Now |
|---|---|---|
| 2026-12-27 | A callout 12+ hours ahead is excused (owner's sheet) | 12+ hours ahead must be covered; under 12 hours is flagged |
| 2026-12-27 | Each part of a goal had a fixed share (50/50) that set a suggested payout | No split; the owner picks one % per goal |
| 2026-12-27 | Goal notes were private between each manager and the owner | Comments on a shared goal are common to everyone on it |
| 2026-12-27 | A manager could ask to excuse an item | Everyone comments; only the owner excuses |
| 2026-12-27 | Late-start grace was 30 minutes | 1 hour, so fewer messages reach the owner |
| 2026-12-27 | 12+ hours ahead must be covered; under 12 hours is flagged | No 12-hour rule: every uncovered shift is flagged, and every store-hours change |
| 2026-12-27 | Each week was judged against its own budget | Weekly amounts are added up and judged over the month |
| 2026-12-28 | Weekly amounts ($1,000 / $500) are added up and judged over the month | One monthly amount: Austin $4,000, Houston $2,000 |
| 2026-12-28 | A task that serves another goal counts in both ("double benefit") | It counts only in that other goal |
| 2026-12-28 | Managers at a store see each other's full dollar amounts | Each sees only their own bonus and goals |
| 2026-12-27 | Paid catering doesn't count as an event | Free or paid both count; the goal is visibility |
| 2026-12-30 | Instagram is read through a login of ours | No login of ours; a paid reader service is being tried |
| 2026-12-30 | Palmetto's own posts could count toward the Instagram goal | Only creators' and customers' posts count |
| 2026-12-31 | A post that names Palmetto nowhere is ignored | Still ignored, except from a creator marketing announced in a store's Slack channel, when our name can be read in the picture |
| 2026-12-31 | A post with no clue to its store goes to no store | If marketing announced its creator, it goes to the store they said, unless the post points elsewhere |
| 2027-01-01 | Announced creators' stories are looked for 2 mornings, posts after 1 and 2 weeks | Both for 3 weeks, until each is found; set in Automations for every store, and a store can have its own |

## December trial

- Link: `https://store-tasks-goals-private-887772634501.us-central1.run.app/goals`, behind Google sign-in for
  the owner's two accounts only. A trial service, deleted once the real screen ships.
- Since 2026-12-28 it runs the real screen, API and jobs on the production `storetasks` database. What the owner
  taps is saved there and shows on every device.
- **All three managers were given access on 2026-12-28 (owner asked).** The trial link itself stays open to the owner only; they
  see goals in the real app once this ships, so December's trial decisions are cleared before the merge, not after.
- The first program (names, amounts) loads from `apps/store-tasks/local/program.json`, ignored by git.
- Entered by hand for December: sold-out items from Slack, the one Austin event and the Google totals.
- **Before the merge:** move the program's start from December to January 2027 and clear December's trial decisions.
- **After the merge (owner asked, 2026-12-29):** December is shown in the real app as an example, on real data, so the managers can
  see how it would have looked. The owner will not approve any of it; bonuses still start January 1, 2027. The program and the monthly
  goals start 2026-12; Google reviews stay at January. The six sold-out items taken from Slack are kept in the Square check's own
  record, because it rewrites the current month every 10 minutes; where Slack gave no return time, closing time is used.
- **Instagram reading money (owner, 2027-01-01):** stay on Apify's free $5 a month. At 90% used, if it will likely run out before the
  month renews, message the owner and buy a prepaid Apify token for just the gap. The $19 plan stays a separate question.
  - Checked: a token is at least $1, lasts 14 days, is not refunded, and a card pays it through Stripe Link, which asks the owner to
    approve each charge. $2 costs $2.13 with Texas tax. All four readers have the limited permissions such a token needs.
  - Not built yet: buying one and reading with it. That needs the owner's Link wallet connected once.
