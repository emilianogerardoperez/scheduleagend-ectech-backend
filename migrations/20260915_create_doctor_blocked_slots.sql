CREATE TABLE IF NOT EXISTS doctor_blocked_slots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  clinic_id INT NOT NULL,
  doctor_id INT NOT NULL,
  start_datetime DATETIME NOT NULL,
  end_datetime DATETIME NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_doctor_blocked_slot (clinic_id, doctor_id, start_datetime, end_datetime),
  CONSTRAINT fk_blocked_slot_clinic FOREIGN KEY (clinic_id) REFERENCES clinics(id),
  CONSTRAINT fk_blocked_slot_doctor FOREIGN KEY (doctor_id) REFERENCES users(id),
  CONSTRAINT fk_blocked_slot_creator FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
