import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { buildBm25Index, characterUnigramBigramTerms, rankBm25, type Bm25Index } from '@customer-agent/retrieval-core';
import { emptyIntakeQueryContext, isIntakeQueryConditionRequest, type IntakeQueryConditionRequest, type IntakeQueryView, type IntakeQueryRow, type IntakeQueryInvalidationEvent, type IntakeSopCandidatesEvent } from '../shared/content-intake-query';
import { SopCandidateSearch, type OpenSopCandidate } from './sop-candidate-search';
import { loadIntakeAccess, loadIntakeVocabulary } from './content-intake-access';
import { ContentIntakeUsage, IntakeUsageError, type IntakeCatalog, type IntakeUsageSession } from './content-intake-usage';
import { conflictsWithPackaging, questionPackagingState } from './faq-packaging-applicability';

type FaqSnapshot = NonNullable<ReturnType<IntakeCatalog['read']>>;
type FaqIndex = Pick<FaqSnapshot, 'releaseId' | 'contextGeneration' | 'scopes'> & {
  digest: string;
  index: Bm25Index;
};
const faqQuestionPhrases = /我想(?:要|问(?:一下)?)?|请问|您好|你好|怎么(?:样|办(?:理)?)?|怎样|如何|是否|能不能|能否|可不可以|可以|更换|替换|更改|修改|办理|商品|产品|问题|的|了|吗|呢|么/gu;
const faqQuestionWords = new Set([
  'a', 'an', 'and', 'are', 'at', 'be', 'can', 'change', 'could', 'do', 'does', 'for', 'from', 'how',
  'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'please', 'replace', 'should', 'the', 'this',
  'to', 'what', 'when', 'where', 'with', 'would', 'you', 'your',
]);
const faqWords = /\p{Script=Han}+|[\p{Script=Latin}\p{Nd}]+(?:[._-][\p{Script=Latin}\p{Nd}]+)*/gu;

function* faqMatchTerms(text: string): Generator<string> {
  // BM25 compacts boundaries for scoring. Evidence must keep them, including
  // where a general phrase such as 怎么更换 was removed.
  const normalized = text.normalize('NFKC').toLowerCase().replace(faqQuestionPhrases, ' ');
  for (const [word] of normalized.matchAll(faqWords)) {
    if (/^\p{Script=Han}/u.test(word)) {
      let previous = '';
      for (const character of word) {
        if (previous) yield previous + character;
        previous = character;
      }
    } else if (!/^.$/u.test(word) && !faqQuestionWords.has(word)) {
      yield word;
    }
  }
}

function hasFaqMatch(text: string, evidence: ReadonlySet<string>): boolean {
  for (const term of faqMatchTerms(text)) {
    if (evidence.has(term)) return true;
  }
  return false;
}

function faqIndexFor(snapshot: FaqSnapshot, cached: FaqIndex | null): FaqIndex {
  // Keep the synchronous work budget independent of the transport budget.
  if (snapshot.faq.length > 5000) throw new IntakeUsageError('LIMIT');
  let indexBytes = 0;
  const inputs = snapshot.faq.map(({ sourceId, entry }) => {
    const questions = entry.questions.filter(q => q.active).map(q => q.text);
    indexBytes += Buffer.byteLength(entry.title + entry.answerText + questions.join('\n'));
    return { sourceId, entryId: entry.businessEntryId,
      question: [entry.title, ...questions].join('\n'), answer: entry.answerText };
  });
  if (indexBytes > 2 * 1024 * 1024) throw new IntakeUsageError('LIMIT');

  // Row order breaks BM25 ties. Hash the ordered inputs with their entry identities
  // so served rows can change within one release without reusing obsolete scores.
  const digest = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
  const { releaseId, contextGeneration, scopes } = snapshot;
  if (cached?.releaseId === releaseId && cached.contextGeneration === contextGeneration
    && cached.digest === digest && isDeepStrictEqual(cached.scopes, scopes)) return cached;

  const index = buildBm25Index(inputs.map(({ question, answer }, i) => ({
    id: String(i).padStart(8, '0'),
    fields: [{ name: 'question', text: question }, { name: 'answer', text: answer }],
  })), characterUnigramBigramTerms);
  return { releaseId, contextGeneration, scopes, digest, index };
}

/** One Query window's context. Discovery is a menu, never a qualification.
 * Every search obtains a fresh complete qualified snapshot. Only the displayed
 * Top 3 keys may copy, and the catalog rechecks server authority before writing. */
