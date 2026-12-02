-- GET /v1/coverage simplifies with ST_CoverageSimplify, which needs PostGIS 3.4 or later built with
-- GEOS 3.12 or later (sos-relay-PRD.md §14, §18.5). Fail the deploy here, not on the first request.
-- Only the leading major.minor is read: the patch part can carry a suffix ('3.6.0dev',
-- '3.13.0beta1-CAPI-1.19.0') that does not cast to an integer.
DO $$
DECLARE
  postgis int[] := (regexp_match(postgis_lib_version(), '^(\d+)\.(\d+)'))::int[];
  geos int[] := (regexp_match(postgis_geos_version(), '^(\d+)\.(\d+)'))::int[];
BEGIN
  IF postgis IS NULL THEN
    RAISE EXCEPTION 'cannot read the PostGIS version from %', postgis_lib_version();
  END IF;
  IF geos IS NULL THEN
    RAISE EXCEPTION 'cannot read the GEOS version from %', postgis_geos_version();
  END IF;
  IF postgis < ARRAY[3, 4] THEN
    RAISE EXCEPTION 'PostGIS % is too old: the relay needs 3.4 or later', postgis_lib_version();
  END IF;
  IF geos < ARRAY[3, 12] THEN
    RAISE EXCEPTION 'GEOS % is too old: the relay needs 3.12 or later (ST_CoverageSimplify)', postgis_geos_version();
  END IF;
END
$$;
