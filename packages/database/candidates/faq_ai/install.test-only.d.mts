import type { Client } from 'pg';
import type { Pg15Harness } from '../../src/testkit/index.js';

export function installFaqAiContractForSyntheticPg15(
  client: Client, harness: Pick<Pg15Harness, 'owner' | 'data'>,
): Promise<void>;
