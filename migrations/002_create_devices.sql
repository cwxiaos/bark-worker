CREATE TABLE IF NOT EXISTS `devices` (
    `id` INTEGER PRIMARY KEY,
    `key` VARCHAR(255) NOT NULL,
    `token` VARCHAR(255) NOT NULL,
    `device_type` VARCHAR(20) DEFAULT 'ios',
    `updated_at` INTEGER DEFAULT 0,
    UNIQUE (`key`)
);