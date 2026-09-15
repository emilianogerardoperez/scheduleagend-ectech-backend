CREATE TABLE IF NOT EXISTS health_circuits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  clinic_id INT NOT NULL,
  name VARCHAR(150) NOT NULL,
  description TEXT NULL,
  seed_key VARCHAR(30) NULL,
  revision INT NOT NULL DEFAULT 1,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_circuit_seed (clinic_id, seed_key),
  KEY idx_circuit_clinic (clinic_id, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS health_circuit_doctors (
  clinic_id INT NOT NULL,
  circuit_id BIGINT UNSIGNED NOT NULL,
  doctor_id INT NOT NULL,
  position INT NOT NULL,
  PRIMARY KEY (circuit_id, doctor_id),
  UNIQUE KEY uq_circuit_position (circuit_id, position),
  CONSTRAINT fk_circuit_member FOREIGN KEY (circuit_id) REFERENCES health_circuits(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS health_circuit_bookings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  clinic_id INT NOT NULL,
  circuit_id BIGINT UNSIGNED NOT NULL,
  circuit_name VARCHAR(150) NOT NULL,
  circuit_revision INT NOT NULL,
  patient_id INT NOT NULL,
  request_key VARCHAR(64) NOT NULL,
  created_by INT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_circuit_request (clinic_id, request_key),
  CONSTRAINT fk_booking_circuit FOREIGN KEY (circuit_id) REFERENCES health_circuits(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE appointments ADD COLUMN health_circuit_booking_id BIGINT UNSIGNED NULL,
  ADD KEY idx_appointment_circuit (health_circuit_booking_id);
