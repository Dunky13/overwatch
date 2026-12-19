CREATE TABLE `llm_trace_hosts` (
	`host_id` text PRIMARY KEY NOT NULL,
	`last_report_at` integer NOT NULL,
	`last_batch` integer NOT NULL,
	`last_dropped` integer NOT NULL,
	`dropped_total` integer NOT NULL,
	`last_run` text
);
--> statement-breakpoint
CREATE TABLE `llm_traces` (
	`host_id` text NOT NULL,
	`id` text NOT NULL,
	`at` integer NOT NULL,
	`source` text NOT NULL,
	`session` text NOT NULL,
	`project` text,
	`model` text NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`cache_read_tokens` integer NOT NULL,
	`cache_write_tokens` integer NOT NULL,
	`tools` text NOT NULL,
	PRIMARY KEY(`host_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `llm_traces_at_idx` ON `llm_traces` (`at`);--> statement-breakpoint
CREATE INDEX `llm_traces_host_at_idx` ON `llm_traces` (`host_id`,`at`);