-- GRID3 state boundaries (sos-relay-PRD.md §18.9, issue #14), synced at boot from data/grid3/states.json.
CREATE TABLE grid3_states (
  code             text PRIMARY KEY CHECK (code ~ '^[A-Z]{2}$'),
  name             text NOT NULL,
  dataset_version  text NOT NULL,
  geom             geometry(MultiPolygon, 4326) NOT NULL CHECK (ST_IsValid(geom) AND NOT ST_IsEmpty(geom))
);
CREATE INDEX grid3_states_geom_idx ON grid3_states USING gist (geom);
