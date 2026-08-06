CREATE TABLE IF NOT EXISTS cash_movements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  clinic_id INT NOT NULL,
  appointment_id INT NOT NULL,
  doctor_id INT NOT NULL,
  patient_id INT NOT NULL,
  movement_date DATE NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  payment_method ENUM(
    'cash',
    'debit_card',
    'credit_card',
    'bank_transfer',
    'other'
  ) NOT NULL,
  center_percentage DECIMAL(5,2) NOT NULL,
  doctor_percentage DECIMAL(5,2) NOT NULL,
  center_amount DECIMAL(12,2) NOT NULL,
  doctor_amount DECIMAL(12,2) NOT NULL,
  notes VARCHAR(500) NULL,
  created_by INT NOT NULL,
  updated_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_cash_movement_appointment (appointment_id),
  KEY idx_cash_movement_clinic_date (clinic_id, movement_date),
  KEY idx_cash_movement_doctor_date (doctor_id, movement_date),
  CONSTRAINT fk_cash_movement_clinic
    FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT fk_cash_movement_appointment
    FOREIGN KEY (appointment_id) REFERENCES appointments(id),
  CONSTRAINT fk_cash_movement_doctor
    FOREIGN KEY (doctor_id) REFERENCES users(id),
  CONSTRAINT fk_cash_movement_patient
    FOREIGN KEY (patient_id) REFERENCES patients(id),
  CONSTRAINT fk_cash_movement_created_by
    FOREIGN KEY (created_by) REFERENCES users(id),
  CONSTRAINT fk_cash_movement_updated_by
    FOREIGN KEY (updated_by) REFERENCES users(id),
  CONSTRAINT chk_cash_movement_amount CHECK (amount >= 0),
  CONSTRAINT chk_cash_movement_percentages CHECK (
    center_percentage >= 0
    AND center_percentage <= 100
    AND doctor_percentage >= 0
    AND doctor_percentage <= 100
    AND center_percentage + doctor_percentage = 100
  )
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;
