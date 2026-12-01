import { Type } from '@sinclair/typebox';
import type { PublicApp } from '../app.js';
import type { AppContext } from '../context.js';
import { createCoverageSource } from '../departments/coverage.js';

/** Five minutes at a shared cache; after that a revalidation is a 304 with no body. */
export const COVERAGE_CACHE_CONTROL = 'public, max-age=300';

const ErrorResponse = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    retryAfterSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
  }),
});

const Position = Type.Array(Type.Number(), {
  minItems: 2,
  maxItems: 2,
  description: '[longitude, latitude] in degrees (WGS 84).',
});

const CoverageResponse = Type.Object({
  version: Type.String({ description: 'Content hash. Also the ETag, in quotes.' }),
  generatedAt: Type.String({
    format: 'date-time',
    description: 'When the relay built this bundle. Not part of the version.',
  }),
  fallbackPhone: Type.String({ description: 'The number to offer outside every covered area.' }),
  departments: Type.Array(
    Type.Object({
      id: Type.String(),
      displayName: Type.String(),
      emergencyPhone: Type.String(),
      geometry: Type.Object(
        {
          type: Type.Unsafe<'MultiPolygon'>({ type: 'string', enum: ['MultiPolygon'] }),
          coordinates: Type.Array(Type.Array(Type.Array(Position))),
        },
        { description: 'GeoJSON MultiPolygon, simplified to about 150 m.' },
      ),
    }),
    { description: 'Active departments only, ordered by id.' },
  ),
});

/** RFC 9110 §13.1.2: If-None-Match compares weakly, and `*` matches any current representation. */
function matches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (ifNoneMatch === undefined) return false;
  return ifNoneMatch
    .split(',')
    .map((tag) => tag.trim())
    .some((tag) => tag === '*' || tag.replace(/^W\//, '') === etag);
}

/** PRD §18.5. No auth: the app checks coverage itself, so no location leaves the phone for it. */
export async function coverageRoutes(app: PublicApp, ctx: AppContext): Promise<void> {
  const current = createCoverageSource(ctx);

  app.get(
    '/v1/coverage',
    {
      schema: {
        operationId: 'getCoverage',
        summary: 'The areas where an SOS can be taken, for the app to check on the phone.',
        headers: Type.Object({
          'if-none-match': Type.Optional(
            Type.String({ description: 'The ETag of the bundle the app holds.' }),
          ),
        }),
        response: {
          200: CoverageResponse,
          304: Type.Null({ description: 'The bundle named by If-None-Match is current. No body.' }),
          429: ErrorResponse,
        },
      },
    },
    async (req, reply) => {
      const bundle = await current();
      const etag = `"${bundle.version}"`;
      reply.header('ETag', etag).header('Cache-Control', COVERAGE_CACHE_CONTROL);
      if (matches(req.headers['if-none-match'], etag)) return reply.code(304).send(null);
      return bundle;
    },
  );
}
