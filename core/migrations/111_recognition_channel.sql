-- 111_recognition_channel.sql
-- Issue #650: the operator's Texas monthly-recognition Slack channel. Inserts the setting only
-- when none exists, so a channel chosen in the Operator Console is never overwritten.
--
-- Apply: BHAGA_DATASTORE=bigquery python3 -c "from core.datastore import ensure_schema; print(ensure_schema())"

INSERT INTO `jarvis-bhaga-prod.bhaga.automations`
  (store, automation_id, enabled, days_of_week, hour_local, minute_local, timezone,
   destination, channel_id, dm_user_id, workspace_id, template, updated_at, updated_by)
SELECT 'texas', 'monthly-recognition', TRUE, '[]', 0, 0, 'America/Chicago',
  'slack_channel', 'C0CMW6XM79P', '', 'TC5MS0JEA', 'texas-palmetto-staff-monthly-recognition',
  CURRENT_TIMESTAMP(), 'migration:111'
FROM (SELECT 1)
WHERE NOT EXISTS (
  SELECT 1 FROM `jarvis-bhaga-prod.bhaga.automations`
  WHERE store = 'texas' AND automation_id = 'monthly-recognition'
);
