type PackagingState = 'opened' | 'sealed';

const packagingTerm = /[拆开]封/u;
const multiplePackagingMentions = /[拆开]封[\s\S]*[拆开]封/u;
const quotedText = /["'“”‘’「」『』《》]/u;
const productSubject = /^(?:我(?:的)?)?(?:(?:这[个件瓶盒]|该)?(?:商品|产品)|这[个件瓶盒])?\s*/u;
const packagingStatement = /^(?:(?<opened>已(?:经)?[拆开]封了?|[拆开]封了)|(?:尚未|还未|还没(?:有)?|没(?:有)?|未)[拆开]封)/u;
const afterSaleRequest = /^(?:的?(?:商品|产品)\s*)?(?:(?:还)?(?:能不能|能否|能|可以)|是否(?:能|可以)|要|想|要求|怎么|如何)?(?:申请)?(?:退换货|退货退款|退款|退货|换货|退)(?:吗|么|呢)?$/u;
const afterSaleFollowUp = /(?:该|要)?(?:怎么|如何)(?:办理?|处理|操作)(?=[吗么呢]?$)/u;
const multipleProducts = /(?:另(?:一)?|还有一)[件个瓶盒]|其[他它](?:商品|产品)/u;
const uncertainLead = /如果|假如|假设|假定|要是|倘若|比如|例如|不确定|不知道|没确认|不清楚|无法确认/u;
const uncertainContinuation = /[,。.!;\n]\s*(?:但是?|不过)?\s*(?:还是|或者|或是|也可能|可能(?:还|尚)?没(?:有)?(?:[拆开]封|[拆打]开)|只是猜测|(?:是)?真的[吗么]|(?:还)?不确定|尚未确认|无法确认)/u;

export function questionPackagingState(text: string): PackagingState | 'unknown' {
  if (!packagingTerm.test(text)) return 'unknown';
  const question = text.normalize('NFKC').trim();
  if (quotedText.test(question) || multiplePackagingMentions.test(question)
    || multipleProducts.test(question) || uncertainContinuation.test(question)) {
    return 'unknown';
  }
  const clauses = question.split(/([,。.!?;\n])/u);
  const index = clauses.findIndex(clause => packagingTerm.test(clause));
  if (index < 0 || uncertainLead.test(clauses.slice(0, index).join(''))) return 'unknown';
  const clause = clauses[index].trim().replace(/^请问\s*:?\s*/u, '');
  const statement = clause.replace(productSubject, '');
  const match = packagingStatement.exec(statement);
  if (!match) return 'unknown';
  const tail = statement.slice(match[0].length).trim();
  if (tail ? !afterSaleRequest.test(tail.replace(afterSaleFollowUp, '')) : clauses[index + 1] === '?') return 'unknown';
  // Without an explicit subject or 已, a bare “拆封了还能退吗” can ask about a future choice.
  if (tail && statement === clause && /^[拆开]封了/u.test(statement)) return 'unknown';
  return match.groups?.opened ? 'opened' : 'sealed';
}

const explicitRequirement = /^(?:本条(?:话术)?|本话术)?\s*(?:仅限|[仅只]适用(?:于)?)\s*((?:未|已(?:经)?)[拆开]封)(?:的)?(?:商品|产品)$/u;
const noteCondition = /^((?:未|已(?:经)?)[拆开]封)(?:的)?(?:商品|产品)$/u;
const examplesOrExceptions = /例如|比如|示例|举例|例外|除非|\bexample\b/iu;
const unrestrictedScope = /(?:无论|不论|不分|不限)[^。.!?;\n]{0,8}(?:封|包装)|(?:两种(?:情况|情形|状态)|两者)(?:均|都)(?:可|适用)/u;
const qualifiesPackaging = /并非|并不|不要求|不限制|不需要|无需|无须|不必|也可|也能|同样/u;
const packagingMentions = /(?:(尚未|还未|还没(?:有)?|没(?:有)?|未)|(已(?:经)?))?[拆开]封(了)?/gu;

function conditionState(condition: string | undefined): PackagingState | undefined {
  if (!condition) return undefined;
  return condition.startsWith('未') ? 'sealed' : 'opened';
}

function permitsLiteralRestriction(text: string): boolean {
  return !quotedText.test(text) && !examplesOrExceptions.test(text) && !unrestrictedScope.test(text);
}

export function conflictsWithPackaging(
  question: PackagingState,
  entry: { applicabilityNote: string; answerText: string },
): boolean {
  if (!packagingTerm.test(entry.applicabilityNote) && !packagingTerm.test(entry.answerText)) return false;
  const note = entry.applicabilityNote.normalize('NFKC').trim()
    .replace(/^适用(?:范围|条件):\s*/u, '').replace(/[。.]$/u, '').trim();
  const noteState = conditionState(explicitRequirement.exec(note)?.[1] ?? noteCondition.exec(note)?.[1]);
  if (noteState === question) return false;
  if (!noteState && packagingTerm.test(note)) return false;

  const answer = entry.answerText.normalize('NFKC').trim();
  if (!permitsLiteralRestriction(note) || !permitsLiteralRestriction(answer)) return false;
  if (noteState) {
    const mentions = [...answer.matchAll(packagingMentions)];
    if (mentions.length > 0 && qualifiesPackaging.test(answer)) return false;
    return mentions.every(([, sealed, opened, completed]) =>
      sealed ? noteState === 'sealed' : Boolean(opened || completed) && noteState === 'opened');
  }

  if (multiplePackagingMentions.test(answer)) return false;
  const clause = /(?:^|[。.!?;])([^。.!?;]*[拆开]封[^。.!?;]*)(?=[。.!;]|$)/u.exec(answer);
  if (!clause) return false;
  const required = conditionState(explicitRequirement.exec(clause[1].trim())?.[1]);
  return required !== undefined && question !== required;
}
