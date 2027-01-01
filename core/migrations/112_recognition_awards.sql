-- Existing bonuses remain unclassified until an operator tags them.
ALTER TABLE `jarvis-bhaga-prod.bhaga.recognition_bonuses`
  ADD COLUMN IF NOT EXISTS award_month STRING,
  ADD COLUMN IF NOT EXISTS award_type STRING;
