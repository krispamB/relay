/**
 * The departments the relay serves, each with its definition and its own Core client.
 * sos-relay-PRD.md §18.2, §18.6. Built once at boot from the synced definitions (main.ts); built
 * with fake Core clients in tests.
 */
import type { CoreClient } from '../core/types.js';
import type { DepartmentDefinition } from './definitions.js';
import type { ResolvedDepartment } from './sync.js';

export interface Department {
  readonly id: string;
  readonly definition: DepartmentDefinition;
  /** The Core client for this department's base URL and key. */
  readonly core: CoreClient;
}

export class DepartmentRegistry {
  private readonly byId: Map<string, Department>;

  constructor(departments: Department[]) {
    this.byId = new Map(departments.map((d) => [d.id, d]));
    if (this.byId.size !== departments.length) throw new Error('department ids must be unique');
  }

  get all(): readonly Department[] {
    return [...this.byId.values()];
  }

  get(id: string): Department | undefined {
    return this.byId.get(id);
  }
}

/** Builds the registry, giving each department a Core client made from its base URL and key. */
export function createDepartmentRegistry(
  resolved: ResolvedDepartment[],
  makeCore: (cfg: { apiBase: string; apiKey: string }, definition: DepartmentDefinition) => CoreClient,
): DepartmentRegistry {
  return new DepartmentRegistry(
    resolved.map(({ definition, apiKey }) => ({
      id: definition.id,
      definition,
      core: makeCore({ apiBase: definition.coreBaseUrl, apiKey }, definition),
    })),
  );
}

export class SingleDepartmentError extends Error {
  constructor(count: number) {
    super(`this version serves exactly one department; ${count} are defined`);
    this.name = 'SingleDepartmentError';
  }
}

/**
 * THE single-department assumption. Every caller of this function still behaves as if the relay
 * served one department: the real intake, delivery, the Core jobs, the admin pause / resume and
 * health. Later slices replace each caller with the department it really means: the submission's
 * department_id (#11), routing by location (#9), per-department jobs (#16), and
 * /admin/v1/departments/:id (#15). When no caller is left, delete this function.
 */
export function soleDepartment(ctx: { departments: DepartmentRegistry }): Department {
  const all = ctx.departments.all;
  if (all.length !== 1) throw new SingleDepartmentError(all.length);
  return all[0]!;
}
