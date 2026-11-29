import {
  parseSopReleaseProjection,
  type SopReleaseProjection,
} from '@customer-agent/content-intake';
import type { IntakeTransaction } from './transaction.js';

/** Read the publication projection without rebuilding the index. Authorization
 * remains the caller's responsibility; this function only parses release data. */
export async function readSopReleaseProjection(
  client: Pick<IntakeTransaction, 'query'>,
  releaseId: string,
): Promise<SopReleaseProjection | null> {
  const { rows } = await client.query<{ value: unknown }>(
    'SELECT content_intake.read_sop_release_projection($1) AS value',
    [releaseId],
  );
  const value = rows[0]?.value;
  return value === null || value === undefined ? null : parseSopReleaseProjection(value);
}
