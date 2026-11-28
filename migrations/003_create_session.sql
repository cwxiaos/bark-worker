CREATE TABLE IF NOT EXISTS `sessions` (
    `id` VARCHAR(64) PRIMARY KEY,
    `device_key` VARCHAR(255),
    `initialized` INTEGER DEFAULT 0,
    `created_at` INTEGER NOT NULL,
    `last_seen` INTEGER NOT NULL
);