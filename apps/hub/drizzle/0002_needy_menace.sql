CREATE TABLE `dismissed_discoveries` (
	`key` text PRIMARY KEY NOT NULL,
	`dismissed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pairings` (
	`id` text PRIMARY KEY NOT NULL,
	`secret_hash` text NOT NULL,
	`code` text NOT NULL,
	`host_info` text NOT NULL,
	`source_ip` text NOT NULL,
	`status` text NOT NULL,
	`roles` text,
	`host_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pairings_ip_idx` ON `pairings` (`source_ip`,`created_at`);