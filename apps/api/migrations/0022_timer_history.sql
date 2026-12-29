ALTER TABLE `timer_runs` ADD `manual` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `timer_runs` ADD `ended_at_edited_at` integer;--> statement-breakpoint
ALTER TABLE `timer_runs` ADD `note` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `timer_runs` ADD `note_edited_at` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `timer_revision` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TRIGGER reject_stale_timer_write
BEFORE UPDATE OF timer_revision ON users
WHEN NEW.timer_revision != OLD.timer_revision + 1
BEGIN
  SELECT RAISE(ABORT, 'stale timer revision');
END;
--> statement-breakpoint
UPDATE time_entries SET run_id = id
WHERE ended_at IS NULL AND deleted_at IS NULL AND run_id IS NULL;
--> statement-breakpoint
INSERT INTO timer_runs (id, user_id, task_id, entry_id, started_at, stopped_at)
SELECT run_id, user_id, task_id, id, started_at, ended_at FROM time_entries
WHERE deleted_at IS NULL AND run_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM timer_runs WHERE timer_runs.id = time_entries.run_id);
--> statement-breakpoint
UPDATE timer_runs
SET (note, note_edited_at, ended_at_edited_at) = (
  SELECT note, note_edited_at, ended_at_edited_at FROM time_entries WHERE id = timer_runs.entry_id
)
WHERE id IN (SELECT run_id FROM time_entries WHERE run_id IS NOT NULL);
