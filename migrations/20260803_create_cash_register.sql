CREATE TABLE IF NOT EXISTS cash_settlements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  clinic_id INT NOT NULL,
  doctor_id INT NOT NULL,
  settlement_date DATE NOT NULL,
  center_percentage DECIMAL(5,2) NOT NULL,
  doctor_percentage DECIMAL(5,2) NOT NULL,
  closed_by INT NOT NULL,
  closed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_cash_settlement_daily_doctor
    (clinic_id, doctor_id, settlement_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
