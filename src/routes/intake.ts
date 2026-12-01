import { Type } from '@sinclair/typebox';
import type { PublicApp } from '../app.js';
import type { AppContext } from '../context.js';
import { anyAvailable } from '../departments/state.js';
import { errors } from '../errors.js';

const ErrorResponse = Type.Object({
  error: Type.Object({
    code: Type.String(),
    message: Type.String(),
    retryAfterSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
  }),
});

const IntakeResponse = Type.Object({
  intakeCode: Type.String(),
  displayName: Type.String(),
  emergencyPhone: Type.String(),
  natures: Type.Array(Type.Object({ id: Type.String(), label: Type.String() })),
  requireVerifiedPhone: Type.Boolean(),
  available: Type.Boolean({ description: 'False while the relay cannot take an SOS for this intake.' }),
  demo: Type.Boolean(),
  required: Type.Object({
    location: Type.Boolean(),
    address: Type.Boolean(),
    name: Type.Boolean(),
  }),
});

/** PRD §7.1. No auth. */
export async function intakeRoutes(app: PublicApp, ctx: AppContext): Promise<void> {
  app.get(
    '/v1/intake/:intakeCode',
    {
      schema: {
        operationId: 'getIntake',
        summary: 'Describe an intake: department, natures, availability and required fields.',
        params: Type.Object({ intakeCode: Type.String() }),
        response: {
          200: IntakeResponse,
          404: ErrorResponse,
          410: ErrorResponse,
          429: ErrorResponse,
        },
      },
    },
    async (req) => {
      const intake = ctx.intakes.get(req.params.intakeCode);
      if (!intake) throw errors.notFound();
      if (!intake.enabled) throw errors.gone();

      // An intake names no department and the caller's location is unknown here (PRD §18.1), so a
      // real intake is available while any department is. POST /v1/sos decides for the actual fix.
      const available = intake.demo || (await anyAvailable(ctx, ctx.clock.now()));
      return {
        intakeCode: intake.code,
        displayName: intake.displayName,
        emergencyPhone: intake.emergencyPhone,
        natures: intake.natures.map((n) => ({ id: n.id, label: n.label })),
        requireVerifiedPhone: false,
        available,
        demo: intake.demo,
        required: { location: !intake.demo, address: false, name: false },
      };
    },
  );
}