export class ContentIntakeQuery {
  private readonly usage: ContentIntakeUsage;
  private readonly sopUsage: ContentIntakeUsage | null;
  private readonly sopCandidates?: SopCandidateSearch;
  private readonly unsubscribe: () => void;
  private generation = 0;
  private discovery: AbortController | null = null;
  private copyRequest: AbortController | null = null;
  private context: IntakeQueryView = emptyIntakeQueryContext();
  private faqMenuError: IntakeUsageError | null = null;
  private shown: { catalog: IntakeCatalog; keys: Set<string>; contextId: string } | null = null;
  private faqIndex: FaqIndex | null = null;
  private menuDeadline = 0;
  private namesDeadline = 0;
  private epoch: number;
  private disposed = false;
  private listeners = new Set<(event: IntakeQueryInvalidationEvent) => void>();
  constructor(private readonly session: IntakeUsageSession, writeClipboard: (text: string) => void,
    sopDiscovery = false,
    candidates?: { publish: (event: IntakeSopCandidatesEvent) => void; open: OpenSopCandidate }) {
    this.epoch = session.view().sessionEpoch;
    this.usage = new ContentIntakeUsage(session, writeClipboard);
    this.sopUsage = sopDiscovery
      ? new ContentIntakeUsage(session, () => { throw new IntakeUsageError('FORBIDDEN'); })
      : null;
    if (candidates) {
      this.sopCandidates = new SopCandidateSearch(session, signal => this.qualifySop(signal), candidates.publish, candidates.open);
    }
    this.usage.subscribe(event => {
      if (event === 'updated') return;
      const affected = this.shown;
      this.copyRequest?.abort(); this.copyRequest = null;
      this.shown = null;
      this.faqIndex = null;
      // A refresh failure is returned to its caller; expiry of an older catalog
      // must not be attributed to a replacement search that has not completed.
      if (affected) for (const listener of this.listeners) listener({ reason: event, contextId: affected.contextId });
    });
    this.unsubscribe = session.subscribe(() => {
      const current = session.view();
      if (!current.signedIn || current.sessionEpoch !== this.epoch) {
        this.epoch = current.sessionEpoch; this.discovery?.abort(); this.discovery = null; this.cancel(); this.context = emptyIntakeQueryContext();
      }
    });
  }
  subscribe(listener: (event: IntakeQueryInvalidationEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  cancel() {
    this.generation++;
    this.sopCandidates?.cancel();
    this.copyRequest?.abort(); this.copyRequest = null;
    this.usage.cancelRefresh(); this.shown = null;
  }
  async access(shopId?: string): Promise<IntakeQueryView> {
    this.cancel();
    this.faqIndex = null;
    const previous = this.context; this.context = emptyIntakeQueryContext();
    this.discovery?.abort();
    const controller = new AbortController(); this.discovery = controller;
    const { signal } = controller;
    const startedAt = Date.now(), started = performance.now();
    const check = () => {
      if (this.disposed || signal.aborted || this.discovery !== controller) throw new IntakeUsageError('STALE');
    };
    try {
      const [faqAccessResult, sopAccessResult] = await Promise.allSettled([
        loadIntakeAccess(this.session, signal),
        this.sopUsage ? loadIntakeAccess(this.session, signal, 'sop') : null,
      ]);
      check();
      const faqAccess = faqAccessResult.status === 'fulfilled' ? faqAccessResult.value : null;
      const sopAccess = sopAccessResult.status === 'fulfilled' ? sopAccessResult.value : null;
      const access = [faqAccess, sopAccess].filter(result => result !== null).filter(result => result.shops.length > 0);
      const shops = [...new Set(access.flatMap(result => result.shops))].sort();
      if (shops.length > 5000) throw new IntakeUsageError('LIMIT');
      const selected = shopId ?? previous.shopId ?? (shops.length === 1 ? shops[0]! : null);
      if (shops.length === 0 || (selected !== null && !shops.includes(selected))) {
        if (faqAccessResult.status === 'rejected') throw faqAccessResult.reason;
        if (sopAccessResult.status === 'rejected') throw sopAccessResult.reason;
        throw new IntakeUsageError('NO_GRANT');
      }

      const validUntil = Math.min(...access.map(result => Date.parse(result.validUntil)));
      this.menuDeadline = started + Math.max(0, validUntil - startedAt);
      const [faqMenuResult, sopMenuResult] = await Promise.allSettled([
        selected !== null && faqAccess?.shops.includes(selected)
          ? loadIntakeVocabulary(this.session, faqAccess, selected, signal) : null,
        selected !== null && sopAccess?.shops.includes(selected)
          ? loadIntakeVocabulary(this.session, sopAccess, selected, signal, 'sop') : null,
      ]);
      check();
      const faqMenu = faqMenuResult.status === 'fulfilled' ? faqMenuResult.value : null;
      const sopMenu = sopMenuResult.status === 'fulfilled' ? sopMenuResult.value : null;
      if (selected !== null && !faqMenu && !sopMenu) {
        if (faqMenuResult.status === 'rejected') throw faqMenuResult.reason;
        if (sopMenuResult.status === 'rejected') throw sopMenuResult.reason;
        throw new IntakeUsageError('NO_GRANT');
      }
      if (Date.now() >= validUntil || performance.now() >= this.menuDeadline) throw new IntakeUsageError('EXPIRED');

      // Directory names are usable only as a complete projection of the shared shop list.
      const names = access.find(result => result.shopNames?.length === shops.length
        && result.shopNamesValidUntil && Date.now() < Date.parse(result.shopNamesValidUntil)
        && (result.shopNamesDeadline ?? 0) > performance.now());
      this.namesDeadline = names?.shopNamesDeadline ?? 0;
      const namesUntil = names?.shopNamesValidUntil;
      const selection = { productIds: [], scenarioIds: [] };
      if (selected !== null && faqMenu) this.usage.select({ shopId: selected, ...selection });
      if (selected !== null && sopMenu) this.sopUsage?.select({ shopId: selected, ...selection });
      const faqFailure: unknown = faqMenuResult.status === 'rejected' ? faqMenuResult.reason
        : faqAccessResult.status === 'rejected' ? faqAccessResult.reason : null;
      this.faqMenuError = faqMenu ? null : faqFailure instanceof IntakeUsageError ? faqFailure
        : new IntakeUsageError(faqFailure ? 'UNAVAILABLE' : 'NO_GRANT');
      this.context = {
        ...emptyIntakeQueryContext(), ...faqMenu, shops, shopId: selected, validUntil: new Date(validUntil).toISOString(),
        shopNames: names?.shopNames ?? [],
        shopNamesValidUntil: namesUntil ? new Date(Math.min(Date.parse(namesUntil), Date.now() + this.namesDeadline - performance.now())).toISOString() : null,
        ...(this.sopUsage ? { workflow: { faqAvailable: faqMenu !== null, filters: sopMenu && { ...sopMenu, ...selection } } } : {}),
      };
      return structuredClone(this.context);
    } finally { if (this.discovery === controller) this.discovery = null; }
  }
  selectConditions(request: IntakeQueryConditionRequest): IntakeQueryView {
    this.cancel();
    const shopId = this.assertMenu();
    if (!isIntakeQueryConditionRequest(request)) throw new IntakeUsageError('FORBIDDEN');
    const sop = 'purpose' in request;
    const workflow = this.context.workflow;
    const menu = sop ? workflow?.filters : this.faqMenuError ? null : this.context;
    if (!menu || request.productIds.some(id => !menu.products.some(option => option.id === id))
      || request.scenarioIds.some(id => !menu.scenarios.some(option => option.id === id))) throw new IntakeUsageError('FORBIDDEN');
    const selection = { productIds: [...request.productIds].sort(), scenarioIds: [...request.scenarioIds].sort() };
    const namesExpired = performance.now() >= this.namesDeadline
      || (this.context.shopNamesValidUntil && Date.now() >= Date.parse(this.context.shopNamesValidUntil));
    if (sop) {
      this.sopUsage?.select({ shopId, ...selection });
      this.context = { ...this.context, workflow: { faqAvailable: workflow?.faqAvailable ?? false, filters: { ...menu, ...selection } } };
    } else {
      this.usage.select({ shopId, ...selection });
      this.context = { ...this.context, ...selection };
    }
    if (namesExpired) this.context = { ...this.context, shopNames: [], shopNamesValidUntil: null };
    return structuredClone(this.context);
  }
  private assertMenu(): string {
    if (this.disposed || this.discovery || !this.context.shopId) throw new IntakeUsageError('FORBIDDEN');
    if (!this.context.validUntil || Date.now() >= Date.parse(this.context.validUntil) || performance.now() >= this.menuDeadline) {
      throw new IntakeUsageError('EXPIRED');
    }
    return this.context.shopId;
  }
  /** Uses this Query owner's selection without sharing its FAQ display handles. */
  async qualifySop(signal: AbortSignal) {
    this.assertMenu();
    const context = this.context;
    const menuDeadline = this.menuDeadline;
    const menuValidUntil = Date.parse(context.validUntil ?? '');
    if (this.sopUsage && !context.workflow?.filters) throw new IntakeUsageError('NO_GRANT');
    const qualification = await (this.sopUsage ?? this.usage).qualify(signal, 'sop');
    const isCurrent = () => !this.disposed && !this.discovery && this.context === context
      && Date.now() < menuValidUntil && performance.now() < menuDeadline && qualification.isCurrent();
    if (!isCurrent()) throw new IntakeUsageError('STALE');
    return { ...qualification, isCurrent, menuDeadline, menuValidUntil };
  }
  async search(queryText: string, contextId: string = randomUUID()): Promise<IntakeQueryRow[]> {
    this.cancel();
    const generation = this.generation;
    try {
      this.assertMenu();
      if (!this.sopUsage || this.context.workflow?.filters) void this.sopCandidates?.discover(queryText, contextId);
      if (this.faqMenuError) throw this.faqMenuError;
      const catalog = await this.usage.refresh();
      if (this.disposed || generation !== this.generation) throw new IntakeUsageError('STALE');
      const snapshot = catalog.read();
      if (!snapshot) throw new IntakeUsageError('EXPIRED');
      // The new catalog now owns the expiry event. Drop the older index if this
      // search is interrupted before publishing its replacement.
      const cached = this.faqIndex;
      this.faqIndex = null;
      const candidate = faqIndexFor(snapshot, cached);
      const evidence = new Set(faqMatchTerms(queryText));
      const hits = evidence.size === 0 ? [] : rankBm25(characterUnigramBigramTerms(queryText), candidate.index,
        { k1: 1.2, b: 0.75, fieldWeights: [{ field: 'question', weight: 3 }, { field: 'answer', weight: 1 }] });
      const packaging = questionPackagingState(queryText);
      const rows: IntakeQueryRow[] = [];
      for (const hit of hits) {
        const { entry, key } = snapshot.faq[Number(hit.id)]!;
        if (!hasFaqMatch(entry.title, evidence)
          && !entry.questions.some(q => q.active && hasFaqMatch(q.text, evidence))
          && !hasFaqMatch(entry.answerText, evidence)) continue;
        if (packaging !== 'unknown' && conflictsWithPackaging(packaging, entry)) continue;
        rows.push({ kind: 'intake', key, rank: (rows.length + 1) as 1 | 2 | 3, title: entry.title,
          answerText: entry.answerText, applicabilityNote: entry.applicabilityNote, riskNote: entry.riskNote,
          releaseId: snapshot.releaseId, validUntil: snapshot.validUntil });
        if (rows.length === 3) break;
      }
      // Yield so already-queued cancellation/session/expiry signals take effect.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (this.disposed || generation !== this.generation) throw new IntakeUsageError('STALE');
      if (!catalog.read()) throw new IntakeUsageError('EXPIRED');
      this.faqIndex = candidate;
      this.shown = { catalog, keys: new Set(rows.map(row => row.key)), contextId };
      return rows;
    } catch (error) {
      if (generation === this.generation) this.faqIndex = null;
      throw error;
    }
  }
  openSopCandidate(key: string) {
    if (!this.sopCandidates) throw new IntakeUsageError('UNAVAILABLE');
    return this.sopCandidates.select(key);
  }
  async copy(key: string) {
    const shown = this.shown;
    if (!shown?.keys.has(key)) throw new IntakeUsageError('STALE');
    this.copyRequest?.abort();
    const controller = new AbortController(); this.copyRequest = controller;
    try {
      return await shown.catalog.copy(key, { signal: controller.signal,
        stillShown: () => this.shown === shown && shown.keys.has(key) && this.copyRequest === controller });
    } finally { if (this.copyRequest === controller) this.copyRequest = null; }
  }
  dispose() { this.disposed = true; this.discovery?.abort(); this.discovery = null; this.cancel(); this.unsubscribe(); this.usage.dispose(); this.sopUsage?.dispose(); this.listeners.clear(); }
}
