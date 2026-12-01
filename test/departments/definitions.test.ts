import { describe, expect, it } from 'vitest';
import { DepartmentConfigError, parseDepartments } from '../../src/departments/definitions.js';
import { squareGeoJson, testDefinitionInput } from '../helpers/context.js';

function problems(raw: unknown, opts?: Parameters<typeof parseDepartments>[1]): string[] {
  try {
    parseDepartments(raw, opts);
  } catch (err) {
    expect(err).toBeInstanceOf(DepartmentConfigError);
    return (err as DepartmentConfigError).problems;
  }
  throw new Error('expected a DepartmentConfigError');
}

describe('parseDepartments', () => {
  it('parses a definition, trimming the Core URL', () => {
    const [d] = parseDepartments([
      testDefinitionInput({ coreBaseUrl: 'https://core.example.org/', maxMarginM: 0 }),
    ]);
    expect(d).toMatchObject({
      id: 'test-dept',
      coreBaseUrl: 'https://core.example.org',
      apiKeyEnv: 'TEST_DEPT_API_KEY',
      apiKeyExpiresOn: '2028-01-01',
      callTypeName: 'Public SOS',
      priorityId: 3,
      maxMarginM: 0,
      alertWebhookEnv: undefined,
      geometry: { kind: 'custom', withinGrid3State: 'LA', geojson: squareGeoJson(6.0, 4.5) },
    });
  });

  it('lists every problem at once', () => {
    expect(
      problems([
        testDefinitionInput({ id: 'Bad Id', coreBaseUrl: 'ftp://x', priorityId: '3' }),
        testDefinitionInput({ apiKeyEnv: 'lower', apiKeyExpiresOn: '2028-13-01', maxMarginM: -1 }),
        testDefinitionInput({ geometry: { geojson: { type: 'Point', coordinates: [1, 2] } } }),
      ]),
    ).toEqual([
      'department "Bad Id": id must be 2 to 40 characters of a-z, 0-9 or "-", starting with a letter',
      'department "Bad Id": coreBaseUrl must be an http(s) URL',
      'department "Bad Id": priorityId must be an integer',
      'department "test-dept": apiKeyEnv must name an environment variable (A-Z, 0-9 and "_", starting with a letter)',
      'department "test-dept": apiKeyExpiresOn is not a real date',
      'department "test-dept": maxMarginM must be an integer >= 0',
      'department "test-dept": id is used twice',
      'department "test-dept": geometry must be a GeoJSON Polygon or MultiPolygon',
    ]);
  });

  it('needs at least one definition', () => {
    expect(problems([])).toEqual(['expected a non-empty array of department definitions']);
  });

  it('refuses coordinates out of range', () => {
    const outOfRange = {
      type: 'Polygon',
      coordinates: [
        [
          [181, 0],
          [182, 0],
          [182, 1],
          [181, 0],
        ],
      ],
    };
    expect(problems([testDefinitionInput({ geometry: { geojson: outOfRange } })])).toEqual([
      'department "test-dept": geometry Polygon coordinates must be rings of [longitude, latitude] positions in range',
    ]);
  });

  it('reads geometry from a file, unwrapping a one-feature collection', () => {
    const fc = {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: {}, geometry: squareGeoJson(1, 2) }],
    };
    const [d] = parseDepartments(
      [testDefinitionInput({ geometry: { file: 'x/area.geojson', withinGrid3State: 'LA' } })],
      {
        readGeometryFile: (f) => {
          expect(f).toBe('x/area.geojson');
          return fc;
        },
      },
    );
    expect(d!.geometry).toEqual({
      kind: 'custom',
      withinGrid3State: 'LA',
      geojson: squareGeoJson(1, 2),
    });
  });

  it('requires a claimed GRID3 state for custom coverage', () => {
    expect(problems([testDefinitionInput({ geometry: { geojson: squareGeoJson(6, 4.5) } })])).toEqual([
      'department "test-dept": custom geometry requires geometry.withinGrid3State as a two-letter uppercase GRID3 state code',
    ]);
  });

  it('rejects a state reference combined with a custom file', () => {
    expect(problems([testDefinitionInput({ geometry: { grid3State: 'BY', file: 'area.geojson' } })])).toEqual(
      ['department "test-dept": geometry.grid3State cannot be combined with custom geometry fields'],
    );
  });

  it('reports an unreadable geometry file', () => {
    expect(
      problems([testDefinitionInput({ geometry: { file: 'missing.geojson' } })], {
        readGeometryFile: () => {
          throw new Error('ENOENT');
        },
      }),
    ).toEqual(['department "test-dept": cannot read geometry file missing.geojson: ENOENT']);
  });
});
