-- The company's attendance location (one site per company) and how strictly
-- check-in is held to it: off (recorded only), flag (allowed, marked outside)
-- or block (refused outside). Distances are checked on the server.
ALTER TABLE tenant.attendance_settings
  ADD COLUMN location_mode text NOT NULL DEFAULT 'off' CHECK (location_mode IN ('off','flag','block')),
  ADD COLUMN site_lat double precision CHECK (site_lat BETWEEN -90 AND 90),
  ADD COLUMN site_lng double precision CHECK (site_lng BETWEEN -180 AND 180),
  ADD COLUMN site_polygon jsonb CHECK (site_polygon IS NULL OR (jsonb_typeof(site_polygon)='array' AND jsonb_array_length(site_polygon) BETWEEN 3 AND 100)),
  ADD COLUMN site_radius_m integer NOT NULL DEFAULT 100 CHECK (site_radius_m BETWEEN 10 AND 2000),
  ADD COLUMN site_margin_m integer NOT NULL DEFAULT 50 CHECK (site_margin_m BETWEEN 0 AND 500),
  ADD COLUMN site_label text CHECK (site_label IS NULL OR length(site_label) <= 200),
  ADD COLUMN site_source_url text CHECK (site_source_url IS NULL OR length(site_source_url) <= 2000),
  ADD CONSTRAINT attendance_settings_site_for_mode CHECK (location_mode='off' OR (site_lat IS NOT NULL AND site_lng IS NOT NULL));
-- What the check found at check-in.
ALTER TABLE tenant.attendance_records
  ADD COLUMN check_in_distance_m integer,
  ADD COLUMN check_in_outside boolean,
  ADD COLUMN check_in_mocked boolean NOT NULL DEFAULT false;
