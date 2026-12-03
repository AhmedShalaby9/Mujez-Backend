-- Attendance as its own company module: a company can have attendance for all
-- its users without the HR module. Punches may also carry the device location
-- (recorded for the admin to see, never used to refuse a punch).
ALTER TABLE platform.companies ADD COLUMN attendance_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE tenant.attendance_records
  ADD COLUMN check_in_lat numeric(9,6) CHECK (check_in_lat BETWEEN -90 AND 90),
  ADD COLUMN check_in_lng numeric(9,6) CHECK (check_in_lng BETWEEN -180 AND 180),
  ADD COLUMN check_in_accuracy integer CHECK (check_in_accuracy BETWEEN 0 AND 100000),
  ADD COLUMN check_out_lat numeric(9,6) CHECK (check_out_lat BETWEEN -90 AND 90),
  ADD COLUMN check_out_lng numeric(9,6) CHECK (check_out_lng BETWEEN -180 AND 180),
  ADD COLUMN check_out_accuracy integer CHECK (check_out_accuracy BETWEEN 0 AND 100000),
  ADD CONSTRAINT attendance_check_in_location CHECK ((check_in_lat IS NULL) = (check_in_lng IS NULL)),
  ADD CONSTRAINT attendance_check_out_location CHECK ((check_out_lat IS NULL) = (check_out_lng IS NULL));
