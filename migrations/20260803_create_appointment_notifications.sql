CREATE TABLE IF NOT EXISTS appointment_notifications (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  appointment_id BIGINT NOT NULL,
  channel VARCHAR(30) NOT NULL,
  notification_type VARCHAR(50) NOT NULL,
  scheduled_for DATE NOT NULL,
  status ENUM('processing', 'sent', 'failed') NOT NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  provider_message_id VARCHAR(255) NULL,
  error_message VARCHAR(1000) NULL,
  sent_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_appointment_notification
    (appointment_id, channel, notification_type, scheduled_for),
  KEY idx_notification_status (status, scheduled_for)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
