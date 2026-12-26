-- 110_recognition_slack.sql
-- Issue #650: Monthly recognition reads and posts in Slack. Additive only: the tables of
-- migration 087 keep their rows and are not dropped; the gift-card ledger stays in place.
--
-- Apply: BHAGA_DATASTORE=bigquery python3 -c "from core.datastore import ensure_schema; print(ensure_schema())"

-- MERGE key (channel_id, message_id = Slack ts). parent_message_id NULL = top-level message.
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.chat_messages` (
  store             STRING    NOT NULL,
  channel_id        STRING    NOT NULL,
  message_id        STRING    NOT NULL,
  parent_message_id STRING,
  user_id           STRING,
  posted_at         TIMESTAMP NOT NULL,
  content           STRING,
  reply_count       INT64,
  synced_at         TIMESTAMP NOT NULL
);

-- MERGE key (workspace_id, user_id).
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.chat_members` (
  workspace_id STRING    NOT NULL,
  user_id      STRING    NOT NULL,
  username     STRING,
  email        STRING,
  synced_at    TIMESTAMP NOT NULL
);

-- Append-only: one row per sync attempt (start), one per finish.
CREATE TABLE IF NOT EXISTS `jarvis-bhaga-prod.bhaga.chat_sync_runs` (
  store             STRING    NOT NULL,
  run_id            STRING    NOT NULL,
  trigger           STRING    NOT NULL,  -- console | auto | nightly
  started_at        TIMESTAMP NOT NULL,
  finished_at       TIMESTAMP,
  status            STRING    NOT NULL,  -- running | ok | failed
  messages_upserted INT64,
  members_upserted  INT64,
  error             STRING,
  updated_by        STRING
);

-- The ledger's recipient is now a Slack user id. Rows written before keep their id (copied
-- here), which is how the console knows that month was already handled and never re-issues it.
ALTER TABLE `jarvis-bhaga-prod.bhaga.recognition_gift_cards`
  ADD COLUMN IF NOT EXISTS recipient_id STRING;

ALTER TABLE `jarvis-bhaga-prod.bhaga.recognition_gift_cards`
  ALTER COLUMN clickup_user_id DROP NOT NULL;

UPDATE `jarvis-bhaga-prod.bhaga.recognition_gift_cards`
  SET recipient_id = clickup_user_id
  WHERE recipient_id IS NULL;
