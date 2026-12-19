CREATE TABLE `skill_usage_daily` (
	`host_id` text NOT NULL,
	`date` text NOT NULL,
	`skill` text NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`host_id`, `date`, `skill`),
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `executor_jobs` ADD `kind` text DEFAULT 'community-script.install' NOT NULL;