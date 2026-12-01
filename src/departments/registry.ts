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

  constructor(
    departments: Department[],
    readonly referenceLayerHash?: string,
  ) {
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
  referenceLayerHash: string,
): DepartmentRegistry {
  return new DepartmentRegistry(
    resolved.map(({ definition, apiKey }) => ({
      id: definition.id,
      definition,
      core: makeCore({ apiBase: definition.coreBaseUrl, apiKey }, definition),
    })),
    referenceLayerHash,
  );
}

/**
 * Transitional default for the legacy intake, admin endpoints, and Core pollers. These serve the
 * first configured department until the per-department admin and polling work lands (#15, #16).
 */
export function soleDepartment(ctx: { departments: DepartmentRegistry }): Department {
  const department = ctx.departments.all[0];
  if (!department) throw new Error('no departments configured');
  return department;
}
