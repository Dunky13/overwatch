CREATE TABLE `scans` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`mime` text NOT NULL,
	`bytes` integer NOT NULL,
	`pages` integer NOT NULL,
	`summary` text NOT NULL,
	`created_at` integer NOT NULL
);
