import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const manifest = JSON.parse(readFileSync(
  path.join(projectRoot, 'packages/database/migrations/manifest.generated.json'),
  'utf8',
)) as {
  migrations: Array<{ position: number; id: string; file: string; sha256: string }>;
};

const sources = [
  {
    position: 82,
    id: '0082_access_evaluator',
    source: 'packages/database/overlays/0082_access_evaluator.sql',
    sha256: '5db1a1883a053c384d7d9eaad1f4784a0ca426ca0cb32269d987a298292c9df0',
  },
  {
    position: 83,
    id: '0083_sop_pipeline_projection',
    source: 'packages/database/overlays/0083_sop_pipeline_projection.sql',
    sha256: '79e81732e716558e286f31fd8efcd3fa8737666324e8aed78e9df73be5f525e2',
  },
] as const;

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

describe('verified product migration sources', () => {
  it('preserves all 84 historical descriptors and migration bytes', () => {
    expect(sha256(JSON.stringify(manifest.migrations.slice(0, 84))))
      .toBe('94ade2a97a3446d461d4055e3bd340b0f80e94ff8fd0ac8855c7e85c45f6a28c');
    for (const entry of manifest.migrations.slice(0, 84)) {
      expect(sha256(readFileSync(path.join(projectRoot, 'packages/database/migrations', entry.file), 'utf8')))
        .toBe(entry.sha256);
    }
  });

  it('preserves every pre-resource SQL byte and descriptor', () => {
    expect(sha256(JSON.stringify(manifest.migrations.slice(0, 87))))
      .toBe('3d48f9989552918848421d2e2650d8da0bea80515cc728cdb790afcae4a1e8ae');
    for (const entry of manifest.migrations.slice(0, 87)) {
      expect(sha256(readFileSync(path.join(projectRoot, 'packages/database/migrations', entry.file), 'utf8'))).toBe(entry.sha256);
    }
  });

  it.each(sources)('preserves $id source bytes inside the generated migration', ({ position, id, source, sha256: sourceSha }) => {
    const sourceSql = readFileSync(path.join(projectRoot, source), 'utf8');
    const entry = manifest.migrations[position - 1];
    expect(entry).toMatchObject({ position, id, file: `${id}.sql` });
    expect(sha256(sourceSql)).toBe(sourceSha);

    const migrationSql = readFileSync(
      path.join(projectRoot, 'packages/database/migrations', `${id}.sql`),
      'utf8',
    );
    expect(migrationSql).toContain(sourceSql);
    expect(sha256(migrationSql)).toBe(entry?.sha256);
  });

  it('keeps the exact ordered SOP product tail', () => {
    expect(manifest.migrations.slice(81).map(({ position, id }) => ({ position, id }))).toEqual([
      { position: 82, id: '0082_access_evaluator' },
      { position: 83, id: '0083_sop_pipeline_projection' },
      { position: 84, id: '0084_sop_unified_storage' },
      { position: 85, id: '0085_sop_unified_lifecycle' },
      { position: 86, id: '0086_sop_unified_query' },
      { position: 87, id: '0087_sop_unified_continuation' },
      { position: 88, id: '0088_sop_resource_lifecycle' },
      { position: 89, id: '0089_seat_display_projection' },
      { position: 90, id: '0090_owner_reviewed_sop_query_facts' },
      { position: 91, id: '0091_sop_entry_stop_batch' },
      { position: 92, id: '0092_production_admin_query_policy' },
    ]);
  });
});
