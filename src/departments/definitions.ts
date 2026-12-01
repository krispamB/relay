/**
 * Department definitions, from the repo. sos-relay-PRD.md §18.2.
 *
 * A definition is what a PR reviews: the department's id, how to reach its Core and where it is.
 * Runtime state (lifecycle, pause, last check) lives in Postgres (src/departments/state.ts), and
 * secrets live in the environment: a definition only names the env var that holds the key.
 *
 * Parsing is pure and checks everything it can without the environment or PostGIS: shape, ids,
 * the Core settings and the GeoJSON's structure. syncDepartments (sync.ts) then resolves the keys
 * and validates the geometry itself.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** A GeoJSON Polygon or MultiPolygon in WGS 84 longitude, latitude. */
export type PolygonalGeoJson =
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] };

/** Where a department's coverage comes from. Custom areas must claim a reference state. */
export type DepartmentGeometrySource =
  | { kind: 'grid3'; state: string }
  | { kind: 'custom'; withinGrid3State: string; geojson: PolygonalGeoJson };

export interface DepartmentDefinition {
  /** Stable slug, e.g. `bayelsa`. Stored with every submission the department handles. */
  id: string;
  displayName: string;
  emergencyPhone: string;
  /** Core's base URL, without `/api/v4` and without a trailing slash. */
  coreBaseUrl: string;
  /** Name of the env var holding the department's Core API key. The key is never in the repo. */
  apiKeyEnv: string;
  /** YYYY-MM-DD. Core cannot report a key's expiry, so the definition states it. */
  apiKeyExpiresOn: string;
  /** Must match a Core call type exactly (case-sensitive). */
  callTypeName: string;
  priorityId: number;
  /** Override of MAX_MARGIN_M for routing (PRD §18.4). Undefined = the default. */
  maxMarginM: number | undefined;
  /** Name of the env var holding this department's own alert webhook. */
  alertWebhookEnv: string | undefined;
  geometry: DepartmentGeometrySource;
}

export class DepartmentConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid department configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'DepartmentConfigError';
  }
}

export const DEPARTMENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
export const GRID3_STATE_CODE_PATTERN = /^[A-Z]{2}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,99}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isPosition(p: unknown): boolean {
  return (
    Array.isArray(p) &&
    (p.length === 2 || p.length === 3) &&
    p.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    (p[0] as number) >= -180 &&
    (p[0] as number) <= 180 &&
    (p[1] as number) >= -90 &&
    (p[1] as number) <= 90
  );
}

/** Rings are arrays of positions; closure, orientation and self-intersection are PostGIS's job. */
function isPolygonCoords(c: unknown): boolean {
  return Array.isArray(c) && c.length > 0 && c.every((ring) => Array.isArray(ring) && ring.every(isPosition));
}

/** Structural check only. Returns a problem, or undefined when the object is a (multi)polygon. */
export function polygonalProblem(g: unknown): string | undefined {
  if (typeof g !== 'object' || g === null) return 'must be a GeoJSON object';
  const o = g as { type?: unknown; coordinates?: unknown };
  if (o.type === 'Polygon') {
    return isPolygonCoords(o.coordinates)
      ? undefined
      : 'Polygon coordinates must be rings of [longitude, latitude] positions in range';
  }
  if (o.type === 'MultiPolygon') {
    return Array.isArray(o.coordinates) && o.coordinates.length > 0 && o.coordinates.every(isPolygonCoords)
      ? undefined
      : 'MultiPolygon coordinates must be polygons of [longitude, latitude] positions in range';
  }
  return 'must be a GeoJSON Polygon or MultiPolygon';
}

/** A FeatureCollection with one feature, a Feature, or a bare geometry → the geometry. */
function unwrapGeoJson(raw: unknown): unknown {
  const o = raw as { type?: unknown; features?: unknown; geometry?: unknown } | null;
  if (o?.type === 'FeatureCollection' && Array.isArray(o.features) && o.features.length === 1) {
    return unwrapGeoJson(o.features[0]);
  }
  if (o?.type === 'Feature') return o.geometry;
  return raw;
}

export interface ParseOptions {
  /** Resolves `geometry.file`. Without it, custom geometry must be inline. */
  readGeometryFile?: (file: string) => unknown;
}

/**
 * Parses and checks a list of definitions. Every problem is reported at once.
 *
 * `geometry` is either `{ "file": "<path to a GeoJSON file>" }` (resolved by `readGeometryFile`)
 * or `{ "geojson": <a GeoJSON Polygon or MultiPolygon> }`.
 */
