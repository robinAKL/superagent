/**
 * T-10: real WorkerLink → HTTP /room-documents/group-wait|group-discuss → PG.
 * Vitest spawns `t10-workerlink-run.ts` via tsx (apps/link path has a space; Vite cannot import it).
 *
 *   $env:DATABASE_URL='postgres://postgres@localhost:5433/<db>'
 *   npx vitest run test/groups-link-t10-v2.test.ts
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const url = process.env.DATABASE_URL;
const here = dirname(fileURLToPath(import.meta.url));

(url ? describe : describe.skip)('T-10 WorkerLink↔HTTP↔PG group discuss', () => {
  it('two seats × two rounds via real WorkerLink + bridge seat binding', () => {
    const runner = join(here, 't10-workerlink-run.ts');
    const tsxCli = join(here, '..', '..', '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const r = spawnSync(
      process.execPath,
      [tsxCli, runner],
      {
        cwd: join(here, '..'),
        env: { ...process.env, DATABASE_URL: url },
        encoding: 'utf8',
        timeout: 180_000,
        windowsHide: true,
      },
    );
    if (r.stdout) console.log(r.stdout);
    if (r.stderr) console.error(r.stderr);
    expect(r.status, `runner exit ${r.status}\n${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout ?? '').toContain('T10_OK');
    expect(r.stdout ?? '').toMatch(/conclusion=conclusion/);
    expect(r.stdout ?? '').toMatch(/bridge 403/);
  }, 200_000);
});
