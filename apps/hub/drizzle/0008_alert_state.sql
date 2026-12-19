CREATE TABLE `alert_state` (
	`item_id` text PRIMARY KEY NOT NULL,
	`severity` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`notified_at` integer,
	`notified_severity` text,
	`cleared_at` integer
);
