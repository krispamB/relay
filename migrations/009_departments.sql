-- Departments (sos-relay-PRD.md §18.9, issue #6). Definitions live in the repo (departments.json) and
-- are synced into department_geometries at boot (src/departments/sync.ts). Runtime state moves from
-- the single relay_state row into one department_state row per department.
--
-- The relay so far served one env-configured department: Bayelsa (the BAYELSA-SOS intake). It
-- becomes the first definition, id 'bayelsa'. Its pause and check state move here, and existing
-- real submissions are backfilled with its id.

CREATE EXTENSION IF NOT EXISTS postgis;

-- The coverage of each defined department, as synced from the repo. A department removed from the
-- repo loses its row here at the next boot (it keeps its department_state row and its history).
CREATE TABLE department_geometries (
  department_id  text PRIMARY KEY,
  source         text NOT NULL,           -- e.g. 'custom:departments/bayelsa.geojson'
  source_hash    text NOT NULL,           -- SHA-256 of the definition's geometry input
  geom           geometry(MultiPolygon, 4326) NOT NULL CHECK (ST_IsValid(geom) AND NOT ST_IsEmpty(geom)),
  synced_at      timestamptz NOT NULL
);
CREATE INDEX department_geometries_geom_idx ON department_geometries USING gist (geom);

-- One row per department ever defined. The sync inserts a row for a new definition and never
-- deletes one: submissions reference it.
CREATE TABLE department_state (
  department_id       text PRIMARY KEY,
  lifecycle           text NOT NULL CHECK (lifecycle IN ('inactive', 'active', 'paused')),
  paused_reason       text,
  paused_at           timestamptz,
  check_status        text NOT NULL DEFAULT 'unknown' CHECK (check_status IN ('unknown', 'ok', 'unhealthy')),
  check_detail        text,
  check_at            timestamptz,
  check_ok_at         timestamptz,
  required_location   boolean NOT NULL DEFAULT false,
  required_address    boolean NOT NULL DEFAULT false,
  required_name       boolean NOT NULL DEFAULT false,
  units_next_poll_at  timestamptz
);

INSERT INTO department_state (
  department_id, lifecycle, paused_reason, paused_at, check_status, check_detail, check_at, check_ok_at,
  required_location, required_address, required_name, units_next_poll_at
)
SELECT
  'bayelsa', CASE WHEN paused THEN 'paused' ELSE 'active' END, paused_reason, paused_at, check_status,
  check_detail, check_at, check_ok_at, required_location, required_address, required_name,
  units_next_poll_at
FROM relay_state
WHERE id = 1;

-- The department that handles an SOS, for life (§18.4). Null for a demo SOS, which never reaches Core.
ALTER TABLE submissions ADD COLUMN department_id text REFERENCES department_state (department_id);
UPDATE submissions SET department_id = 'bayelsa' WHERE NOT is_demo;
ALTER TABLE submissions
  ADD CONSTRAINT submissions_department_id_check CHECK (is_demo OR department_id IS NOT NULL);

DROP TABLE relay_state;