export function parseDepartments(raw: unknown, opts: ParseOptions = {}): DepartmentDefinition[] {
  const problems: string[] = [];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DepartmentConfigError(['expected a non-empty array of department definitions']);
  }
  const defs: DepartmentDefinition[] = [];
  const seen = new Set<string>();
  for (const [i, entry] of (raw as unknown[]).entries()) {
    if (typeof entry !== 'object' || entry === null) {
      problems.push(`department[${i}] must be an object`);
      continue;
    }
    const e = entry as Record<string, unknown>;
    const id = typeof e.id === 'string' ? e.id : '';
    const at = id ? `department "${id}"` : `department[${i}]`;
    const fail = (msg: string) => problems.push(`${at}: ${msg}`);

    if (!DEPARTMENT_ID_PATTERN.test(id))
      fail('id must be 2 to 40 characters of a-z, 0-9 or "-", starting with a letter');
    else if (seen.has(id)) fail('id is used twice');
    seen.add(id);

    const str = (key: string, max: number): string => {
      const v = e[key];
      if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
        fail(`${key} must be a non-empty string up to ${max} characters`);
        return '';
      }
      return v.trim();
    };
    const envName = (key: string, optional: boolean): string | undefined => {
      const v = e[key];
      if (v === undefined && optional) return undefined;
      if (typeof v !== 'string' || !ENV_NAME_PATTERN.test(v)) {
        fail(`${key} must name an environment variable (A-Z, 0-9 and "_", starting with a letter)`);
        return undefined;
      }
      return v;
    };

    const displayName = str('displayName', 100);
    const emergencyPhone = str('emergencyPhone', 30);

    const coreBaseUrl = str('coreBaseUrl', 300).replace(/\/+$/, '');
    if (coreBaseUrl && !/^https?:\/\/[^\s]+$/.test(coreBaseUrl)) fail('coreBaseUrl must be an http(s) URL');

    const apiKeyEnv = envName('apiKeyEnv', false) ?? '';
    const alertWebhookEnv = envName('alertWebhookEnv', true);

    const apiKeyExpiresOn = str('apiKeyExpiresOn', 10);
    if (apiKeyExpiresOn && !DATE_PATTERN.test(apiKeyExpiresOn)) {
      fail('apiKeyExpiresOn must be a date in YYYY-MM-DD form');
    } else if (apiKeyExpiresOn && Number.isNaN(new Date(`${apiKeyExpiresOn}T00:00:00Z`).getTime())) {
      fail('apiKeyExpiresOn is not a real date');
    }

    const callTypeName = str('callTypeName', 100);
    const priorityId = e.priorityId;
    if (typeof priorityId !== 'number' || !Number.isInteger(priorityId))
      fail('priorityId must be an integer');

    const maxMarginM = e.maxMarginM;
    if (
      maxMarginM !== undefined &&
      (typeof maxMarginM !== 'number' || !Number.isInteger(maxMarginM) || maxMarginM < 0)
    ) {
      fail('maxMarginM must be an integer >= 0');
    }

    const geometry = parseGeometry(e.geometry, opts, fail);

    defs.push({
      id,
      displayName,
      emergencyPhone,
      coreBaseUrl,
      apiKeyEnv,
      apiKeyExpiresOn,
      callTypeName,
      priorityId: priorityId as number,
      maxMarginM: maxMarginM as number | undefined,
      alertWebhookEnv,
      geometry: geometry as DepartmentGeometrySource,
    });
  }
  if (problems.length > 0) throw new DepartmentConfigError(problems);
  return defs;
}

function parseGeometry(
  g: unknown,
  opts: ParseOptions,
  fail: (msg: string) => void,
): DepartmentGeometrySource | undefined {
  const invalidShape = () => fail('geometry must specify one of grid3State, file, or geojson');
  if (typeof g !== 'object' || g === null) {
    invalidShape();
    return undefined;
  }
  const o = g as { grid3State?: unknown; withinGrid3State?: unknown; file?: unknown; geojson?: unknown };
  if (o.grid3State !== undefined) {
    if (o.file !== undefined || o.geojson !== undefined || o.withinGrid3State !== undefined) {
      fail('geometry.grid3State cannot be combined with custom geometry fields');
      return undefined;
    }
    if (typeof o.grid3State !== 'string' || !GRID3_STATE_CODE_PATTERN.test(o.grid3State)) {
      fail('geometry.grid3State must be a two-letter uppercase GRID3 state code');
      return undefined;
    }
    return { kind: 'grid3', state: o.grid3State };
  }

  let geojson: unknown;
  if (typeof o.file === 'string' && o.geojson === undefined) {
    if (!opts.readGeometryFile) {
      fail('geometry.file cannot be read here; give the geometry inline');
      return undefined;
    }
    try {
      geojson = unwrapGeoJson(opts.readGeometryFile(o.file));
    } catch (err) {
      fail(`cannot read geometry file ${o.file}: ${(err as Error).message}`);
      return undefined;
    }
  } else if (o.geojson !== undefined && o.file === undefined) {
    geojson = unwrapGeoJson(o.geojson);
  } else {
    invalidShape();
    return undefined;
  }
  const problem = polygonalProblem(geojson);
  if (problem) {
    fail(`geometry ${problem}`);
    return undefined;
  }
  if (typeof o.withinGrid3State !== 'string' || !GRID3_STATE_CODE_PATTERN.test(o.withinGrid3State)) {
    fail('custom geometry requires geometry.withinGrid3State as a two-letter uppercase GRID3 state code');
    return undefined;
  }
  return { kind: 'custom', withinGrid3State: o.withinGrid3State, geojson: geojson as PolygonalGeoJson };
}

/** Reads a departments file. `geometry.file` paths are relative to the file's directory. */
export function loadDepartmentsFile(path: string): DepartmentDefinition[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new DepartmentConfigError([`cannot read departments file ${path}: ${(err as Error).message}`]);
  }
  const dir = dirname(resolve(path));
  return parseDepartments(raw, {
    readGeometryFile: (file) => JSON.parse(readFileSync(resolve(dir, file), 'utf8')),
  });
}
