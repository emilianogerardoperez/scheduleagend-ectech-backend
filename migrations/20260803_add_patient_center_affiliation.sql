ALTER TABLE patients
  ADD COLUMN is_center_affiliate TINYINT(1) NOT NULL DEFAULT 0
  AFTER landline_phone;
