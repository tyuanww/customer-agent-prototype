import { httpsOrigin } from './product-https-origin.ts';
import { SOP_CANDIDATE_CONTRACT_SET_ID } from '@customer-agent/contracts/sop-candidates';
import { SOP_RESOURCE_CONTRACT, SOP_UNIFIED_CONTRACT } from '../shared/sop-unified';
import { readFileSync, lstatSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { syntheticDesktopOrigins, syntheticLoopbackService } from '@customer-agent/unified-contracts/runtime-ports';

/**
 * Packaged builds trust only validated files in userData, never environment overrides.
 * Only an explicit offline profile selects S0. A bundled offline profile may initialize
 * a missing file, but must never replace an existing or invalid one.
 */
export const SYNTHETIC_STACK_PROFILE_FILE = 'synthetic-stack.json';
export const BUNDLED_OFFLINE_PROFILE_FILE = 'synthetic-offline.json';
const MODE = 'synthetic-local';
const REMOTE_MODE = 'product-remote';
const OFFLINE_MODE = 'synthetic-offline';
export const SYNTHETIC_OFFLINE_PROFILE_JSON = '{"mode":"synthetic-offline"}';
const MAX_BYTES = 4_096;
const MISSING_PROFILE_ERROR =
  'Packaged desktop requires synthetic-stack.json under userData';
const INVALID_PROFILE_ERROR =
  'Packaged desktop requires a valid synthetic-stack.json under userData';
const UNREADABLE_PROFILE_ERROR =
  'Packaged desktop could not read synthetic-stack.json under userData';

export type PackagedProductProfile = Readonly<{
  mode: typeof MODE | typeof REMOTE_MODE;
  apiOrigin: string;
  identityOrigin: string;
  contentIntake?: 'faq-v2';
  loginMode?: 'account';
  sopQuery?: 'menokin-sop-query-v1' | 'menokin-sop-unified-v11' | 'menokin-sop-unified-v12';
  sopContractSet?: typeof SOP_UNIFIED_CONTRACT | typeof SOP_RESOURCE_CONTRACT;
  sopCandidateContractSet?: typeof SOP_CANDIDATE_CONTRACT_SET_ID;
}>;

type SopOptions = Pick<PackagedProductProfile, 'sopQuery' | 'sopContractSet' | 'sopCandidateContractSet'>;

function parseSopOptions(
  query: unknown, contractSet: unknown, candidateContractSet: unknown,
  mode: 'remote-https' | 'synthetic-faq' | 'none',
): SopOptions | null {
  if (query === undefined) return contractSet === undefined && candidateContractSet === undefined ? {} : null;
  if (query === 'menokin-sop-unified-v12' && contractSet === SOP_RESOURCE_CONTRACT) {
    if (mode === 'remote-https' && candidateContractSet === undefined) {
      return { sopQuery: query, sopContractSet: contractSet };
    }
    if (mode === 'synthetic-faq'
      && (candidateContractSet === undefined || candidateContractSet === SOP_CANDIDATE_CONTRACT_SET_ID)) {
      return { sopQuery: query, sopContractSet: contractSet,
        ...(candidateContractSet !== undefined ? { sopCandidateContractSet: candidateContractSet } : {}) };
    }
  }
  if (mode !== 'synthetic-faq' || candidateContractSet !== undefined) return null;
  if (query === 'menokin-sop-query-v1' && contractSet === undefined) return { sopQuery: query };
  if (query === 'menokin-sop-unified-v11' && contractSet === SOP_UNIFIED_CONTRACT) {
    return { sopQuery: query, sopContractSet: contractSet };
  }
  return null;
}

export function projectIntakeShellLine(
  profile: PackagedProductProfile | Pick<PackagedProductProfile, 'contentIntake'> | null | undefined,
): { readonly profileMode: typeof MODE; readonly contentIntake: 'faq-v2' } | null {
  if (!profile || profile.contentIntake !== 'faq-v2') return null;
  if (!('apiOrigin' in profile) || !('identityOrigin' in profile)) return null;
  if (!syntheticDesktopOrigins(profile.apiOrigin, profile.identityOrigin)) return null;
  return Object.freeze({ profileMode: MODE, contentIntake: 'faq-v2' });
}

export type PackagedProfileErrorKind = 'missing' | 'invalid' | 'unreadable';

/** Fail-closed startup error. Carries only a kind — never the file path. */
export class PackagedProfileError extends Error {
  readonly kind: PackagedProfileErrorKind;

  constructor(kind: PackagedProfileErrorKind) {
    super(kind === 'missing'
      ? MISSING_PROFILE_ERROR
      : kind === 'invalid' ? INVALID_PROFILE_ERROR : UNREADABLE_PROFILE_ERROR);
    this.name = 'PackagedProfileError';
    this.kind = kind;
  }
}

function remoteOrigins(api: unknown, identity: unknown) {
  const apiOrigin = httpsOrigin(api);
  const identityOrigin = httpsOrigin(identity);
  if (!apiOrigin || !identityOrigin || apiOrigin === identityOrigin) return undefined;
  return { apiOrigin, identityOrigin };
}

function profileRecord(contents: string): Record<string, unknown> | null {
  let value: unknown;
  try { value = JSON.parse(contents); } catch { return null; }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function isOffline(record: Record<string, unknown>): boolean {
  return record.mode === OFFLINE_MODE && Object.keys(record).length === 1;
}

function readProfileFile(file: string): string {
  try {
    const stats = lstatSync(file);
    if (!stats.isFile() || !stats.size || stats.size > MAX_BYTES) throw new PackagedProfileError('invalid');
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error instanceof PackagedProfileError) throw error;
    throw new PackagedProfileError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable');
  }
}

/** Only an explicit offline profile selects S0. Never pass file paths to the startup notice. */
export function readPackagedProductProfile(userDataDirectory: string): PackagedProductProfile | undefined {
  const record = profileRecord(readProfileFile(path.join(userDataDirectory, SYNTHETIC_STACK_PROFILE_FILE)));
  if (!record) throw new PackagedProfileError('invalid');
  if (isOffline(record)) return undefined;
  const { mode, loginMode, contentIntake, apiOrigin, identityOrigin } = record;
  if (mode !== MODE && mode !== REMOTE_MODE) throw new PackagedProfileError('invalid');
  const local = mode === MODE;
  const origins = local ? syntheticDesktopOrigins(apiOrigin, identityOrigin) : remoteOrigins(apiOrigin, identityOrigin);
  if (!origins || (loginMode !== undefined && (loginMode !== 'account' || !local))
    || (contentIntake !== undefined && contentIntake !== 'faq-v2')) throw new PackagedProfileError('invalid');
  const sop = parseSopOptions(record.sopQuery, record.sopContractSet, record.sopCandidateContractSet,
    !local ? 'remote-https' : contentIntake ? 'synthetic-faq' : 'none');
  if (!sop) throw new PackagedProfileError('invalid');
  return Object.freeze({ mode, ...origins, ...sop, ...(loginMode && { loginMode }),
    ...(local && contentIntake && { contentIntake }) });
}

export function bundledOfflineProfilePath(resourcesPath: string): string {
  return path.join(resourcesPath, BUNDLED_OFFLINE_PROFILE_FILE);
}

export function isExactOfflineProfileContents(contents: string): boolean {
  const record = profileRecord(contents);
  return record !== null && isOffline(record);
}

export type OfflineSeedResult = 'seeded' | 'present' | 'skipped';

/**
 * Copy the bundled offline document into userData only when no profile exists.
 * Never overwrites synthetic-local or an invalid file the operator already has.
 */
export function seedPackagedOfflineProfile(options: {
  userDataDirectory: string;
  bundledOfflinePath: string | undefined;
}): OfflineSeedResult {
  const destination = path.join(options.userDataDirectory, SYNTHETIC_STACK_PROFILE_FILE);
  try {
    lstatSync(destination);
    return 'present';
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') return 'skipped';
  }
  if (!options.bundledOfflinePath) return 'skipped';
  let bundled: string;
  try {
    bundled = readFileSync(options.bundledOfflinePath, 'utf8');
  } catch {
    return 'skipped';
  }
  if (!isExactOfflineProfileContents(bundled)) return 'skipped';
  try {
    writeFileSync(destination, SYNTHETIC_OFFLINE_PROFILE_JSON, { flag: 'wx' });
    return 'seeded';
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'EEXIST' ? 'present' : 'skipped';
  }
}

export function resolveProductProfile(
  packaged: boolean,
  userDataDirectory: string,
  environment: NodeJS.ProcessEnv,
  bundledOfflinePath?: string,
): PackagedProductProfile | undefined {
  if (packaged) {
    seedPackagedOfflineProfile({ userDataDirectory, bundledOfflinePath });
    return readPackagedProductProfile(userDataDirectory);
  }
  return developmentProductProfile(environment);
}

/** Origin overrides are development-only. Even one configured origin rules out offline fallback. */
export function developmentProductProfile(environment: NodeJS.ProcessEnv): PackagedProductProfile | undefined {
  const apiOrigin = environment.CUSTOMER_AGENT_DESKTOP_API_ORIGIN;
  const identityOrigin = environment.CUSTOMER_AGENT_DESKTOP_IDENTITY_ORIGIN;
  const contentIntake = environment.CUSTOMER_AGENT_DESKTOP_CONTENT_INTAKE;
  const local = syntheticDesktopOrigins(apiOrigin, identityOrigin);
  const remote = local ? undefined : remoteOrigins(apiOrigin, identityOrigin);
  const loginMode = environment.CUSTOMER_AGENT_DESKTOP_LOGIN_MODE;
  if (loginMode !== undefined && (loginMode !== 'account' || !local)) throw new Error('Invalid local login mode');
  if (contentIntake !== undefined && (contentIntake !== 'faq-v2' || !local)) {
    throw new Error('FAQ intake requires explicit loopback synthetic origins');
  }
  const sop = parseSopOptions(environment.CUSTOMER_AGENT_DESKTOP_SOP_QUERY,
    environment.CUSTOMER_AGENT_DESKTOP_SOP_CONTRACT_SET, environment.CUSTOMER_AGENT_DESKTOP_SOP_CANDIDATE_CONTRACT_SET,
    contentIntake === 'faq-v2' ? 'synthetic-faq' : remote ? 'remote-https' : 'none');
  if (!sop) throw new Error('Invalid SOP query or contract set for the desktop profile');
  if (apiOrigin === undefined && identityOrigin === undefined) return undefined;
  if (remote) return Object.freeze({ mode: REMOTE_MODE, ...remote, ...sop });
  if (!local) {
    const api = httpsOrigin(apiOrigin);
    const identity = httpsOrigin(identityOrigin);
    const localApi = syntheticLoopbackService(apiOrigin);
    const localIdentity = syntheticLoopbackService(identityOrigin);
    if (api && localIdentity) return Object.freeze({ mode: REMOTE_MODE, apiOrigin: api, identityOrigin: localIdentity.origin });
    if (localApi && identity) return Object.freeze({ mode: MODE, apiOrigin: localApi.origin, identityOrigin: identity });
    throw new Error('Desktop requires non-production loopback or distinct HTTPS origins');
  }
  return Object.freeze({ mode: MODE, ...local, ...sop,
    ...(loginMode && { loginMode }),
    ...(contentIntake === 'faq-v2' ? { contentIntake } : {}) });
}
