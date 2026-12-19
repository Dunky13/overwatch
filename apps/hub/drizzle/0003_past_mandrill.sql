CREATE TABLE `llm_usage_daily` (
	`host_id` text NOT NULL,
	`date` text NOT NULL,
	`source` text NOT NULL,
	`model` text NOT NULL,
	`project` text DEFAULT '' NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`cache_read_tokens` integer NOT NULL,
	`cache_write_tokens` integer NOT NULL,
	`sessions` integer NOT NULL,
	PRIMARY KEY(`host_id`, `date`, `source`, `model`, `project`),
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `llm_usage_date_idx` ON `llm_usage_daily` (`date`);