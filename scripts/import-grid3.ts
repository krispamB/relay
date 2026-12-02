import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  GRID3_STATE_CODE_PATTERN,
  type PolygonalGeoJson,
  polygonalProblem,
} from '../src/departments/definitions.js';

const source = new URL('../data/grid3/nga_state_boundaries_v2.geojson', import.meta.url);
const target = new URL('../data/grid3/states.json', import.meta.url);
const datasetVersion = 'NGA_State_Boundaries_V2';
// Pinned from data/grid3/SOURCE.md. A changed download must be reviewed before importing.
const expectedSha256 = '97cece7f6304c0962f3c66d3d2f43cd8cbe8c0804d980c6e5bef6d0f5c8025ca';

function roundRing(ring: number[][]): number[][] {
  const points: number[][] = [];
  for (const [lon, lat] of ring) {
    const point = [Number(lon!.toFixed(6)), Number(lat!.toFixed(6))];
    const previous = points.at(-1);
    if (previous?.[0] !== point[0] || previous?.[1] !== point[1]) points.push(point);
  }
  const first = points[0];
  const last = points.at(-1);
  if (first && (first[0] !== last?.[0] || first[1] !== last?.[1])) points.push(first);
  if (points.length < 4) throw new Error('GRID3 ring collapsed after rounding');
  return points;
}

function roundGeometry(geometry: PolygonalGeoJson): PolygonalGeoJson {
  if (geometry.type === 'Polygon') {
    return { type: geometry.type, coordinates: geometry.coordinates.map(roundRing) };
  }
  return { type: geometry.type, coordinates: geometry.coordinates.map((polygon) => polygon.map(roundRing)) };
}

const input = readFileSync(source);
const sourceSha256 = createHash('sha256').update(input).digest('hex');
if (sourceSha256 !== expectedSha256) throw new Error('GRID3 source SHA-256 does not match SOURCE.md');

// The checksum pins the upstream schema and CRS. Check the fields used in the output before writing.
const { features } = JSON.parse(input.toString('utf8')) as {
  features: { properties: { statecode: string; statename: string }; geometry: PolygonalGeoJson }[];
};
const states = features.map(({ properties, geometry }) => {
  const { statecode: code, statename: name } = properties;
  if (!GRID3_STATE_CODE_PATTERN.test(code) || !name.trim())
    throw new Error('Invalid GRID3 state code or name');
  const problem = polygonalProblem(geometry);
  if (problem) throw new Error(`GRID3 state ${code}: ${problem}`);
  return { code, name, geometry: roundGeometry(geometry) };
});
if (states.length !== 37 || new Set(states.map((state) => state.code)).size !== 37) {
  throw new Error('Expected 37 distinct GRID3 state codes');
}
states.sort((a, b) => (a.code < b.code ? -1 : 1));

// One compact record per line keeps the file small and makes updates diff by state.
const output = `{
  "datasetVersion": ${JSON.stringify(datasetVersion)},
  "sourceSha256": ${JSON.stringify(sourceSha256)},
  "states": [
${states.map((state) => `    ${JSON.stringify(state)}`).join(',\n')}
  ]
}
`;

if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== output) {
    throw new Error('GRID3 reference layer differs from the import; run npm run grid3:import');
  }
} else {
  writeFileSync(target, output);
}
