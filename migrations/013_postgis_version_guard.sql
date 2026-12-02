-- GET /v1/coverage simplifies with ST_CoverageSimplify, which needs PostGIS 3.4 or later built with
-- GEOS 3.12 or later (sos-relay-PRD.md §14, §18.5). Fail the deploy here, not on the first request.
DO $$
DECLARE
  postgis int[] := string_to_array(split_part(postgis_lib_version(), ' ', 1), '.')::int[];
  geos int[] := string_to_array(split_part(split_part(postgis_geos_version(), '-', 1), ' ', 1), '.')::int[];
BEGIN
  IF postgis[1:2] < ARRAY[3, 4] THEN
    RAISE EXCEPTION 'PostGIS % is too old: the relay needs 3.4 or later', postgis_lib_version();
  END IF;
  IF geos[1:2] < ARRAY[3, 12] THEN
    RAISE EXCEPTION 'GEOS % is too old: the relay needs 3.12 or later (ST_CoverageSimplify)', postgis_geos_version();
  END IF;
END
$$;
