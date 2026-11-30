import { CSV_TEMPLATE_VERSION, TEMPLATE_VERSION } from '@customer-agent/content-intake';
import type { FaqAiScope } from '../../runtime-config/faq-ai.js';
import type { Source } from '../authority.js';
import { sourceInputFormat } from '../input-format.js';
import { IntakeRejection } from '../transaction.js';

export function isFaqAiSource(source: Source, binding?: FaqAiScope): boolean {
  const { scope } = source;
  return scope.domain === 'product' && (!binding || (
    scope.tenantId === binding.tenantId && scope.appId === binding.appId && scope.sourceId === binding.sourceId
  ));
}

export function isActiveFaqAiSource(source: Source, binding: FaqAiScope): boolean {
  if (!isFaqAiSource(source, binding) || source.mode !== 'v2-preview') return false;
  try {
    const { templateVersion } = sourceInputFormat(source).context;
    return templateVersion === CSV_TEMPLATE_VERSION || templateVersion === TEMPLATE_VERSION;
  } catch (error) {
    if (error instanceof IntakeRejection && (error.reason === 'SOURCE_FORMAT_MISMATCH' || error.reason === 'UPGRADE_REQUIRED')) return false;
    throw error;
  }
}
