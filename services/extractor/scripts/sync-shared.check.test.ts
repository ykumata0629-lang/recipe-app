import { spawnSync } from 'child_process';
import path from 'path';

describe('sync-shared --check', () => {
  it('reports the committed copy is current and does not sync first', () => {
    const script = path.resolve(process.cwd(), 'services/extractor/scripts/sync-shared.cjs');
    const result = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('shared-generated matches src/shared');
  });
});
