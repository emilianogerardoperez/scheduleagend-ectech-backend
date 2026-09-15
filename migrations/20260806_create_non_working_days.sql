CREATE TABLE IF NOT EXISTS non_working_days (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  clinic_id INT NOT NULL,
  non_working_date DATE NOT NULL,
  reason VARCHAR(255) NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_non_working_day_clinic_date (clinic_id, non_working_date),
  KEY idx_non_working_days_clinic_date (clinic_id, non_working_date),
  CONSTRAINT fk_non_working_days_clinic
    FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT fk_non_working_days_created_by
    FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
