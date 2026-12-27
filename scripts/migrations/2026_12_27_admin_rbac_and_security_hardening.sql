-- =============================================================================
-- Migration: Admin RBAC + Security & Data Integrity Hardening (2026-12-27)
-- Safe to run on an existing MySQL 8.0+ database without re-importing world1 dump.
-- =============================================================================

SET NAMES utf8mb4;

-- 1. Add users.role ENUM('USER', 'ADMIN') + seed default Admin account (admin / Demo@123)
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'
);
SET @sql := IF(@col_exists = 0,
  "ALTER TABLE `users` ADD COLUMN `role` ENUM('USER', 'ADMIN') NOT NULL DEFAULT 'USER' COMMENT 'Vai trò hệ thống (USER/ADMIN)' AFTER `avatar_url`",
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

INSERT INTO `users` (`username`, `email`, `password_hash`, `display_name`, `role`, `status`) VALUES
('admin', 'admin@footballchampion.local', '$2b$10$VQQx7IGfU4Ws1BP5hVwIdOpXNZMrwL.lvkWFctZvd4olxdTv3hnBq', 'System Administrator', 'ADMIN', 'ACTIVE')
ON DUPLICATE KEY UPDATE
  `email` = VALUES(`email`),
  `password_hash` = VALUES(`password_hash`),
  `display_name` = VALUES(`display_name`),
  `role` = 'ADMIN',
  `status` = 'ACTIVE';

-- 2. Upgrade contract salary columns from DECIMAL(10,4) to DECIMAL(18,2) to prevent settleDay overflow
ALTER TABLE `player_contracts` MODIFY COLUMN `salary` DECIMAL(18, 2) NOT NULL DEFAULT 0.00 COMMENT 'Lương';
ALTER TABLE `staff_contracts` MODIFY COLUMN `salary` DECIMAL(18, 2) NOT NULL DEFAULT 0.00 COMMENT 'Lương';

-- 3. Upgrade club_trophies schema & unique key so all 112 countries & 4 confederations can receive trophies
SET @col_cs := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'club_trophies' AND COLUMN_NAME = 'competition_season_id'
);
SET @sql := IF(@col_cs = 0,
  "ALTER TABLE `club_trophies` ADD COLUMN `competition_season_id` BIGINT UNSIGNED NULL AFTER `competition_id`",
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col_grp := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'club_trophies' AND COLUMN_NAME = 'group_id'
);
SET @sql := IF(@col_grp = 0,
  "ALTER TABLE `club_trophies` ADD COLUMN `group_id` BIGINT UNSIGNED NULL AFTER `competition_season_id`",
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @old_uq := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'club_trophies' AND INDEX_NAME = 'uq_comp_season_title'
);
SET @sql := IF(@old_uq > 0,
  'ALTER TABLE `club_trophies` DROP INDEX `uq_comp_season_title`',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @new_uq := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'club_trophies' AND INDEX_NAME = 'uq_club_trophies_comp_season_club_title'
);
SET @sql := IF(@new_uq = 0,
  'ALTER TABLE `club_trophies` ADD UNIQUE KEY `uq_club_trophies_comp_season_club_title` (`competition_id`, `season_id`, `club_id`, `title_type`), ADD KEY `idx_club_trophies_competition_season_id` (`competition_season_id`, `title_type`), ADD KEY `idx_club_trophies_group_id` (`group_id`)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4. Performance & data-integrity indexes (idempotent checks)
SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'matches' AND INDEX_NAME = 'idx_matches_due_schedule');
SET @sql := IF(@idx = 0, 'ALTER TABLE `matches` ADD KEY `idx_matches_due_schedule` (`status`, `season_id`, `season_day`, `kickoff_time`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'club_rankings' AND INDEX_NAME = 'idx_club_rankings_world_type_date');
SET @sql := IF(@idx = 0, 'ALTER TABLE `club_rankings` ADD KEY `idx_club_rankings_world_type_date` (`world_id`, `ranking_type`, `ranking_date`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seasons' AND INDEX_NAME = 'uq_seasons_world_number');
SET @sql := IF(@idx = 0, 'ALTER TABLE `seasons` ADD UNIQUE KEY `uq_seasons_world_number` (`world_id`, `season_number`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'clubs' AND INDEX_NAME = 'uq_clubs_world_owner');
SET @sql := IF(@idx = 0, 'ALTER TABLE `clubs` ADD UNIQUE KEY `uq_clubs_world_owner` (`world_id`, `owner_user_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'facilities' AND INDEX_NAME = 'uq_facilities_club_type');
SET @sql := IF(@idx = 0, 'ALTER TABLE `facilities` ADD UNIQUE KEY `uq_facilities_club_type` (`club_id`, `facility_type_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'club_tactics' AND INDEX_NAME = 'uq_club_tactics_club_squad');
SET @sql := IF(@idx = 0, 'ALTER TABLE `club_tactics` ADD UNIQUE KEY `uq_club_tactics_club_squad` (`club_id`, `squad_type`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'financial_accounts' AND INDEX_NAME = 'uq_financial_accounts_club_id');
SET @sql := IF(@idx = 0, 'ALTER TABLE `financial_accounts` ADD UNIQUE KEY `uq_financial_accounts_club_id` (`club_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'club_objectives' AND INDEX_NAME = 'uq_club_objectives_club_season_type');
SET @sql := IF(@idx = 0, 'ALTER TABLE `club_objectives` ADD UNIQUE KEY `uq_club_objectives_club_season_type` (`club_id`, `season_id`, `objective_type`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'player_awards' AND INDEX_NAME = 'uq_player_awards_edition_player');
SET @sql := IF(@idx = 0, 'ALTER TABLE `player_awards` ADD UNIQUE KEY `uq_player_awards_edition_player` (`award_edition_id`, `player_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'award_nominees' AND INDEX_NAME = 'uq_award_nominees_edition_player');
SET @sql := IF(@idx = 0, 'ALTER TABLE `award_nominees` ADD UNIQUE KEY `uq_award_nominees_edition_player` (`award_edition_id`, `player_id`)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
