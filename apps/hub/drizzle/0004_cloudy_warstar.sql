CREATE TABLE `project_commit_days` (
	`host_id` text NOT NULL,
	`path` text NOT NULL,
	`date` text NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`host_id`, `path`, `date`),
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_commit_days_date_idx` ON `project_commit_days` (`date`);--> statement-breakpoint
ALTER TABLE `metric_samples` ADD `rolled` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `metric_samples_rolled_idx` ON `metric_samples` (`rolled`);