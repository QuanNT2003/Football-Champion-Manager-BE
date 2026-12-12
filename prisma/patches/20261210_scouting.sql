-- Apply once before starting the scouting-enabled backend. Existing reports stay locked.
ALTER TABLE scouting_assignments
  DROP FOREIGN KEY fk_scouting_assignments_target_country_id,
  DROP FOREIGN KEY fk_scouting_assignments_target_position_id,
  MODIFY target_country_id BIGINT UNSIGNED NULL,
  MODIFY target_position_id BIGINT UNSIGNED NULL,
  MODIFY start_date DATETIME NOT NULL,
  MODIFY end_date DATETIME NULL,
  ADD COLUMN filters JSON NULL,
  ADD COLUMN level_snapshot INT NOT NULL DEFAULT 1,
  ADD COLUMN suitability_chance INT NOT NULL DEFAULT 46,
  ADD COLUMN player_count INT NOT NULL DEFAULT 3,
  ADD COLUMN completed_at DATETIME NULL,
  ADD INDEX idx_scouting_assignments_due (status, end_date),
  ADD CONSTRAINT fk_scouting_assignments_target_country_id FOREIGN KEY (target_country_id) REFERENCES countries (id) ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT fk_scouting_assignments_target_position_id FOREIGN KEY (target_position_id) REFERENCES positions (id) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE scouting_reports
  ADD COLUMN expires_at DATETIME NULL,
  ADD COLUMN is_suitable TINYINT(1) NOT NULL DEFAULT 0;
-- Old jobs have no saved criteria and cannot safely generate new reports.
UPDATE scouting_assignments SET status = 'LEGACY' WHERE status = 'IN_PROGRESS' AND filters IS NULL;
