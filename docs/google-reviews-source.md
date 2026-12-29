# Google reviews for the staff bonus

Store Tasks reads both stores' reviews from Google every 15 minutes, posts them to Slack and hands them to payroll. Payroll
never asks Google itself, so what a post promises and what is paid come from the same saved review.

```
Google → store-tasks-reviews (every 15 min) → Store Tasks ┬→ Slack post, retried until Slack confirms it
                                                          └→ GET /internal/stores/<s>/review-bonuses
                                                              → review_bonus.py → google_reviews
                                                                               → model_review_bonus_period
                                                                               → /payroll and the ADP draft
```

## The rule (from January 1, 2027, both stores)

- Every 5-star review, with or without a comment, shares its dollars (`bonus` in the store's review settings, $20) equally among **everyone clocked in
  at the minute it was posted**, managers and trainees included. Who wrote the review makes no difference.
- That is decided in one place: `earns()` in `cloud/store_tasks/reviews.py`.
- Nobody clocked in: nobody is paid.
- Reviews before `bonus_from` pay nothing. Older bonuses stay as they were.

## Timecards change, so the split does too

`review_bonus.py` works every unpaid period out again from the current timecards: in the nightly, after every ADP sync, every
hour with the payroll reconcile, and right before a draft is keyed. A missed punch filled in before payroll counts by itself.

- A period is left alone once its payday (`adp_run.check_date_lag_days` after its last day) has passed.
- A shift with no clock-out yet does not count until it has one.
- A review on a day with no timecards or sales yet waits for them.
- If timecards or sales can't be read, nothing is written, so bonuses are never wiped by a failed read.

Look without writing: `python3 -m agents.bhaga.scripts.review_bonus --store palmetto --dry-run` (needs `STORE_TASKS_API_URL`,
`STORE_TASKS_INTERNAL_TOKEN`, `BHAGA_DATASTORE=bigquery`, and `BHAGA_BQ_DATASET` for Houston).

`process_reviews.py --rebuild` recomputes the periods before 2027 from stored reviews, by the rules of their time.
