CREATE TABLE `deleted_threads` (
	`id` text PRIMARY KEY,
	`version_id` text NOT NULL,
	`first_comment_id` text NOT NULL,
	`author_viewer_id` text,
	`author_user_id` text,
	CONSTRAINT `fk_deleted_threads_version_id_mockup_versions_id_fk` FOREIGN KEY (`version_id`) REFERENCES `mockup_versions`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_deleted_threads_author_viewer_id_viewers_id_fk` FOREIGN KEY (`author_viewer_id`) REFERENCES `viewers`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_deleted_threads_author_user_id_users_id_fk` FOREIGN KEY (`author_user_id`) REFERENCES `users`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX `deleted_threads_version_idx` ON `deleted_threads` (`version_id`);