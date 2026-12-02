-- Pre-routing submissions and demos have no routing metadata. Their stored department is retained.
ALTER TABLE submissions
  ADD COLUMN routed_how text CHECK (routed_how IN ('inside', 'margin')),
  ADD COLUMN routed_outside_m double precision CHECK (routed_outside_m >= 0),
  ADD COLUMN routing_version text;

CREATE INDEX department_geometries_geog_idx ON department_geometries USING gist ((geom::geography));
