-- Required by appointment availability, creation, updates, and status changes.
-- The UNIQUE index on shift_status.name makes this migration idempotent.
INSERT INTO shift_status (name)
VALUES ('waiting')
ON DUPLICATE KEY UPDATE name = VALUES(name);
