ALTER TABLE non_working_days
  DROP INDEX uq_non_working_day_clinic_date,
  ADD COLUMN doctor_id INT NULL AFTER clinic_id,
  ADD COLUMN scope_doctor_id INT
    GENERATED ALWAYS AS (COALESCE(doctor_id, 0)) STORED AFTER doctor_id,
  ADD UNIQUE KEY uq_non_working_day_clinic_date_doctor
    (clinic_id, non_working_date, scope_doctor_id),
  ADD KEY idx_non_working_days_doctor_date (doctor_id, non_working_date),
  ADD CONSTRAINT fk_non_working_days_doctor
    FOREIGN KEY (doctor_id) REFERENCES users(id);
