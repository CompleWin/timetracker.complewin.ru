CREATE TABLE `idempotency_keys` (
	`user_id` text NOT NULL,
	`key` text NOT NULL,
	`status` integer NOT NULL,
	`body` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `timer_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`task_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`stopped_at` integer,
	`seq` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `time_entries`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `timer_runs_entry_seq_idx` ON `timer_runs` (`entry_id`,`seq`);--> statement-breakpoint
CREATE INDEX `timer_runs_user_id_idx` ON `timer_runs` (`user_id`);--> statement-breakpoint
ALTER TABLE `time_entries` ADD `run_id` text;--> statement-breakpoint
ALTER TABLE `time_entries` ADD `started_at_edited_at` integer;--> statement-breakpoint
ALTER TABLE `time_entries` ADD `ended_at_edited_at` integer;--> statement-breakpoint
ALTER TABLE `time_entries` ADD `note_edited_at` integer;