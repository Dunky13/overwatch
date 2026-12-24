CREATE TABLE `acknowledged_findings` (
	`key` text PRIMARY KEY NOT NULL,
	`acknowledged_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `app_releases` (
	`repo` text PRIMARY KEY NOT NULL,
	`version` text,
	`url` text,
	`checked_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `wake_devices` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`mac` text NOT NULL,
	`ip` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `wake_devices_mac_unique` ON `wake_devices` (`mac`);