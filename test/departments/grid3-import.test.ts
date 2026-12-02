import { execFileSync } from 'node:child_process';
import { it } from 'vitest';

it('reproduces the committed GRID3 reference layer byte for byte', () => {
  execFileSync(process.execPath, ['--import', 'tsx', 'scripts/import-grid3.ts', '--check']);
});
