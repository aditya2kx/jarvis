# Google reviews source (Google Business Profile)

**State: not connected.** The last stored reviews date from 2026-10-30. Until a source is connected,
the nightly review step finds nothing new and writes nothing: `google_reviews`,
`review_bonus_period` and past bonuses stay exactly as they are.

## Where it plugs in

One function: `fetch_new_reviews(store, since_ts_ms)` in
[`agents/bhaga/scripts/review_source.py`](../agents/bhaga/scripts/review_source.py).
Implement it and set `CONNECTED = True`. Nothing else in the pipeline needs to change for Austin:

```
daily_refresh.py → process_reviews.py → review_source.fetch_new_reviews()
                                      → google_reviews (MERGE on review_id)
                                      → review_bonus_period (rebuilt from all stored reviews)
```

## Record shape

`fetch_new_reviews` returns a list of dicts, one per review posted after `since_ts_ms` (UTC epoch ms):

| Key | Required | Meaning | Business Profile field |
|---|---|---|---|
| `posted_at` | yes | ISO 8601 **with offset** (`Z` is fine) | `createTime` |
| `rating` | yes | integer 1–5 | `starRating` (already a number) |
| `reviewer` | yes | public display name | `reviewer.displayName` |
| `comment` | no | review text, `""` for a rating only | `comment` |
| `review_url` | no | link to the review | built from the id in `reviewReplyUrl`, as `review_google.py` does |

A record missing a required field is reported as unparseable and is not credited. Send the original
comment text, not a translated copy: named staff are read from it.

## Access required

- A Google account that is an owner or manager of the store's Business Profile.
- A Google Cloud project approved for the Business Profile APIs: `jarvis-bhaga-prod` is, since December 2026.
- OAuth with the `https://www.googleapis.com/auth/business.manage` scope: secret `google_business_adi_palmetto` covers both
  stores. Today only the Store Tasks review job can read it.
- The account and location ids for each store. Put them in the store profile
  (`agents/bhaga/knowledge-base/store-profiles/<store>.json`), not in code.
- Reviews are listed at `GET https://businessprofilereviews.googleapis.com/v1alpha/locations/{location}/reviews`. The older
  `mybusiness` v4 API can't be switched on for this project. `cloud/store_tasks/review_google.py` already reads both stores
  this way.

## Backfill since 2026-10-30

```bash
BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.process_reviews \
  --store palmetto --since 2026-10-30 --dry-run     # read the result first
BHAGA_DATASTORE=bigquery python3 -m agents.bhaga.scripts.process_reviews \
  --store palmetto --since 2026-10-30
```

- **Re-delivery is safe.** A review is skipped when its id is already stored, or when the same
  reviewer and comment (first 64 characters) are stored within 2 days of it.
- **Bonuses follow the existing rules** (bonus start date, pool, training exclusions) and are credited
  by post time, so a backfill adds bonuses to past pay periods. Decide how to pay any period that has
  already been paid before running it.
- Reviews posted after the model's `data_window_end` are held back for a later run.
- `--rebuild` recomputes `review_bonus_period` from stored reviews with no new input.

## What the nightly does

- A store is skipped unless its profile has `google_sheets.bhaga_review_raw` (Houston has none today;
  add the key there to turn reviews on for it).
- With `CONNECTED = False` the run records reviews as not credited, and the step prints
  `no review source connected`.
