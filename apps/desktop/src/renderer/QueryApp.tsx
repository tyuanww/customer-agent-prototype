import { SopQueryEntry, useManualSopEntry } from './features/search/SopQueryEntry';
import { describeIntakeQueryScope, INTAKE_FILTER_PANEL_ID, IntakeQueryFilters } from './features/search/IntakeQueryFilters';
import { PERMISSION_DENIAL_MESSAGE, productFailure, type ProductSessionResult } from '@shared/product-session';
import type { ProductAnnounceResult } from '@shared/product-announce';
import type { HelpAction, HelpStatus } from '@shared/product-help';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  EMPTY_QUERY_MESSAGE,
  MAX_QUERY_CHARS,
  QUERY_TOO_LONG_MESSAGE,
} from '@shared/contracts';
import {
  QUERY_CLOSE_DURATION_MS,
  QUERY_CONTENT_EXIT_DURATION_MS,
  QUERY_OPEN_DURATION_MS,
  queryHandoffGeometry,
} from '@shared/fox-motion';
import { QUERY_INPUT_HEIGHT, QUERY_WIDTH } from '@shared/overlay-geometry';
import {
  acceptQueryLayoutAck,
  composeQueryDesiredHeight,
  isQueryContentLayoutPhase,
  measureQueryHugHeight,
  QUERY_CONTENT_BLANK_TOLERANCE_PX,
  QUERY_LAYOUT_FALLBACK_MS,
  type QueryLayoutAck,
  type QueryLayoutRequest,
  type QueryResizeEdge,
  type QueryResizeDelta,
  type QueryResizeRequest,
} from '@shared/query-layout';
import type { WindowResizeDirection } from '@shared/window-resize-geometry';
import {
  IDENTITY_FOX_VISUAL_TRANSFORM,
  type OverlayControlApi,
  type FoxVisualTransform,
  type QueryAnchor,
  type ResultCount,
  type ShortcutStatus,
} from '@shared/overlay-events';
import type {
  OverlayPhase,
  OverlaySnapshotProjection,
} from '@shared/overlay-machine';
import {
  overlayReportIdentityForSnapshot,
  type OverlayReportIdentity,
} from '@shared/overlay-report';
import { QueryAnnounceBanner } from './features/search/QueryAnnounceBanner';
import { QueryCapsule } from './features/search/QueryCapsule';
import { QueryResizeGrip } from './features/search/QueryResizeGrip';
import { QueryResultsPane } from './features/search/QueryResultsPane';
import { QueryScopeFields } from './features/search/QueryScopeFields';
import { QuerySessionControl } from './features/search/QuerySessionControl';
import { searchScripts } from './features/search/search-service';
import { isIntakeRow, type QueryResult } from './features/search/types';
import { useIntakeShops } from './features/search/use-intake-shops';
import { inaccuracyReportKey, shouldAcceptInaccuracyReport } from '@shared/inaccuracy-report';
import { PRODUCT_QUERY_UUID } from '@shared/product-search';
import {
  COPY_FEEDBACK_MS,
  DEEP_THINKING_DESCRIPTION,
  SEARCH_FEEDBACK_MS,
  SESSION_ENTRY_UNSIGNED_LABEL,
  sessionEntryLabel,
  maxContentBottom,
  queryFoxVisualState,
  queryHandoffCssVars,
  queryShellClassName,
  hasResultCopyShortcut,
  resultCopyRankFromKey,
  SESSION_NOTICE_TEXT,
  sessionNoticeForResult,
  type SessionNotice,
  type SessionNoticeSource,
} from './features/search/query-view';
import { isImeComposing, shouldSubmitOnEnter } from './lib/ime';
import { isInteractiveTarget } from './lib/is-interactive-target';
import { useWindowDrag } from './lib/use-window-drag';
import { ALLERGY_SOP_SCENE_ID, isAllergySopEntry } from '@shared/sop-entry';
import { compactQueryText } from '@shared/query-analyze';
import { SOP_OPEN_FAILURE_MESSAGE } from '@shared/sop-window';
import type { LibraryDomain } from '@shared/library-delta';
import { intakeQueryFailure, isIntakeSearchRequest, type IntakeSopCandidatesEvent } from '@shared/content-intake-query';
import {
  adoptedPlaceholderValues,
  announceInvalidationEffect,
  copySuccessErrorMessage,
  rankedScriptsFromProductCandidates,
  type QueryError,
} from './features/search/query-view-model';

const EMPTY_QUERY_RESULTS: QueryResult[] = [];

export function QueryApp({ intake = false }: { intake?: boolean }) {
  const [productState, setProductState] = useState<ProductSessionResult | null>(null);
  const signedInSession = productState?.ok && productState.signedIn ? productState : null;
  const [sessionBusy, setSessionBusy] = useState(false);
  const productEpochRef = useRef(0);
  const [phase, setPhase] = useState<OverlayPhase>('SEARCH_INPUT');
  const [query, setQuery] = useState('');
  const [resultState, setResults] = useState<QueryResult[] | 'empty-scope'>([]);
  const results = resultState === 'empty-scope' ? EMPTY_QUERY_RESULTS : resultState;
  const [invalidMessage, setInvalidMessage] = useState('');
  const [sessionNotice, setSessionNotice] = useState<SessionNotice | null>(null);
  const sessionNoticeRef = useRef<SessionNotice | null>(null);
  const signedInRef = useRef(false);
  const [queryError, setQueryError] = useState<QueryError | null>(null);
  const errorMessage = queryError?.message ?? '';
  const [copying, setCopying] = useState(false);
  const [searching, setSearching] = useState(false);
  const [copiedRank, setCopiedRank] = useState<1 | 2 | 3 | null>(null);
  const [shortcutWarning, setShortcutWarning] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<QueryAnchor>('left');
  const [parked, setParked] = useState(true);
  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState(false);
  const [handoffGeometry, setHandoffGeometry] = useState(() =>
    queryHandoffGeometry(QUERY_WIDTH, QUERY_INPUT_HEIGHT, 'left'),
  );
  const [handoffFoxTransform, setHandoffFoxTransform] = useState<FoxVisualTransform>(
    IDENTITY_FOX_VISUAL_TRANSFORM,
  );
  const [smartEnabled, setSmartEnabled] = useState(true);
  const [layoutReady, setLayoutReady] = useState(true);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [resizeEdge, setResizeEdge] = useState<QueryResizeEdge>('bottom');
  const [queryHeight, setQueryHeight] = useState(QUERY_INPUT_HEIGHT);
  const [queryWidth, setQueryWidth] = useState(QUERY_WIDTH);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultPaneRef = useRef<HTMLElement>(null);
  const scopeShopRef = useRef<HTMLDivElement>(null);
  const pendingScopeRevealRef = useRef(false);
  const resultContentRef = useRef<HTMLDivElement>(null);
  const shortcutBannerRef = useRef<HTMLParagraphElement>(null);
  const statusBannerRef = useRef<HTMLDivElement>(null);
  const contentUpdatedBannerRef = useRef<HTMLParagraphElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const layoutSequenceRef = useRef(0);
  const lastAppliedLayoutSequenceRef = useRef(0);
  const faqLayoutFloorRef = useRef(0);
  const contentRevisionRef = useRef(0);
  const hugPassRef = useRef(0);
  const phaseRef = useRef<OverlayPhase>(phase);
  const resultCountRef = useRef<ResultCount>(0);
  const resizeGripRef = useRef<HTMLDivElement | null>(null);
  const resizePointerRef = useRef<number | null>(null);
  const resizeOriginRef = useRef({ x: 0, y: 0 });
  const resizeDeltaRef = useRef<QueryResizeDelta>({ deltaX: 0, deltaY: 0 });
  const resizeFrameRef = useRef<number | null>(null);
  const resizeFinishedRef = useRef(true);
  const composingRef = useRef(false);
  const copyInFlightRef = useRef(false);
  const searchInFlightRef = useRef(false);
  const preferenceWriteRef = useRef(Promise.resolve());
  const sessionActionRef = useRef<'login' | 'logout' | null>(null);
  const sessionGenerationRef = useRef(0);
  const pendingDashboardOpenRef = useRef(false);
  const openDashboardWindowRef = useRef<() => void>(() => undefined);
  const copyGenerationRef = useRef(0);
  const searchGenerationRef = useRef(0);
  const intakeContextIdRef = useRef<string | null>(null);
  const [sopCandidates, setSopCandidates] = useState<IntakeSopCandidatesEvent | null>(null);
  const manualSop = useManualSopEntry(intake && !parked && signedInSession !== null, productState?.sessionEpoch ?? 0);
  const hasManualSop = manualSop !== null;
  const manualSopError = manualSop?.error;
  const measuredRef = useRef<{
    revision: number;
    candidates: IntakeSopCandidatesEvent | null;
    manual: boolean;
    error?: string;
  } | null>(null);
  const [placeholderValues, setPlaceholderValues] = useState<Partial<Record<'order_id' | 'date', string>>>({});
  const [, setAnnounce] = useState<Extract<ProductAnnounceResult, { ok: true }> | null>(null);
  const [announceInvalid, setAnnounceInvalid] = useState(false);
  const [contentUpdatedDomains, setContentUpdatedDomains] = useState<readonly LibraryDomain[]>([]);
  const contentUpdatedReadTimerRef = useRef<number | null>(null);
  const announceGenerationRef = useRef(0);
  const announceReleaseRef = useRef<string | null>(null);
  const [helpStatus, setHelpStatus] = useState<HelpStatus>('待核实');
  const [sopEntryVisible, setSopEntryVisible] = useState(false);
  const [sopEntryBusy, setSopEntryBusy] = useState(false);
  const [sopEntryError, setSopEntryError] = useState<string | null>(null);
  const [sopEntryResume, setSopEntryResume] = useState(false);
  const [reportedScriptIds, setReportedScriptIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reportError, setReportError] = useState('');
  const lastProductQueryRef = useRef<{
    sessionEpoch: number;
    generation: number;
    queryId: string;
    hitStatus: 'hit' | 'no_hit';
  } | null>(null);
  const helpInFlightRef = useRef(false);
  const searchTimerRef = useRef<number | null>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const resultFocusFrameRef = useRef<number | null>(null);
  const openingFrameRef = useRef<number | null>(null);
  const inputFocusFrameRef = useRef<number | null>(null);
  const collapseCleanupTimerRef = useRef<number | null>(null);
  const activeHandoffIdRef = useRef(0);
  const handoffReportRef = useRef<{
    handoffId: number;
    identity: OverlayReportIdentity;
  } | null>(null);
  const pendingOpenArmedRef = useRef<number | null>(null);
  const pendingCloseFrameRef = useRef<number | null>(null);
  const pendingCloseFinishedRef = useRef<number | null>(null);
  const closeFrameReportedRef = useRef<number | null>(null);
  const overlaySnapshotRef = useRef<OverlaySnapshotProjection | null>(null);
  const queryInteractiveRef = useRef(false);
  const openingRef = useRef(false);
  const openingUserInteractionRef = useRef(false);
  phaseRef.current = phase;

  const cancelScheduledResultFocus = useCallback(() => {
    if (resultFocusFrameRef.current !== null) {
      window.cancelAnimationFrame(resultFocusFrameRef.current);
      resultFocusFrameRef.current = null;
    }
  }, []);

  const cancelScheduledOpening = useCallback(() => {
    if (openingFrameRef.current !== null) {
      window.cancelAnimationFrame(openingFrameRef.current);
      openingFrameRef.current = null;
    }
  }, []);

  const cancelScheduledInputFocus = useCallback(() => {
    if (inputFocusFrameRef.current !== null) {
      window.cancelAnimationFrame(inputFocusFrameRef.current);
      inputFocusFrameRef.current = null;
    }
  }, []);

  const finishCollapseContent = useCallback(() => {
    setPhase('SEARCH_INPUT');
    setResults([]);
    setFiltersOpen(false);
    setReportedScriptIds(new Set());
    setReportError('');
    setCopying(false);
    setSearching(false);
    setCopiedRank(null);
    setQueryError(null);
    setInvalidMessage('');
    setHelpStatus('待核实');
    lastProductQueryRef.current = null;
    setLayoutReady(true);
    layoutSequenceRef.current = 0;
    lastAppliedLayoutSequenceRef.current = 0;
    faqLayoutFloorRef.current = 0;
    contentRevisionRef.current = 0;
    resultCountRef.current = 0;
  }, []);

  const recordNoHitExit = useCallback(() => {
    const last = lastProductQueryRef.current;
    const api = window.customerAgent?.productHelp;
    if (!last || last.hitStatus !== 'no_hit' || !api) return;
    lastProductQueryRef.current = null;
    void api.recordTerminal({
      sessionEpoch: last.sessionEpoch,
      generation: last.generation,
      queryId: last.queryId,
      outcome: 'no_hit_exit',
    });
  }, []);

  const cancelScheduledCollapseContent = useCallback((finish: boolean) => {
    if (collapseCleanupTimerRef.current !== null) {
      window.clearTimeout(collapseCleanupTimerRef.current);
      collapseCleanupTimerRef.current = null;
      if (finish) {
        finishCollapseContent();
      }
    }
  }, [finishCollapseContent]);

  const scheduleResultFocus = useCallback(() => {
    cancelScheduledResultFocus();
    resultFocusFrameRef.current = window.requestAnimationFrame(() => {
      resultFocusFrameRef.current = null;
      if (intake && document.activeElement?.closest('[data-sop-entry], [data-query-context], [data-query-scope-toggle]')) return;
      resultPaneRef.current?.focus();
    });
  }, [cancelScheduledResultFocus, intake]);

  const focusQueryInput = useCallback((selectExistingText = true) => {
    cancelScheduledInputFocus();
    const applyFocus = (selectExistingText: boolean) => {
      const input = inputRef.current;
      if (!input || !queryInteractiveRef.current) {
        return;
      }
      input.focus();
      if (selectExistingText) {
        input.select();
      }
    };
    // Native window focus and renderer focus do not always settle in the same
    // task after a hidden macOS panel is shown. Focus once immediately, then
    // reconcile on the next compositor frame.
    applyFocus(selectExistingText);
    const valueBeforeRetry = inputRef.current?.value ?? '';
    inputFocusFrameRef.current = window.requestAnimationFrame(() => {
      inputFocusFrameRef.current = null;
      // Never re-select text after the user has already started typing; doing so
      // can replace the first IME/keyboard character during a close/reopen race.
      applyFocus(selectExistingText && inputRef.current?.value === valueBeforeRetry);
    });
  }, [cancelScheduledInputFocus]);

  const reportOverlayEvent = useCallback(
    (event: Parameters<OverlayControlApi['reportOverlayEvent']>[0]) => {
      const api = window.customerAgent as
        | (typeof window.customerAgent & Partial<OverlayControlApi>)
        | undefined;
      return api?.reportOverlayEvent?.(event) ?? Promise.resolve(null);
    },
    [],
  );

  const overlayReportIdentity = useCallback((
    contentRevision = contentRevisionRef.current,
  ): OverlayReportIdentity | null => {
    return overlayReportIdentityForSnapshot(
      overlaySnapshotRef.current,
      contentRevision,
    );
  }, []);

  const applyOverlaySnapshot = useCallback((snapshot: OverlaySnapshotProjection | undefined) => {
    if (!snapshot) {
      return;
    }
    const previous = overlaySnapshotRef.current;
    if (
      previous
      && (
        snapshot.windowGeneration < previous.windowGeneration
        || snapshot.contract.sessionEpoch < previous.contract.sessionEpoch
        || (
          snapshot.windowGeneration === previous.windowGeneration
          && snapshot.contract.sessionEpoch === previous.contract.sessionEpoch
          && snapshot.contract.generation < previous.contract.generation
        )
        || (
          snapshot.windowGeneration === previous.windowGeneration
          && snapshot.contract.sessionEpoch === previous.contract.sessionEpoch
          && snapshot.contract.generation === previous.contract.generation
          && snapshot.releaseSequence < previous.releaseSequence
        )
        || (
          snapshot.windowGeneration === previous.windowGeneration
          && snapshot.contract.sessionEpoch === previous.contract.sessionEpoch
          && snapshot.contract.generation === previous.contract.generation
          && snapshot.releaseSequence === previous.releaseSequence
          && snapshot.contentRevision < previous.contentRevision
        )
        || (
          snapshot.windowGeneration === previous.windowGeneration
          && snapshot.contract.sessionEpoch === previous.contract.sessionEpoch
          && snapshot.contract.generation === previous.contract.generation
          && snapshot.releaseSequence === previous.releaseSequence
          && snapshot.contentRevision === previous.contentRevision
          && snapshot.handoff.id < previous.handoff.id
        )
      )
    ) {
      return;
    }
    overlaySnapshotRef.current = snapshot;
    if (
      activeHandoffIdRef.current > 0
      && snapshot.handoff.id === activeHandoffIdRef.current
      && handoffReportRef.current === null
    ) {
      handoffReportRef.current = {
        handoffId: snapshot.handoff.id,
        identity: {
          sessionEpoch: snapshot.contract.sessionEpoch,
          generation: snapshot.contract.generation,
          windowGeneration: snapshot.windowGeneration,
          contentRevision: snapshot.contentRevision,
        },
      };
    }
    const handoffReport = handoffReportRef.current;
    const reportPendingOpenArmed = (): void => {
      if (!handoffReport || handoffReport.handoffId !== snapshot.handoff.id) {
        return;
      }
      void window.customerAgent?.reportHandoffMilestone?.(
        handoffReport.handoffId,
        'open-armed',
        handoffReport.identity,
      ).catch(() => {
        // Main owns the bounded handoff timeout.
      });
    };
    if (
      pendingOpenArmedRef.current === snapshot.handoff.id
      && snapshot.handoff.mode === 'preparing-open'
    ) {
      pendingOpenArmedRef.current = null;
      reportPendingOpenArmed();
    } else if (
      pendingOpenArmedRef.current === snapshot.handoff.id
      && snapshot.handoff.mode !== 'preparing-open'
    ) {
      pendingOpenArmedRef.current = null;
    }
    if (
      handoffReport
      && pendingCloseFrameRef.current === snapshot.handoff.id
      && snapshot.handoff.mode === 'closing'
    ) {
      const complete = pendingCloseFinishedRef.current === snapshot.handoff.id;
      pendingCloseFrameRef.current = null;
      if (complete) {
        pendingCloseFinishedRef.current = null;
      }
      void reportOverlayEvent({
        type: 'frame-observed',
        commandId: handoffReport.handoffId,
        commandType: 'handoff',
        target: 'query',
        ...handoffReport.identity,
      }).then(() => {
        closeFrameReportedRef.current = handoffReport.handoffId;
        if (complete) {
          void window.customerAgent?.reportHandoffMilestone?.(
            handoffReport.handoffId,
            'close-finished',
            handoffReport.identity,
          ).catch(() => {
            // Main owns the bounded handoff timeout.
          });
        }
      });
    }
    const sessionChanged = Boolean(
      previous && previous.contract.sessionEpoch !== snapshot.contract.sessionEpoch,
    );
    const windowChanged = Boolean(
      previous && previous.windowGeneration !== snapshot.windowGeneration,
    );
    if (sessionChanged || windowChanged) {
      searchGenerationRef.current += 1;
      copyGenerationRef.current += 1;
      searchInFlightRef.current = false;
      copyInFlightRef.current = false;
      setResults([]);
      setSearching(false);
      setCopying(false);
      setCopiedRank(null);
      setQueryError(null);
    }
    const sameHandoff = !sessionChanged && !windowChanged && activeHandoffIdRef.current === snapshot.handoff.id;
    if (!sameHandoff) faqLayoutFloorRef.current = 0;
    activeHandoffIdRef.current = snapshot.handoff.id;
    const preparingOpen = snapshot.contract.phase === 'opening'
      && snapshot.handoff.mode === 'preparing-open';
    const openingNow = snapshot.contract.phase === 'opening'
      && snapshot.handoff.mode === 'opening';
    openingRef.current = openingNow;
    queryInteractiveRef.current = openingNow || snapshot.contract.phase === 'active';
    if (
      sessionChanged
      || windowChanged
      || snapshot.contract.phase === 'opening'
      || snapshot.contract.phase === 'parked'
      || snapshot.contract.phase === 'closed'
    ) {
      contentRevisionRef.current = snapshot.contentRevision;
    } else {
      contentRevisionRef.current = Math.max(contentRevisionRef.current, snapshot.contentRevision);
    }
    const firstFaqLayout = faqLayoutFloorRef.current;
    const active = snapshot.contract.phase === 'active';
    if (firstFaqLayout && active && snapshot.contentRevision < contentRevisionRef.current) return;
    phaseRef.current = snapshot.contentPhase;
    resultCountRef.current = snapshot.resultCount;
    setPhase(snapshot.contentPhase);
    setAnchor(snapshot.handoff.anchor);
    setParked(
      snapshot.contract.phase === 'parked'
      || snapshot.contract.phase === 'closed'
      || preparingOpen,
    );
    setOpening(openingNow);
    setClosing(snapshot.contract.phase === 'closing');
    const minimumAck = Math.max(firstFaqLayout, lastAppliedLayoutSequenceRef.current);
    if (firstFaqLayout && active && snapshot.layout.ackSequence < minimumAck) return;
    layoutSequenceRef.current = intake && active && sameHandoff
      ? Math.max(layoutSequenceRef.current, snapshot.layout.sequence)
      : snapshot.layout.sequence;
    lastAppliedLayoutSequenceRef.current = snapshot.layout.ackSequence;
    setResizeEdge(snapshot.layout.resizeEdge);
    setQueryHeight(snapshot.layout.appliedSize?.height ?? QUERY_INPUT_HEIGHT);
    setQueryWidth(snapshot.layout.appliedSize?.width ?? QUERY_WIDTH);
    if (snapshot.contract.phase === 'opening') {
      setLayoutReady(false);
    } else if (
      snapshot.layout.appliedSize !== null
      || snapshot.contract.phase === 'parked'
      || snapshot.contract.phase === 'closed'
      || snapshot.contentPhase === 'SEARCH_INPUT'
    ) {
      setLayoutReady(true);
    } else if (snapshot.layout.desiredHeight === null) {
      setLayoutReady(false);
    }
    if (
      (sessionChanged || windowChanged)
      && (snapshot.contract.phase === 'active' || snapshot.contract.phase === 'opening')
    ) {
      cancelScheduledInputFocus();
      inputFocusFrameRef.current = window.requestAnimationFrame(() => {
        inputFocusFrameRef.current = null;
        focusQueryInput(false);
      });
    }
  }, [cancelScheduledInputFocus, focusQueryInput, intake, reportOverlayEvent]);

  const reportHandoffMilestone = useCallback(
    (
      handoffId: number,
      milestone: 'open-armed' | 'open-finished' | 'close-finished',
      identity: OverlayReportIdentity | null,
    ) => {
      const report = window.customerAgent?.reportHandoffMilestone;
      if (!report || handoffId <= 0 || !identity) {
        return;
      }
      void report(handoffId, milestone, identity).catch(() => {
        // Main owns a bounded fallback timer; renderer failure cannot strand a window.
      });
    },
    [],
  );

  const reportCloseFrameAndMilestone = useCallback((handoffId: number): void => {
    const report = handoffReportRef.current;
    if (report?.handoffId !== handoffId) {
      return;
    }
    pendingCloseFrameRef.current = null;
    pendingCloseFinishedRef.current = null;
    void reportOverlayEvent({
      type: 'frame-observed',
      commandId: handoffId,
      commandType: 'handoff',
      target: 'query',
      ...report.identity,
    }).then(() => {
      closeFrameReportedRef.current = handoffId;
      reportHandoffMilestone(handoffId, 'close-finished', report.identity);
    });
  }, [reportHandoffMilestone, reportOverlayEvent]);

  const finishOpening = useCallback(() => {
    if (!openingRef.current) {
      return;
    }
    openingRef.current = false;
    setOpening(false);
    if (!openingUserInteractionRef.current) {
      // A mapped macOS panel can assign passive focus to a non-input node.
      // Restore the primary contract unless the user actually interacted with
      // a Query control during the opening transition.
      focusQueryInput(false);
    }
    const report = handoffReportRef.current;
    if (report) {
      reportHandoffMilestone(report.handoffId, 'open-finished', report.identity);
    }
  }, [focusQueryInput, reportHandoffMilestone]);

  const reportPhase = useCallback((next: OverlayPhase, resultCount: ResultCount = 0, startsSearch?: true) => {
    setPhase(next);
    resultCountRef.current = resultCount;
    faqLayoutFloorRef.current = intake && next === 'RESULTS' && resultCount > 0
      ? layoutSequenceRef.current + 1
      : 0;
    if (next === 'SEARCH_INPUT') {
      setLayoutReady(true);
    } else if (next !== 'COPIED' && next !== 'FOX_IDLE' && window.customerAgent?.reportQueryLayout) {
      setLayoutReady(false);
    }
    if (next !== 'FOX_IDLE') {
      const identity = overlayReportIdentity(++contentRevisionRef.current);
      if (identity) {
        if (startsSearch) void window.customerAgent?.reportUiPhase(next, resultCount, identity, startsSearch);
        else void window.customerAgent?.reportUiPhase(next, resultCount, identity);
      }
    }
  }, [intake, overlayReportIdentity]);

  const requestQueryLayout = useCallback((phase: OverlayPhase, resultCount: ResultCount) => {
    if (
      !isQueryContentLayoutPhase(phase)
      || opening
      || closing
      || !resizeFinishedRef.current
    ) {
      return;
    }
    const api = window.customerAgent;
    const report = api?.reportQueryLayout;
    if (!report) {
      setLayoutReady(true);
      return;
    }
    const shell = shellRef.current;
    const pane = resultPaneRef.current;
    const content = resultContentRef.current;
    const shortcutBanner = shortcutBannerRef.current;
    const statusBanner = statusBannerRef.current;
    const contentBanner = contentUpdatedBannerRef.current;
    const capsule = shell?.querySelector<HTMLElement>('.query-capsule');
    const lastCard = pane?.querySelector<HTMLElement>('.script-card:last-of-type');
    const lastCopy = lastCard?.querySelector<HTMLElement>('.copy-btn');
    const sopEntry = pane?.querySelector<HTMLElement>('[data-sop-entry]');
    const paneContentBottom = maxContentBottom([
      lastCard,
      lastCopy,
      statusBanner,
      content?.lastElementChild ?? null,
      pane?.querySelector('[data-query-context]') ?? null,
      sopEntry,
    ]);
    const lastContentBottom = Math.max(
      maxContentBottom([capsule, shortcutBanner, contentBanner]),
      paneContentBottom > 0 ? paneContentBottom + (pane?.scrollTop ?? 0) : 0,
    );
    const panePad = pane
      ? Number.parseFloat(getComputedStyle(pane).paddingBottom) || 0
      : 0;
    const paneBorder = pane
      ? Number.parseFloat(getComputedStyle(pane).borderTopWidth) || 0
      : 0;
    const intrinsic = composeQueryDesiredHeight({
      capsuleHeight: capsule?.offsetHeight ?? QUERY_INPUT_HEIGHT,
      bannerHeight: (shortcutBanner?.offsetHeight ?? 0) + (statusBanner?.offsetHeight ?? 0)
        + (contentBanner?.offsetHeight ?? 0) + (sopEntry?.offsetHeight ?? 0),
      contentScrollHeight: content?.scrollHeight ?? 0,
      chromeExtra: paneBorder + QUERY_CONTENT_BLANK_TOLERANCE_PX,
    });
    const hugged = shell
      ? measureQueryHugHeight({
          shellTop: shell.getBoundingClientRect().top,
          paneTop: pane?.getBoundingClientRect().top,
          paneScrollHeight: Math.max(
            pane?.scrollHeight ?? 0,
            (content?.scrollHeight ?? 0) + panePad,
          ),
          panePaddingBottom: panePad,
          lastContentBottom: lastContentBottom > 0 ? lastContentBottom : undefined,
        })
      : intrinsic;
    const measuredFromDom = lastContentBottom > 0 ? hugged : intrinsic;
    const identity = overlayReportIdentity();
    if (!identity) {
      return;
    }
    const sessionId = activeHandoffIdRef.current || 1;
    const request: QueryLayoutRequest = {
      sessionId,
      sequence: ++layoutSequenceRef.current,
      phase,
      resultCount,
      desiredHeight: measuredFromDom,
      identity,
    };
    void report(request).then((ack) => {
      if (!acceptQueryLayoutAck({
        ack,
        requestSessionId: request.sessionId,
        requestSequence: request.sequence,
        minSequence: Math.max(lastAppliedLayoutSequenceRef.current, faqLayoutFloorRef.current - 1),
        activeSessionId: activeHandoffIdRef.current || request.sessionId,
        currentPhase: phaseRef.current,
        currentResultCount: resultCountRef.current,
      })) {
        return;
      }
      lastAppliedLayoutSequenceRef.current = ack.sequence;
      layoutSequenceRef.current = Math.max(layoutSequenceRef.current, ack.sequence);
      setResizeEdge(ack.resizeEdge);
      setQueryHeight(ack.height);
      setQueryWidth(ack.width);
      setLayoutReady(true);
      window.requestAnimationFrame(() => {
        void reportOverlayEvent({
          type: 'frame-observed',
          commandId: ack.sequence,
          commandType: 'layout',
          target: 'query',
          ...request.identity,
        });
      });
    }).catch(() => undefined);
  }, [closing, opening, overlayReportIdentity, reportOverlayEvent]);

  const handleIntakeLayoutChange = useCallback(() => {
    if (layoutReady) requestQueryLayout(phaseRef.current, resultCountRef.current);
  }, [layoutReady, requestQueryLayout]);

  useEffect(() => {
    const api = window.customerAgent;
    if (!api) {
      return;
    }
    let disposed = false;
    let receivedShortcutStatus = false;
    const applyShortcutStatus = ({ registered, message }: ShortcutStatus) => {
      setShortcutWarning(registered ? null : message || '请点击狐狸头打开。');
    };

    void api
      .getWindowContext()
      .then((context) => {
        if (
          context.snapshot
          && (
            context.snapshot.handoff.id > activeHandoffIdRef.current
            || (
              activeHandoffIdRef.current === 0
              && context.snapshot.handoff.id === 0
            )
          )
        ) {
          applyOverlaySnapshot(context.snapshot);
        }
        // A live command supersedes the snapshot captured by this earlier request.
        if (!disposed && !receivedShortcutStatus) {
          applyShortcutStatus(context.shortcut);
        }
      })
      .catch(() => {
        // Click path still works.
      });
    if (!intake) void api.productSearch?.retrievalPreference?.()
      .then((preference) => setSmartEnabled(preference.smartEnabled))
      .catch(() => undefined);

    const unsubscribe = api.onOverlayCommand((command) => {
      if (command.type === 'overlay-snapshot') {
        applyOverlaySnapshot(command.snapshot);
        return;
      }
      const commandIdentity = overlayReportIdentity();
      if (command.type === 'cancel-query') {
        searchGenerationRef.current += 1;
        intakeContextIdRef.current = null;
        setSopCandidates(null);
        setPlaceholderValues({});
        if (intake) void window.customerAgent?.intakeQuery?.cancel();
        else void window.customerAgent?.productSearch?.cancelSearch({
          sessionEpoch: command.sessionEpoch,
          generation: command.generation,
        });
        searchInFlightRef.current = false;
        if (searchTimerRef.current !== null) {
          window.clearTimeout(searchTimerRef.current);
          searchTimerRef.current = null;
        }
        setSearching(false);
        return;
      }
      if (command.type === 'cancel-copy') {
        copyGenerationRef.current += 1;
        copyInFlightRef.current = false;
        setQueryError(current => current?.recovery === 'retry-copy' ? null : current);
        if (dismissTimerRef.current !== null) {
          window.clearTimeout(dismissTimerRef.current);
          dismissTimerRef.current = null;
        }
        setCopying(false);
        setCopiedRank(null);
        return;
      }
      if (command.type === 'clear-content') {
        intakeContextIdRef.current = null;
        setSopCandidates(null);
        setResults([]);
        setReportError('');
        setInvalidMessage('');
        setQueryError(null);
        setHelpStatus('待核实');
        lastProductQueryRef.current = null;
        // OVL owns the monotonic content revision for every invalidation.
        reportPhase('SEARCH_INPUT', 0);
        return;
      }
      if (
        'handoffId' in command
        && command.handoffId !== undefined
        && command.handoffId < (overlaySnapshotRef.current?.handoff.id ?? 0)
      ) {
        return;
      }
      const commandId = 'handoffId' in command && command.handoffId !== undefined
        ? command.handoffId
        : 0;
      if (commandId > 0 && command.type === 'activate-search') {
        window.requestAnimationFrame(() => {
          const reportIdentity = handoffReportRef.current?.handoffId === commandId
            ? handoffReportRef.current.identity
            : null;
          if (!reportIdentity) {
            return;
          }
          void reportOverlayEvent({
            type: 'frame-observed',
            commandId,
            commandType: 'handoff',
            target: 'query',
            ...reportIdentity,
          });
        });
      }
      if (command.type === 'prepare-search') {
        cancelScheduledOpening();
        cancelScheduledInputFocus();
        cancelScheduledCollapseContent(true);
        recordNoHitExit();
        activeHandoffIdRef.current = command.handoffId;
        handoffReportRef.current = commandIdentity
          && overlaySnapshotRef.current?.handoff.id === command.handoffId
          ? { handoffId: command.handoffId, identity: commandIdentity }
          : null;
        pendingOpenArmedRef.current = command.handoffId;
        pendingCloseFinishedRef.current = null;
        queryInteractiveRef.current = false;
        openingRef.current = false;
        openingUserInteractionRef.current = false;
        searchGenerationRef.current += 1;
        intakeContextIdRef.current = null;
        setSopCandidates(null);
        setPlaceholderValues({});
        if (intake) void window.customerAgent?.intakeQuery?.cancel('overlay-handoff');
        else void window.customerAgent?.productSearch?.cancelSearch({ sessionEpoch: productEpochRef.current, generation: searchGenerationRef.current });
        searchInFlightRef.current = false;
        if (searchTimerRef.current !== null) {
          window.clearTimeout(searchTimerRef.current);
          searchTimerRef.current = null;
        }
        setSearching(false);
        (document.activeElement as HTMLElement | null)?.blur?.();
        flushSync(() => {
          setAnchor(command.anchor);
          setHandoffGeometry(
            queryHandoffGeometry(
              command.viewport.width,
              command.viewport.height,
              command.anchor,
              'none',
              { x: command.handoffCenterX, y: command.handoffCenterY },
            ),
          );
          setHandoffFoxTransform(command.foxVisualTransform);
          setParked(true);
          setOpening(false);
          setClosing(false);
          setPhase('SEARCH_INPUT');
          setQuery('');
          setResults([]);
          setInvalidMessage('');
          setQueryError(null);
          setLayoutReady(true);
          layoutSequenceRef.current = 0;
          lastAppliedLayoutSequenceRef.current = 0;
          faqLayoutFloorRef.current = 0;
          contentRevisionRef.current = 0;
          resultCountRef.current = 0;
        });
        // With backgroundThrottling disabled for the hidden Query window, this
        // rAF is a real layout/paint barrier rather than an arbitrary delay.
        openingFrameRef.current = window.requestAnimationFrame(() => {
          openingFrameRef.current = null;
          if (
            activeHandoffIdRef.current === command.handoffId
            && pendingOpenArmedRef.current === command.handoffId
            && handoffReportRef.current?.handoffId === command.handoffId
          ) {
            pendingOpenArmedRef.current = null;
            reportHandoffMilestone(
              command.handoffId,
              'open-armed',
              handoffReportRef.current.identity,
            );
          }
        });
        return;
      }
      if (command.type === 'activate-search') {
        cancelScheduledOpening();
        cancelScheduledCollapseContent(true);
        if (command.handoffId !== undefined) {
          if (command.handoffId !== activeHandoffIdRef.current) {
            return;
          }
        } else {
          activeHandoffIdRef.current = Math.max(1, activeHandoffIdRef.current);
          setHandoffGeometry(
            queryHandoffGeometry(QUERY_WIDTH, QUERY_INPUT_HEIGHT, command.anchor),
          );
        }
        if (commandIdentity) {
          const snapshot = overlaySnapshotRef.current;
          handoffReportRef.current = snapshot?.handoff.id === activeHandoffIdRef.current
            ? {
                handoffId: activeHandoffIdRef.current,
                identity: commandIdentity,
              }
            : null;
        }
        pendingOpenArmedRef.current = null;
        pendingCloseFrameRef.current = activeHandoffIdRef.current;
        pendingCloseFinishedRef.current = command.animate ? null : activeHandoffIdRef.current;
        closeFrameReportedRef.current = null;
        queryInteractiveRef.current = true;
        openingRef.current = command.animate;
        openingUserInteractionRef.current = false;
        flushSync(() => {
          setAnchor(command.anchor);
          setClosing(false);
          setParked(false);
          setOpening(command.animate);
          setPhase((current) => (current === 'FOX_IDLE' ? 'SEARCH_INPUT' : current));
          setInvalidMessage('');
        });
        focusQueryInput();
        if (!command.animate && command.handoffId !== undefined) {
          reportHandoffMilestone(
            command.handoffId,
            'open-finished',
            handoffReportRef.current?.handoffId === command.handoffId
              ? handoffReportRef.current.identity
              : null,
          );
        }
        return;
      }
      if (command.type === 'sync-query-anchor') {
        setAnchor(command.anchor);
        return;
      }
      if (command.type === 'collapse') {
        cancelScheduledOpening();
        cancelScheduledInputFocus();
        cancelScheduledCollapseContent(false);
        recordNoHitExit();
        if (command.handoffId !== undefined) {
          activeHandoffIdRef.current = command.handoffId;
        } else {
          activeHandoffIdRef.current = Math.max(1, activeHandoffIdRef.current);
        }
        if (commandIdentity) {
          const snapshot = overlaySnapshotRef.current;
          handoffReportRef.current = snapshot?.handoff.id === activeHandoffIdRef.current
            ? {
                handoffId: activeHandoffIdRef.current,
                identity: commandIdentity,
              }
            : null;
        }
        queryInteractiveRef.current = false;
        openingRef.current = false;
        openingUserInteractionRef.current = false;
        (document.activeElement as HTMLElement | null)?.blur?.();
        flushSync(() => {
          setAnchor(command.anchor);
          setHandoffGeometry(
            queryHandoffGeometry(
              command.viewport.width,
              command.viewport.height,
              command.anchor,
              command.dockEdge,
              { x: command.handoffCenterX, y: command.handoffCenterY },
            ),
          );
          setLayoutReady(true);
          layoutSequenceRef.current = 0;
          lastAppliedLayoutSequenceRef.current = 0;
          faqLayoutFloorRef.current = 0;
          contentRevisionRef.current = 0;
          resultCountRef.current = 0;
          setOpening(false);
          // Animated closes keep the shared fox visible until the shell reaches
          // its handoff frame; no-motion closes park immediately.
          setParked(!command.animate);
          setClosing(command.animate);
        });
        cancelScheduledResultFocus();
        searchGenerationRef.current += 1;
        intakeContextIdRef.current = null;
        setSopCandidates(null);
        setPlaceholderValues({});
        if (intake) void window.customerAgent?.intakeQuery?.cancel('overlay-handoff');
        else void window.customerAgent?.productSearch?.cancelSearch({ sessionEpoch: productEpochRef.current, generation: searchGenerationRef.current });
        copyGenerationRef.current += 1;
        searchInFlightRef.current = false;
        if (searchTimerRef.current !== null) {
          window.clearTimeout(searchTimerRef.current);
          searchTimerRef.current = null;
        }
        if (dismissTimerRef.current !== null) {
          window.clearTimeout(dismissTimerRef.current);
          dismissTimerRef.current = null;
        }
        copyInFlightRef.current = false;
        composingRef.current = false;
        setQuery('');
        setCopying(false);
        setSearching(false);
        setInvalidMessage('');
        if (command.animate) {
          collapseCleanupTimerRef.current = window.setTimeout(() => {
            collapseCleanupTimerRef.current = null;
            finishCollapseContent();
          }, QUERY_CONTENT_EXIT_DURATION_MS);
        } else {
          finishCollapseContent();
          if (command.handoffId !== undefined) {
            if (handoffReportRef.current?.handoffId === command.handoffId) {
              pendingCloseFinishedRef.current = null;
              reportCloseFrameAndMilestone(command.handoffId);
            }
          }
        }
        return;
      }
      if (command.type === 'query-layout-ack') {
        const ackIdentity = commandIdentity;
        const ack: QueryLayoutAck = {
          ok: true,
          sessionId: command.sessionId,
          sequence: command.sequence,
          phase: command.phase,
          resultCount: command.resultCount,
          height: command.height,
          width: command.width,
          resizeEdge: command.resizeEdge,
        };
        if (!acceptQueryLayoutAck({
          ack,
          minSequence: Math.max(lastAppliedLayoutSequenceRef.current, faqLayoutFloorRef.current - 1),
          activeSessionId: activeHandoffIdRef.current || command.sessionId,
          currentPhase: phaseRef.current,
          currentResultCount: resultCountRef.current,
        })) {
          return;
        }
        lastAppliedLayoutSequenceRef.current = ack.sequence;
        layoutSequenceRef.current = Math.max(layoutSequenceRef.current, ack.sequence);
        setResizeEdge(ack.resizeEdge);
        setQueryHeight(ack.height);
        setQueryWidth(ack.width);
        setLayoutReady(true);
        window.requestAnimationFrame(() => {
          if (ackIdentity) {
            void reportOverlayEvent({
              type: 'frame-observed',
              commandId: ack.sequence,
              commandType: 'layout',
              target: 'query',
              ...ackIdentity,
            });
          }
        });
        return;
      }
      if (command.type === 'shortcut-status') {
        receivedShortcutStatus = true;
        applyShortcutStatus(command);
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [
    intake,
    applyOverlaySnapshot,
    cancelScheduledCollapseContent,
    cancelScheduledInputFocus,
    cancelScheduledOpening,
    cancelScheduledResultFocus,
    finishCollapseContent,
    focusQueryInput,
    overlayReportIdentity,
    recordNoHitExit,
    reportCloseFrameAndMilestone,
    reportHandoffMilestone,
    reportOverlayEvent,
    reportPhase,
  ]);

  useLayoutEffect(() => {
    if (opening || closing) {
      return undefined;
    }
    if (!isQueryContentLayoutPhase(phase)) {
      hugPassRef.current = 0;
      measuredRef.current = null;
      return undefined;
    }
    const measured = measuredRef.current;
    const firstResults = phase === 'RESULTS' && results.length > 0
      && measured?.revision !== contentRevisionRef.current;
    if (layoutReady && !firstResults && measured?.candidates === sopCandidates
      && measured.manual === hasManualSop && measured.error === manualSopError) {
      return undefined;
    }
    hugPassRef.current = 1;
    const measure = () => {
      measuredRef.current = { revision: contentRevisionRef.current, candidates: sopCandidates, manual: hasManualSop, error: manualSopError };
      requestQueryLayout(phase, results.length as ResultCount);
    };
    if (firstResults) {
      measure();
      return undefined;
    }
    const frame = window.requestAnimationFrame(measure);
    return () => window.cancelAnimationFrame(frame);
  }, [closing, hasManualSop, layoutReady, manualSopError, opening, phase, requestQueryLayout, results.length, sopCandidates]);

  useEffect(() => {
    if (!layoutReady || opening || closing) {
      return undefined;
    }
    if (!isQueryContentLayoutPhase(phase)) {
      hugPassRef.current = 0;
      return undefined;
    }
    if (hugPassRef.current !== 1) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      const pane = resultPaneRef.current;
      const lastContent = pane?.querySelector<HTMLElement>(
        '.script-card:last-of-type, .status-banner',
      );
      const overflowed = Boolean(
        pane &&
          lastContent &&
          (lastContent.getBoundingClientRect().bottom > pane.getBoundingClientRect().bottom + 0.5
            || pane.scrollHeight > pane.clientHeight + 0.5),
      );
      hugPassRef.current = 2;
      if (overflowed && resizeFinishedRef.current) {
        requestQueryLayout(phase, results.length as ResultCount);
      }
    }, 32);
    return () => window.clearTimeout(timer);
  }, [closing, layoutReady, opening, phase, queryHeight, requestQueryLayout, results.length]);

  useEffect(() => {
    if (!opening) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      finishOpening();
    }, QUERY_OPEN_DURATION_MS + 48);
    return () => window.clearTimeout(timer);
  }, [finishOpening, opening]);

  useEffect(() => {
    if (layoutReady || opening || closing) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setLayoutReady(true);
    }, QUERY_LAYOUT_FALLBACK_MS + 80);
    return () => window.clearTimeout(timer);
  }, [closing, layoutReady, opening]);

  useEffect(() => {
    const restoreInputFocus = () => {
      const identity = overlayReportIdentity();
      if (identity) {
        void reportOverlayEvent({
          type: 'focus-changed',
          focused: true,
          ...identity,
        });
      }
      if (queryInteractiveRef.current) {
        // Reconcile native keyboard routing without selecting existing text;
        // otherwise returning from another app makes the next key overwrite it.
        focusQueryInput(false);
      }
    };
    const reportBlur = () => {
      const identity = overlayReportIdentity();
      if (identity) {
        void reportOverlayEvent({
          type: 'focus-changed',
          focused: false,
          ...identity,
        });
      }
    };
    window.addEventListener('focus', restoreInputFocus);
    window.addEventListener('blur', reportBlur);
    return () => {
      window.removeEventListener('focus', restoreInputFocus);
      window.removeEventListener('blur', reportBlur);
    };
  }, [focusQueryInput, overlayReportIdentity, reportOverlayEvent]);

  useEffect(
    () => () => {
      searchGenerationRef.current += 1;
      intakeContextIdRef.current = null;
        setPlaceholderValues({});
        if (intake) void window.customerAgent?.intakeQuery?.cancel();
        else void window.customerAgent?.productSearch?.cancelSearch({ sessionEpoch: productEpochRef.current, generation: searchGenerationRef.current });
      copyGenerationRef.current += 1;
      searchInFlightRef.current = false;
      copyInFlightRef.current = false;
      cancelScheduledOpening();
      cancelScheduledInputFocus();
      cancelScheduledCollapseContent(false);
      cancelScheduledResultFocus();
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
      }
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
      }
    },
    [
      intake,
      cancelScheduledCollapseContent,
      cancelScheduledInputFocus,
      cancelScheduledOpening,
      cancelScheduledResultFocus,
    ],
  );

  useEffect(() => {
    if (phase === 'RESULTS' && results.length > 0) {
      scheduleResultFocus();
    }
  }, [phase, results.length, scheduleResultFocus]);

  const cancelPendingSearch = useCallback(() => {
    searchGenerationRef.current += 1;
    intakeContextIdRef.current = null;
    setSopCandidates(null);
        setPlaceholderValues({});
        if (intake) void window.customerAgent?.intakeQuery?.cancel();
        else void window.customerAgent?.productSearch?.cancelSearch({ sessionEpoch: productEpochRef.current, generation: searchGenerationRef.current });
    searchInFlightRef.current = false;
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setSearching(false);
  }, [intake]);

  const cancelPendingCopy = useCallback(() => {
    copyGenerationRef.current += 1;
    copyInFlightRef.current = false;
    if (dismissTimerRef.current !== null) {
      window.clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    setCopying(false);
    setCopiedRank(null);
  }, []);

  const changeQuery = useCallback(
    (nextQuery: string) => {
      cancelScheduledResultFocus();
      cancelPendingSearch();
      cancelPendingCopy();
      if (phase === 'EMPTY') {
        recordNoHitExit();
      } else {
        lastProductQueryRef.current = null;
      }
      setHelpStatus('待核实');
      setQuery(nextQuery);
      setResults([]);
      setQueryError(null);
      setInvalidMessage('');
      if (phase !== 'SEARCH_INPUT') {
        reportPhase(intake ? 'RESULTS' : 'SEARCH_INPUT');
      }
    },
    [intake, cancelPendingCopy, cancelPendingSearch, cancelScheduledResultFocus, phase, recordNoHitExit, reportPhase],
  );

  const refreshAnnounce = useCallback(async (sessionEpoch: number) => {
    const api = intake ? undefined : window.customerAgent?.productAnnounce;
    if (!api) return null;
    const generation = ++announceGenerationRef.current;
    const result = await api.refresh({ sessionEpoch, generation });
    if (generation !== announceGenerationRef.current || sessionEpoch !== productEpochRef.current) return null;
    if (!result.ok) {
      announceReleaseRef.current = null;
      setAnnounce(null);
      if (!searchInFlightRef.current) {
        setQueryError(null);
        setAnnounceInvalid(!sessionActionRef.current);
        reportPhase('SEARCH_INPUT');
        return result;
      }
      setAnnounceInvalid(false);
      setQueryError({ message: result.message, recovery: 'retry-search' }); reportPhase('ERROR'); return result;
    }
    const snapshot = overlaySnapshotRef.current;
    const identity = overlayReportIdentity();
    if (snapshot && identity && snapshot.contract.releaseId !== result.releaseId) {
      void reportOverlayEvent({
        type: 'release-changed',
        releaseId: result.releaseId,
        releaseSequence: result.releaseSeq,
        ...identity,
      });
    }
    if (announceReleaseRef.current && announceReleaseRef.current !== result.releaseId) {
      // 软更新：换 rel_N 只换租约。**禁止** setResults([]) / cancelPendingSearch——
      // 坐席正在接待，Top 3 必须留在屏幕上。真失效走 onInvalidated 才抽空。
      announceReleaseRef.current = result.releaseId;
      setAnnounce(result); setAnnounceInvalid(false); setQueryError(null); return result;
    }
    announceReleaseRef.current = result.releaseId;
    setAnnounce(result); setAnnounceInvalid(false); setQueryError(null); return result;
  }, [overlayReportIdentity, reportOverlayEvent, reportPhase, intake]);

  const acceptProductSession = useCallback((value: ProductSessionResult, source: SessionNoticeSource = 'status') => {
    if (value.sessionEpoch < productEpochRef.current) return;
    if (productEpochRef.current !== value.sessionEpoch) {
      cancelPendingSearch(); cancelPendingCopy(); setResults([]); setPlaceholderValues({}); setAnnounce(null);
      announceReleaseRef.current = null; lastProductQueryRef.current = null; setHelpStatus('待核实');
      const snapshot = overlaySnapshotRef.current;
      const identity = overlayReportIdentity();
      if (snapshot && identity) {
        void reportOverlayEvent({
          type: 'session-changed',
          sessionEpoch: identity.sessionEpoch,
          nextSessionEpoch: Math.max(1, value.sessionEpoch),
          releaseId: snapshot.contract.releaseId,
          windowGeneration: identity.windowGeneration,
          generation: identity.generation,
          contentRevision: identity.contentRevision,
        });
      }
    }
    productEpochRef.current = value.sessionEpoch;
    setProductState(value);
    const wasSignedIn = signedInRef.current;
    const previousNotice = sessionNoticeRef.current;
    const unsigned = value.ok && value.enabled && !value.signedIn;
    const noticeSource = intake && source === 'status' && unsigned && sessionActionRef.current === 'logout'
      ? 'logout'
      : source;
    const nextNotice = intake && noticeSource === 'status' && unsigned && previousNotice?.kind === 'expired'
      ? previousNotice : sessionNoticeForResult({
      value,
      source: noticeSource,
      wasSignedIn,
      previous: previousNotice,
    });
    signedInRef.current = Boolean(value.ok && value.signedIn);
    sessionNoticeRef.current = nextNotice;
    setSessionNotice(nextNotice);
    if (source === 'login' && value.ok && value.signedIn) {
      setInvalidMessage('');
    }
    if (!value.ok || unsigned) {
      cancelPendingSearch(); cancelPendingCopy(); setResults([]); setAnnounce(null); announceReleaseRef.current = null;
      setAnnounceInvalid(false);
      setFiltersOpen(false);
      setQueryError(null);
      if (!intake || wasSignedIn || source !== 'status') setInvalidMessage('');
      reportPhase('SEARCH_INPUT');
      if (intake && wasSignedIn && (resultPaneRef.current?.contains(document.activeElement)
        || document.activeElement?.matches('[data-query-scope-toggle]'))) {
        focusQueryInput(false);
      }
    } else if (value.ok && value.signedIn) {
      if (!(sessionActionRef.current && source === 'status')) {
        void refreshAnnounce(value.sessionEpoch);
      }
    }
  }, [
    intake,
    cancelPendingSearch,
    cancelPendingCopy,
    focusQueryInput,
    refreshAnnounce,
    overlayReportIdentity,
    reportOverlayEvent,
    reportPhase,
  ]);

  useEffect(() => {
    const api = intake ? undefined : window.customerAgent?.productAnnounce;
    if (!api) return;
    return api.onInvalidated(value => {
      if (value.sessionEpoch !== productEpochRef.current) return;
      announceGenerationRef.current += 1; announceReleaseRef.current = null;
      const showingQueryContent = searchInFlightRef.current
        || isQueryContentLayoutPhase(phaseRef.current)
        || phaseRef.current === 'COPIED';
      setAnnounce(null); cancelPendingSearch(); cancelPendingCopy(); setResults([]); setPlaceholderValues({});
      lastProductQueryRef.current = null; setHelpStatus('待核实');
      const invalidation = announceInvalidationEffect({
        reason: value.reason,
        sessionBusy: sessionActionRef.current !== null,
        searchInFlight: searchInFlightRef.current,
        showingQueryContent,
      });
      setAnnounceInvalid(invalidation.announceInvalid);
      if (invalidation.errorMessage !== null) {
        setQueryError(invalidation.errorMessage ? { message: invalidation.errorMessage, recovery: 'retry-search' } : null);
      }
      if (invalidation.phase !== null) {
        reportPhase(invalidation.phase);
      }
    });
  }, [intake, cancelPendingCopy, cancelPendingSearch, reportPhase]);

  // 软更新横幅：独立 content-updated，不走 onInvalidated，不清结果。
  useEffect(() => {
    const api = intake ? undefined : window.customerAgent?.productAnnounce;
    if (!api?.onContentUpdated) return undefined;
    return api.onContentUpdated((value) => {
      if (value.sessionEpoch !== productEpochRef.current) return;
      announceReleaseRef.current = value.releaseId;
      setContentUpdatedDomains([...value.unreadDomains]);
      const snapshot = overlaySnapshotRef.current;
      const identity = overlayReportIdentity();
      if (snapshot && identity && snapshot.contract.releaseId !== value.releaseId) {
        void reportOverlayEvent({
          type: 'release-changed',
          releaseId: value.releaseId,
          releaseSequence: value.releaseSeq,
          ...identity,
        });
      }
    });
  }, [intake, overlayReportIdentity, reportOverlayEvent]);

  // 已读：Query 窗可见（非 FOX_IDLE、未收起、非 document.hidden）且横幅停留 ≥1s。
  // 计时器随可见性变化重排：事件到达时窗口若不可见，展开/回到前台后会补排，不会卡住。
  useEffect(() => {
    if (contentUpdatedDomains.length === 0) return undefined;
    let timer: number | null = null;
    const clearTimer = () => {
      if (timer === null) return;
      window.clearTimeout(timer);
      if (contentUpdatedReadTimerRef.current === timer) contentUpdatedReadTimerRef.current = null;
      timer = null;
    };
    const arm = () => {
      clearTimer();
      if (phase === 'FOX_IDLE' || parked || document.hidden) return;
      const domains = [...contentUpdatedDomains];
      timer = window.setTimeout(() => {
        contentUpdatedReadTimerRef.current = null;
        timer = null;
        void window.customerAgent?.productAnnounce?.markRead(domains);
        setContentUpdatedDomains((current) => current.filter((domain) => !domains.includes(domain)));
      }, 1_000);
      contentUpdatedReadTimerRef.current = timer;
    };
    arm();
    document.addEventListener('visibilitychange', arm);
    return () => {
      document.removeEventListener('visibilitychange', arm);
      clearTimer();
    };
  }, [contentUpdatedDomains, parked, phase]);

  // 卸载时清掉在途的已读计时器，避免挂载期排的计时器在卸载后触发 markRead / setState。
  useEffect(() => () => {
    if (contentUpdatedReadTimerRef.current !== null) {
      window.clearTimeout(contentUpdatedReadTimerRef.current);
      contentUpdatedReadTimerRef.current = null;
    }
  }, []);

  const dismissContentUpdated = useCallback(() => {
    if (contentUpdatedDomains.length === 0) return;
    const domains = [...contentUpdatedDomains];
    if (contentUpdatedReadTimerRef.current !== null) {
      window.clearTimeout(contentUpdatedReadTimerRef.current);
      contentUpdatedReadTimerRef.current = null;
    }
    void window.customerAgent?.productAnnounce?.markRead(domains);
    setContentUpdatedDomains([]);
  }, [contentUpdatedDomains]);

  useEffect(() => {
    const product = window.customerAgent?.product;
    if (!product) return;
    let live = true;
    const accept = (value: ProductSessionResult) => { if (live) acceptProductSession(value); };
    const unsubscribe = product.onSessionChanged(accept);
    void product.sessionStatus().then(accept);
    const interval = window.setInterval(() => { void product.sessionStatus().then(accept); }, 10_000);
    return () => { live = false; unsubscribe(); window.clearInterval(interval); };
  }, [acceptProductSession]);

  const sessionAction = useCallback(async (options?: { replace?: boolean }): Promise<ProductSessionResult | null> => {
    const product = window.customerAgent?.product;
    if (!product) return null;
    const signingOut = Boolean(productState?.ok && productState.signedIn);
    if (sessionActionRef.current && (signingOut || !options?.replace)) return null;
    const generation = ++sessionGenerationRef.current;
    if (!signingOut) {
      const waiting = { kind: 'waiting' as const, text: SESSION_NOTICE_TEXT.waiting };
      sessionNoticeRef.current = waiting;
      setSessionNotice(waiting);
    }
    sessionActionRef.current = signingOut ? 'logout' : 'login';
    setSessionBusy(true);
    try {
      const result = await (signingOut ? product.logout() : product.login());
      if (generation !== sessionGenerationRef.current) return null;
      if (result.sessionEpoch < productEpochRef.current) {
        pendingDashboardOpenRef.current = false;
        return null;
      }
      acceptProductSession(result, signingOut ? 'logout' : 'login');
      if (result.ok && result.signedIn && pendingDashboardOpenRef.current) {
        pendingDashboardOpenRef.current = false;
        openDashboardWindowRef.current();
      } else {
        pendingDashboardOpenRef.current = false;
        if (intake && !signingOut && result.ok && result.signedIn) {
          focusQueryInput(false);
        }
      }
      return result;
    } catch {
      if (generation === sessionGenerationRef.current) pendingDashboardOpenRef.current = false;
      return null;
    } finally {
      if (generation === sessionGenerationRef.current) {
        sessionActionRef.current = null;
        setSessionBusy(false);
      }
    }
  }, [acceptProductSession, focusQueryInput, intake, productState]);

  const resetIntakeView = useCallback((expiredError?: QueryError) => {
    cancelPendingSearch(); cancelPendingCopy(); setResults([]);
    if (expiredError && signedInRef.current && queryInteractiveRef.current) {
      setQueryError(expiredError);
      reportPhase('ERROR');
    } else {
      setQueryError(null);
      if (isQueryContentLayoutPhase(phaseRef.current) || phaseRef.current === 'COPIED') reportPhase('RESULTS');
    }
  }, [cancelPendingSearch, cancelPendingCopy, reportPhase]);
  const intakeShops = useIntakeShops(intake, Boolean(productState?.ok && productState.signedIn),
    productState?.sessionEpoch ?? 0, resetIntakeView);
  useEffect(() => {
    if (!intake) return;
    return window.customerAgent?.intakeQuery?.onInvalidated(function invalidateFaqResults({ reason, contextId }) {
      if (contextId !== intakeContextIdRef.current) return;
      searchGenerationRef.current += 1;
      searchInFlightRef.current = false;
      setSearching(false);
      cancelPendingCopy(); setResults([]);
      if (phaseRef.current !== 'FOX_IDLE') {
        switch (reason) {
          case 'invalidated':
            setQueryError({ message: intakeQueryFailure('FORBIDDEN').message, recovery: 'refresh-shops' });
            break;
          case 'expired':
            setQueryError({ message: '资料资格已失效，请重新查询。', recovery: 'retry-search' });
            break;
          case 'facts-expired':
            setQueryError({ message: intakeQueryFailure('FACTS_EXPIRED').message, recovery: 'none' });
            break;
        }
        reportPhase('ERROR');
      }
    });
  }, [intake, cancelPendingCopy, reportPhase]);
  useEffect(() => {
    if (!intake) return;
    return window.customerAgent?.intakeQuery?.onSopCandidates?.(event => {
      if (event.contextId !== intakeContextIdRef.current) return;
      setSopCandidates('candidates' in event && event.candidates.length === 0 ? null : event);
    });
  }, [intake]);

  const faqMenuUnavailable = intakeShops.workflow?.faqAvailable === false;
  const runSearch = useCallback(() => {
    if (intake) {
      if (composingRef.current || searchInFlightRef.current) return;
      const queryText = (inputRef.current?.value ?? query).trim();
      const request = { queryText, contextId: crypto.randomUUID() };
      const showQuestionError = (message: string) => {
        cancelScheduledResultFocus();
        setQueryError(null);
        setInvalidMessage(message);
        reportPhase(filtersOpen && productState?.ok && productState.signedIn ? 'RESULTS' : 'SEARCH_INPUT');
        focusQueryInput(false);
      };
      if (!isIntakeSearchRequest(request)) {
        showQuestionError(queryText ? intakeQueryFailure('VALIDATION').message : EMPTY_QUERY_MESSAGE);
        return;
      }
      if (!(productState?.ok && productState.signedIn)) {
        if (!(productState?.ok && !productState.enabled)) void sessionAction();
        return;
      }
      const api = window.customerAgent?.intakeQuery;
      if (!api) {
        setQueryError({ message: '查询服务暂不可用。', recovery: 'none' });
        reportPhase('ERROR'); return;
      }
      // A session with no query grant has no shops either, so the shop prompt would say the
      // wrong thing: the reason is the missing grant, not an unselected shop.
      if (productState.job?.status === 'resolved' && !productState.job.rights.search) {
        // Trust the projection's own sentence: it distinguishes a closed facts window from a
        // missing grant, and those tell the operator to do different things.
        setResults([]);
        setQueryError({ message: productState.job.notice ?? PERMISSION_DENIAL_MESSAGE, recovery: 'none' });
        reportPhase('ERROR'); return;
      }
      const blocked: QueryError | null = intakeShops.busy
        ? { message: '正在更新查询范围，请稍后查询。', recovery: 'none' }
        : intakeShops.shopId ? null
          : intakeShops.error ?? { message: '请先选择有权限的店铺。', recovery: 'none' };
      if (blocked) {
        if (!intakeShops.busy && !intakeShops.shopId && intakeShops.shops.length > 1) {
          setFiltersOpen(true);
          setLayoutReady(false);
        }
        setQueryError(blocked); reportPhase('ERROR'); return;
      }
      cancelPendingSearch(); cancelPendingCopy(); setResults([]); setQueryError(null); setInvalidMessage('');
      if (sessionNoticeRef.current?.kind === 'success') {
        sessionNoticeRef.current = null;
        setSessionNotice(null);
      }
      pendingScopeRevealRef.current = false;
      if (resultPaneRef.current) resultPaneRef.current.scrollTop = 0;
      const generation = ++searchGenerationRef.current;
      intakeContextIdRef.current = request.contextId;
      searchInFlightRef.current = true; setSearching(true); reportPhase('RESULTS', 0, true);
      void api.search(request).then(result => {
        if (generation !== searchGenerationRef.current) return;
        if (!result.ok) {
          switch (result.code) {
            case 'VALIDATION':
              showQuestionError(result.message);
              return;
            case 'EXPIRED':
              setQueryError({ message: '查询资格已到期，请刷新店铺。', recovery: 'refresh-shops' });
              break;
            case 'FORBIDDEN':
              setQueryError({ message: result.message, recovery: 'refresh-shops' });
              break;
            case 'UNAUTHORIZED':
              acceptProductSession(productFailure('UNAUTHORIZED', productEpochRef.current));
              return;
            case 'STALE':
            case 'UNAVAILABLE':
              setQueryError({ message: result.message, recovery: faqMenuUnavailable ? 'refresh-shops' : 'retry-search' });
              break;
            default:
              setQueryError({ message: result.message, recovery: 'none' });
          }
          reportPhase('ERROR'); return;
        }
        setResults(result.emptyScope ? 'empty-scope' : result.rows);
        reportPhase(result.rows.length ? 'RESULTS' : 'EMPTY', result.rows.length as ResultCount);
      }).catch(() => {
        if (generation === searchGenerationRef.current) {
          setQueryError({ message: '查询服务暂不可用，请重试。', recovery: 'retry-search' });
          reportPhase('ERROR');
        }
      }).finally(() => {
        if (generation === searchGenerationRef.current) { searchInFlightRef.current = false; setSearching(false); }
      });
      return;
    }
    if (window.customerAgent?.product && !(productState?.ok && !productState.enabled)) {
      if (!(productState?.ok && productState.signedIn)) {
        return;
      }
      if (productState.job?.status === 'resolved' && !productState.job.rights.search) {
        setResults([]);
        setQueryError({ message: productState.job.notice ?? PERMISSION_DENIAL_MESSAGE, recovery: 'none' });
        reportPhase('ERROR');
        return;
      }
      const api = window.customerAgent.productSearch;
      const queryText = (inputRef.current?.value ?? query).trim();
      if (!api || !queryText || [...queryText].length > 500) {
        setResults([]); setQueryError({ message: '请输入最多 500 字的客户问题。', recovery: 'none' }); reportPhase('ERROR'); return;
      }
      cancelPendingSearch(); cancelPendingCopy(); setResults([]); setQueryError(null); setInvalidMessage('');
      if (sessionNoticeRef.current?.kind === 'success') {
        sessionNoticeRef.current = null;
        setSessionNotice(null);
      }
      lastProductQueryRef.current = null; setHelpStatus('待核实');
      setReportedScriptIds(new Set());
      setReportError('');
      const generation = ++searchGenerationRef.current; const sessionEpoch = productEpochRef.current;
      searchInFlightRef.current = true; setSearching(true); reportPhase('SEARCH_INPUT', 0, true);
      const search = () => preferenceWriteRef.current.then(() => api.search({
        sessionEpoch, generation, queryText, platform: 'all', platformSource: 'manual',
        productContextType: null, productContextRef: null, productUnscoped: false, parentQueryId: null,
      }));
      const run = window.customerAgent.productAnnounce
        ? refreshAnnounce(sessionEpoch).then(result => { if (!result?.ok || generation !== searchGenerationRef.current) return null; return search(); })
        : search();
      void run.then(result => {
        if (!result || generation !== searchGenerationRef.current || sessionEpoch !== productEpochRef.current) return;
        if (!result.ok) { setQueryError({ message: result.message, recovery: 'retry-search' }); reportPhase('ERROR'); return; }
        if (!('queryId' in result) || result.generation !== generation || result.sessionEpoch !== sessionEpoch) return;
        const items = rankedScriptsFromProductCandidates({
          candidates: result.candidates,
          telemetryStatus: result.telemetryStatus,
          sessionEpoch,
          generation,
          queryId: result.queryId,
        });
        lastProductQueryRef.current = { sessionEpoch, generation, queryId: result.queryId, hitStatus: result.hitStatus };
        setResults(items); reportPhase(items.length ? 'RESULTS' : 'EMPTY', items.length as ResultCount);
      }).catch(() => {
        if (generation === searchGenerationRef.current) { setQueryError({ message: '查询服务暂不可用，请重试', recovery: 'retry-search' }); reportPhase('ERROR'); }
      }).finally(() => { if (generation === searchGenerationRef.current) { searchInFlightRef.current = false; setSearching(false); } });
      return;
    }

    if (searchInFlightRef.current) {
      return;
    }
    const liveQuery = inputRef.current?.value ?? query;
    const trimmed = liveQuery.trim();
    if (!trimmed) {
      setResults([]);
      setCopiedRank(null);
      setInvalidMessage(EMPTY_QUERY_MESSAGE);
      reportPhase('SEARCH_INPUT');
      return;
    }

    if (liveQuery.length > MAX_QUERY_CHARS) {
      setResults([]);
      setCopiedRank(null);
      setInvalidMessage(QUERY_TOO_LONG_MESSAGE);
      reportPhase('SEARCH_INPUT');
      return;
    }

    setInvalidMessage('');
    setQueryError(null);
    cancelPendingCopy();
    cancelScheduledResultFocus();
    reportPhase('SEARCH_INPUT', 0, true);
    searchInFlightRef.current = true;
    setSearching(true);
    setResults([]);
    setReportedScriptIds(new Set());
    setReportError('');
    const generation = ++searchGenerationRef.current;

    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      if (generation !== searchGenerationRef.current) {
        return;
      }
      try {
        const outcome = searchScripts(trimmed);
        if (outcome.status === 'invalid') {
          setResults([]);
          setInvalidMessage(QUERY_TOO_LONG_MESSAGE);
          reportPhase('SEARCH_INPUT');
          return;
        }
        if (outcome.status === 'no-hit') {
          setResults([]);
          reportPhase('EMPTY');
          window.requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
          });
          return;
        }
        setResults(outcome.results);
        reportPhase('RESULTS', outcome.results.length as ResultCount);
      } catch {
        setResults([]);
        setQueryError({ message: '本地检索失败，请重试。', recovery: 'retry-search' });
        reportPhase('ERROR');
      } finally {
        if (generation === searchGenerationRef.current) {
          searchInFlightRef.current = false;
          setSearching(false);
        }
      }
    }, SEARCH_FEEDBACK_MS);
  }, [acceptProductSession, cancelPendingCopy, cancelScheduledResultFocus, filtersOpen, focusQueryInput, query, reportPhase, productState, cancelPendingSearch, refreshAnnounce,
    intake, faqMenuUnavailable, intakeShops.shopId, intakeShops.busy, intakeShops.error, intakeShops.shops.length, sessionAction]);

  const copyScript = useCallback(
    async (script: QueryResult, trigger: HTMLElement | null = null) => {
      if (
        copyInFlightRef.current ||
        phase === 'COPIED' ||
        dismissTimerRef.current !== null
      ) {
        return;
      }
      copyInFlightRef.current = true;
      const copyGeneration = copyGenerationRef.current;
      if (trigger) {
        trigger.focus();
      }

      const api = window.customerAgent;
      const resultCount = results.length as ResultCount;
      const intakeApi = api?.intakeQuery;
      if (!api || (isIntakeRow(script) && !intakeApi)) {
        setQueryError({ message: '复制功能暂不可用。', recovery: 'none' });
        reportPhase('ERROR', resultCount);
        copyInFlightRef.current = false;
        return;
      }

      const showCopyError = (message: string) => {
        setQueryError({ message, recovery: 'retry-copy', result: script });
        reportPhase('ERROR', resultCount);
      };
      setCopying(true);
      try {
        const connected = !!api.product && !(productState?.ok && !productState.enabled);
        const result = isIntakeRow(script) ? await intakeApi?.copy({ key: script.key }) ?? intakeQueryFailure('UNAVAILABLE')
          : connected ? (script.productCopy && api.productSearch
          ? await api.productSearch.copyAdopt({
            ...script.productCopy,
            placeholderValues: adoptedPlaceholderValues(script.placeholderKeys, placeholderValues),
          })
          : { ok: false as const, code: 'STALE' as const, message: '候选已失效，请重新查询' }) : await api.copyText(script.answerText);
        if (copyGeneration !== copyGenerationRef.current) {
          return;
        }
        if (result.ok) {
          setCopiedRank(script.rank);
          const notice = copySuccessErrorMessage(result);
          setQueryError(notice ? { message: notice, recovery: 'none' } : null);
          reportPhase('COPIED', resultCount);
          dismissTimerRef.current = window.setTimeout(() => {
            dismissTimerRef.current = null;
            if (copyGeneration === copyGenerationRef.current) {
              void window.customerAgent?.dismiss(true);
            }
          }, COPY_FEEDBACK_MS);
          return;
        }
        if ('code' in result && result.code !== 'CLIPBOARD_FAILED') {
          if (isIntakeRow(script)) {
            if (result.code === 'UNAUTHORIZED') {
              acceptProductSession(productFailure('UNAUTHORIZED', productEpochRef.current));
              return;
            }
            if (result.code === 'UNAVAILABLE') {
              showCopyError('复制服务暂不可用，请重试。');
              return;
            }
            setResults([]);
            const recovery = result.code === 'EXPIRED' || result.code === 'FORBIDDEN'
              ? 'refresh-shops' : result.code === 'STALE' ? 'retry-search' : 'none';
            const message = result.code === 'EXPIRED' ? '查询资格已到期，请刷新店铺。' : result.message;
            setQueryError({ message, recovery });
            reportPhase('ERROR');
            return;
          }
          setQueryError({ message: result.message, recovery: 'retry-search' });
          reportPhase('ERROR', resultCount);
          return;
        }
        showCopyError(result.message || '复制失败，请重试');
      } catch {
        if (copyGeneration !== copyGenerationRef.current) {
          return;
        }
        showCopyError('复制失败，请重试');
      } finally {
        if (copyGeneration === copyGenerationRef.current) {
          copyInFlightRef.current = false;
          setCopying(false);
        }
      }
    },
    [acceptProductSession, phase, reportPhase, results.length, placeholderValues, productState],
  );

  const openDashboardWindow = useCallback(() => {
    const retrying = queryError?.recovery === 'retry-dashboard';
    const searchGeneration = searchGenerationRef.current;
    const copyGeneration = copyGenerationRef.current;
    const isCurrent = () => searchGeneration === searchGenerationRef.current && copyGeneration === copyGenerationRef.current;
    const request = window.customerAgent?.openDashboard();
    const failOpen = (): void => {
      if (!isCurrent()) return;
      setQueryError({ message: '工作台未打开，请重试。查询窗口仍保持可用。', recovery: 'retry-dashboard' });
      reportPhase('ERROR', results.length as ResultCount);
    };
    if (!request) {
      failOpen();
      return;
    }
    void Promise.resolve(request).then((result) => {
      if (!result || result.ok !== true) {
        failOpen();
        return;
      }
      if (retrying && isCurrent() && phaseRef.current === 'ERROR') {
        setQueryError(null);
        const resultCount = results.length as ResultCount;
        reportPhase(resultCount > 0 ? 'RESULTS' : 'SEARCH_INPUT', resultCount);
      }
    }).catch(() => {
      failOpen();
    });
  }, [queryError?.recovery, reportPhase, results.length]);
  openDashboardWindowRef.current = openDashboardWindow;

  const openDashboard = useCallback(() => {
    const product = window.customerAgent?.product;
    const productReady = Boolean(product && !(productState?.ok && !productState.enabled));
    if (productReady && !(productState?.ok && productState.signedIn)) {
      pendingDashboardOpenRef.current = true;
      void sessionAction().catch(() => {
        pendingDashboardOpenRef.current = false;
      });
      return;
    }
    pendingDashboardOpenRef.current = false;
    openDashboardWindow();
  }, [openDashboardWindow, productState, sessionAction]);

  useEffect(() => {
    let cancelled = false;
    const allergyHit = !intake && (phase === 'RESULTS' || phase === 'COPIED')
      && results.length > 0
      && isAllergySopEntry(compactQueryText(query));
    if (!allergyHit) {
      setSopEntryVisible(false);
      setSopEntryResume(false);
      setSopEntryError(null);
      return undefined;
    }
    const api = window.customerAgent?.sopWindow;
    if (!api?.entryAvailable) {
      setSopEntryVisible(false);
      setSopEntryResume(false);
      return undefined;
    }
    void api.entryAvailable().then((ok) => {
      if (!cancelled) {
        setSopEntryVisible(ok === true);
      }
    }).catch(() => {
      if (!cancelled) {
        setSopEntryVisible(false);
      }
    });
    void api.resumeAvailable?.().then((ok) => {
      if (!cancelled) {
        setSopEntryResume(ok === true);
      }
    }).catch(() => {
      if (!cancelled) {
        setSopEntryResume(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [intake, phase, query, results.length]);

  useEffect(() => {
    const onFocus = () => {
      const resume = intake ? undefined : window.customerAgent?.sopWindow?.resumeAvailable;
      if (!resume) {
        return;
      }
      void resume().then((ok) => {
        setSopEntryResume(ok === true);
      }).catch(() => {
        setSopEntryResume(false);
      });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [intake]);

  const openAllergySop = useCallback(() => {
    const api = window.customerAgent?.sopWindow;
    if (!api || sopEntryBusy) {
      setSopEntryError(SOP_OPEN_FAILURE_MESSAGE);
      return;
    }
    setSopEntryBusy(true);
    setSopEntryError(null);
    void api.open(ALLERGY_SOP_SCENE_ID).then((result) => {
      if (!result.ok) {
        setSopEntryError(SOP_OPEN_FAILURE_MESSAGE);
        return;
      }
      setSopEntryResume(true);
    }).catch(() => {
      setSopEntryError(SOP_OPEN_FAILURE_MESSAGE);
    }).finally(() => {
      setSopEntryBusy(false);
    });
  }, [sopEntryBusy]);

  const loadIntakeShops = intakeShops.load;
  const retry = () => {
    switch (queryError?.recovery) {
      case 'refresh-shops':
        setFiltersOpen(true);
        void loadIntakeShops();
        focusQueryInput(false);
        break;
      case 'retry-dashboard':
        openDashboard();
        break;
      case 'retry-copy':
        void copyScript(queryError.result);
        break;
      case 'retry-search':
        runSearch();
        break;
    }
  };

  const dismiss = useCallback(() => {
    void window.customerAgent?.dismiss(true);
  }, []);

  const runHelp = useCallback(async (action: HelpAction, openedStatus: HelpStatus, failedMessage: string) => {
    const last = lastProductQueryRef.current;
    const api = window.customerAgent?.productHelp;
    if (!last || last.hitStatus !== 'no_hit' || !api || helpInFlightRef.current) return;
    helpInFlightRef.current = true;
    try {
      const result = await api.escalate({
        sessionEpoch: last.sessionEpoch, generation: last.generation, queryId: last.queryId, action,
      });
      if (lastProductQueryRef.current?.queryId !== last.queryId) return;
      if (!result.ok) { setQueryError({ message: result.message, recovery: 'none' }); return; }
      if (!result.opened) { setQueryError({ message: failedMessage, recovery: 'none' }); return; }
      setQueryError(null);
      setHelpStatus(openedStatus);
    } finally {
      helpInFlightRef.current = false;
    }
  }, []);

  const copyContact = useCallback(() => {
    void runHelp('copy_contact', '已复制联系方式', '联系方式未复制');
  }, [runHelp]);

  const openHelp = useCallback(() => {
    void runHelp('open_feishu', '已打开入口', '入口未打开');
  }, [runHelp]);

  const leaveNoHit = useCallback(() => {
    recordNoHitExit();
    dismiss();
  }, [dismiss, recordNoHitExit]);

  const moveQuery = (dx: number, dy: number, finished: boolean) => {
    const identity = overlayReportIdentity();
    if (identity) void window.customerAgent?.moveFoxBy(dx, dy, finished, undefined, identity);
  };
  const drag = useWindowDrag(moveQuery, dismiss);
  const surfaceDrag = useWindowDrag(moveQuery, () => {});
  const noteQueryInteraction = () => {
    cancelScheduledInputFocus();
    if (openingRef.current) openingUserInteractionRef.current = true;
  };

  useLayoutEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (parked || closing || !queryInteractiveRef.current) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        dismiss();
        return;
      }
      if (
        phase !== 'RESULTS' ||
        (intake && !layoutReady) ||
        searchInFlightRef.current ||
        searching ||
        copying ||
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isImeComposing(event) ||
        isInteractiveTarget(event.target)
      ) {
        return;
      }
      const rank = resultCopyRankFromKey(event.code, event.key);
      if (rank === null) {
        return;
      }
      const script = results.find(result => result.rank === rank);
      if (!script || !hasResultCopyShortcut(script)) {
        return;
      }
      event.preventDefault();
      void copyScript(script);
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [closing, copyScript, copying, dismiss, intake, layoutReady, parked, phase, results, searching]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (parked || closing || !queryInteractiveRef.current) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
      return;
    }
    if (composingRef.current || !shouldSubmitOnEnter(event)) {
      return;
    }
    event.preventDefault();
    runSearch();
  };

  const expanded = isQueryContentLayoutPhase(phase) || phase === 'COPIED';
  useLayoutEffect(() => {
    if (!expanded || !filtersOpen || parked || closing) {
      pendingScopeRevealRef.current = false;
    }
    if (!pendingScopeRevealRef.current || !layoutReady || opening) return;
    pendingScopeRevealRef.current = false;
    const pane = resultPaneRef.current;
    const shop = scopeShopRef.current;
    if (!pane || !shop) return;

    const paneBottom = pane.getBoundingClientRect().top + pane.clientTop + pane.clientHeight;
    const overflow = shop.getBoundingClientRect().bottom - paneBottom;
    if (overflow > 0) pane.scrollTop += Math.ceil(overflow);
  }, [closing, expanded, filtersOpen, layoutReady, opening, parked]);

  const intakeScope = intake ? describeIntakeQueryScope(intakeShops) : null;
  const showIntakeFilterError = Boolean(intakeShops.error && (phase !== 'ERROR' || !errorMessage));
  const manualSopControl = manualSop ? <SopQueryEntry entry={manualSop} /> : null;
  const showQueryResizeGrip = expanded && phase !== 'COPIED' && !parked && !opening && !closing
    && (!intake || (!searching && layoutReady));
  const scopeKeys = [...new Set(results.flatMap((row) => isIntakeRow(row) ? [] : row.placeholderKeys ?? []))];
  const showScopeFields = Boolean(
    window.customerAgent?.productSearch
    && productState?.ok
    && productState.enabled
    && scopeKeys.length > 0,
  );
  const showProductSession = Boolean(
    window.customerAgent?.product && !(productState?.ok && !productState.enabled),
  );

  const applyQueryResizeAck = useCallback((
    ack: QueryLayoutAck | null | undefined,
    request: { sessionId: number; sequence: number },
    identity: OverlayReportIdentity,
  ) => {
    if (!acceptQueryLayoutAck({
      ack,
      requestSessionId: request.sessionId,
      requestSequence: request.sequence,
      minSequence: lastAppliedLayoutSequenceRef.current,
      activeSessionId: activeHandoffIdRef.current || request.sessionId,
      currentPhase: phaseRef.current,
      currentResultCount: resultCountRef.current,
    }) || !ack) {
      return;
    }
    lastAppliedLayoutSequenceRef.current = ack.sequence;
    layoutSequenceRef.current = Math.max(layoutSequenceRef.current, ack.sequence);
    setResizeEdge(ack.resizeEdge);
    setQueryHeight(ack.height);
    setQueryWidth(ack.width);
    window.requestAnimationFrame(() => {
      void reportOverlayEvent({
        type: 'frame-observed',
        commandId: ack.sequence,
        commandType: 'layout',
        target: 'query',
        ...identity,
      });
    });
  }, [reportOverlayEvent]);

  const releaseQueryResizeCapture = useCallback((pointerId: number | null) => {
    const grip = resizeGripRef.current;
    if (pointerId === null || !grip) {
      return;
    }
    try {
      if (grip.hasPointerCapture?.(pointerId)) {
        grip.releasePointerCapture(pointerId);
      }
    } catch {
      // Capture may already have been released by the host.
    }
  }, []);

  const queryResizeDelta = useCallback((event: { screenX: number; screenY: number }): QueryResizeDelta => ({
    deltaX: Math.round(event.screenX - resizeOriginRef.current.x),
    deltaY: Math.round(event.screenY - resizeOriginRef.current.y),
  }), []);

  const finishQueryResize = useCallback((
    kind: 'end' | 'cancel',
    pointer?: { pointerId: number; screenX: number; screenY: number },
    alreadyLost = false,
  ) => {
    if (resizeFinishedRef.current || (pointer && resizePointerRef.current !== pointer.pointerId)) {
      return;
    }
    resizeFinishedRef.current = true;
    if (resizeFrameRef.current !== null) {
      window.cancelAnimationFrame(resizeFrameRef.current);
      resizeFrameRef.current = null;
    }
    const captured = resizePointerRef.current;
    resizePointerRef.current = null;
    if (!alreadyLost) {
      releaseQueryResizeCapture(captured);
    }

    const identity = overlayReportIdentity();
    if (!identity || activeHandoffIdRef.current <= 0) {
      return;
    }
    const request = { sessionId: activeHandoffIdRef.current, sequence: ++layoutSequenceRef.current, identity };
    const operation = kind === 'end'
      ? { ...request, type: kind, ...(pointer && !alreadyLost ? queryResizeDelta(pointer) : resizeDeltaRef.current) }
      : { ...request, type: kind };
    void window.customerAgent?.resizeQuery?.(operation)
      .then((ack) => applyQueryResizeAck(ack, request, identity))
      .catch(() => undefined);
  }, [applyQueryResizeAck, overlayReportIdentity, queryResizeDelta, releaseQueryResizeCapture]);

  const startQueryResize = (event: React.PointerEvent<HTMLDivElement>, direction: WindowResizeDirection) => {
    if (!showQueryResizeGrip || (typeof event.button === 'number' && event.button !== 0) || !resizeFinishedRef.current) {
      return;
    }
    const identity = overlayReportIdentity();
    const api = window.customerAgent?.resizeQuery;
    if (!identity || !api) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    resizeGripRef.current = event.currentTarget;
    resizeFinishedRef.current = false;
    resizePointerRef.current = event.pointerId;
    resizeOriginRef.current = { x: event.screenX, y: event.screenY };
    resizeDeltaRef.current = { deltaX: 0, deltaY: 0 };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const request = { sessionId: activeHandoffIdRef.current, sequence: ++layoutSequenceRef.current, identity };
    void api({ ...request, type: 'begin', direction })
      .then((ack) => applyQueryResizeAck(ack, request, identity))
      .catch(() => undefined);
  };

  const moveQueryResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (resizeFinishedRef.current || resizePointerRef.current !== event.pointerId) {
      return;
    }
    if (typeof event.buttons === 'number' && (event.buttons & 1) === 0) {
      finishQueryResize('cancel', event);
      return;
    }
    // Normalize fractional screen coordinates from a scaled display before IPC.
    resizeDeltaRef.current = queryResizeDelta(event);
    if (resizeFrameRef.current !== null) {
      return;
    }
    resizeFrameRef.current = window.requestAnimationFrame(() => {
      resizeFrameRef.current = null;
      const identity = overlayReportIdentity();
      if (resizeFinishedRef.current || !identity) {
        return;
      }
      const request = { sessionId: activeHandoffIdRef.current, sequence: ++layoutSequenceRef.current, identity };
      void window.customerAgent?.resizeQuery?.({ ...request, type: 'update', ...resizeDeltaRef.current })
        .then((ack) => applyQueryResizeAck(ack, request, identity))
        .catch(() => undefined);
    });
  };

  const handleQueryResizeKey = (event: React.KeyboardEvent<HTMLDivElement>, axis: 'width' | 'height') => {
    const identity = overlayReportIdentity();
    if (!identity) {
      return;
    }
    const { key, shiftKey } = event;
    const request = { sessionId: activeHandoffIdRef.current, sequence: layoutSequenceRef.current + 1, identity };
    const action: QueryResizeRequest | null = axis === 'height' && (key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End')
      ? { ...request, type: 'keyboard', axis, key, shiftKey }
      : axis === 'width' && (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End')
        ? { ...request, type: 'keyboard', axis, key, shiftKey }
        : null;
    if (!action) {
      return;
    }
    event.preventDefault();
    layoutSequenceRef.current = request.sequence;
    void window.customerAgent?.resizeQuery?.(action)
      .then((ack) => applyQueryResizeAck(ack, request, identity))
      .catch(() => undefined);
  };

  useEffect(() => {
    const abort = () => finishQueryResize('cancel');
    const onWindowPointerUp = (event: PointerEvent) => finishQueryResize('end', event);
    const onWindowPointerCancel = (event: PointerEvent) => finishQueryResize('cancel', event);
    window.addEventListener('blur', abort);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
    return () => {
      window.removeEventListener('blur', abort);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('pointercancel', onWindowPointerCancel);
      abort();
    };
  }, [finishQueryResize]);

  useEffect(() => {
    if (!showQueryResizeGrip) {
      finishQueryResize('cancel');
    }
  }, [finishQueryResize, showQueryResizeGrip]);

  const foxVisualState = queryFoxVisualState(searching, phase);

  return (
    <div
      className={queryShellClassName({
        expanded,
        parked,
        opening,
        closing,
        layoutReady,
      })}
      style={queryHandoffCssVars({
        geometry: handoffGeometry,
        foxTransform: handoffFoxTransform,
        anchor,
      })}
      ref={shellRef}
      data-testid="query-shell"
      data-phase={phase}
      data-window-role="query"
      data-anchor={anchor}
      data-layout-ready={layoutReady ? 'true' : 'false'}
      data-resize-edge={resizeEdge}
      data-parked={parked ? 'true' : 'false'}
      data-opening={opening ? 'true' : 'false'}
      data-closing={closing ? 'true' : 'false'}
      data-open-duration-ms={QUERY_OPEN_DURATION_MS}
      data-close-duration-ms={QUERY_CLOSE_DURATION_MS}
      data-handoff-id={activeHandoffIdRef.current}
      data-window-generation={overlaySnapshotRef.current?.windowGeneration ?? 0}
      data-query-height={queryHeight}
      data-query-width={queryWidth}
      aria-busy={searching}
      onPointerDownCapture={noteQueryInteraction}
      onKeyDownCapture={noteQueryInteraction}
      onPointerDown={event => {
        const target = event.target;
        if (!queryInteractiveRef.current || !(target instanceof Element)
          || target.closest('button, input, textarea, select, a, summary, label, .answer-text, .query-resize-grip')
          || isInteractiveTarget(target)) return;
        const pane = resultPaneRef.current;
        if (pane && target === pane && event.clientX - pane.getBoundingClientRect().left >= pane.clientWidth) return;
        surfaceDrag.onPointerDown(event);
      }}
      onPointerMove={surfaceDrag.onPointerMove}
      onPointerUp={surfaceDrag.onPointerUp}
      onPointerCancel={surfaceDrag.onPointerCancel}
      onLostPointerCapture={surfaceDrag.onLostPointerCapture}
    >
      <div
        className="glass-shell"
        onAnimationEnd={(event) => {
          if (event.target !== event.currentTarget) {
            return;
          }
          if (event.animationName === 'query-shell-unfold') {
            finishOpening();
          }
          if (event.animationName === 'query-shell-fold') {
            flushSync(() => {
              setParked(true);
              setClosing(false);
            });
            const report = handoffReportRef.current;
            if (report) {
              if (closeFrameReportedRef.current === report.handoffId) {
                reportHandoffMilestone(report.handoffId, 'close-finished', report.identity);
              } else {
                reportCloseFrameAndMilestone(report.handoffId);
              }
            }
          }
        }}
      >
        <div className="glass-surface" aria-hidden="true" />
        <QueryCapsule
          intake={intake}
          scopeControl={intakeScope ? {
            context: intakeScope.context,
            description: intakeScope.description,
            panelId: INTAKE_FILTER_PANEL_ID,
            open: filtersOpen && expanded,
            onToggle: () => {
              const nextOpen = !expanded || !filtersOpen;
              pendingScopeRevealRef.current = nextOpen;
              setFiltersOpen(nextOpen);
              if (nextOpen && resultPaneRef.current) resultPaneRef.current.scrollTop = 0;
              if (!expanded) {
                reportPhase('RESULTS');
              } else if (filtersOpen && phase === 'RESULTS' && !intakeContextIdRef.current
                && !intakeShops.error && !intakeShops.busy) {
                reportPhase('SEARCH_INPUT');
              } else {
                setLayoutReady(false);
              }
            },
          } : undefined}
          manualSopControl={!expanded ? manualSopControl : null}
          manualSopError={!expanded ? manualSopError : undefined}
          productControl={showProductSession ? (
            <QuerySessionControl
              busy={sessionBusy}
              signedIn={signedInSession !== null}
              label={signedInSession ? sessionEntryLabel(signedInSession) : ''}
              title={signedInSession
                ? `${sessionEntryLabel(signedInSession)} · 到期 ${signedInSession.expiresAt}`
                : '登录后查询话术'}
              unsignedLabel={SESSION_ENTRY_UNSIGNED_LABEL}
              onClick={() => { void sessionAction({ replace: true }); }}
            />
          ) : null}
          foxVisualState={foxVisualState}
          foxDrag={drag}
          deepThinkingDescription={DEEP_THINKING_DESCRIPTION}
          smartEnabled={smartEnabled}
          query={query}
          inputRef={inputRef}
          invalidMessage={invalidMessage}
          sessionNotice={sessionNotice}
          searching={searching}
          scopePending={intake && intakeShops.busy}
          signedIn={Boolean(productState?.ok && productState.signedIn)}
          inputIdle={parked || closing}
          onCancelScheduledResultFocus={cancelScheduledResultFocus}
          onCancelScheduledInputFocus={cancelScheduledInputFocus}
          onChangeQuery={changeQuery}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={onKeyDown}
          onOpenDashboard={openDashboard}
          onToggleSmartRetrieval={() => {
            const next = !smartEnabled;
            setSmartEnabled(next);
            cancelPendingSearch();
            const write = window.customerAgent?.productSearch?.setRetrievalPreference?.({ smartEnabled: next })
              .then((preference) => {
                setSmartEnabled(preference.smartEnabled);
              })
              .catch(() => {
                setSmartEnabled(!next);
              });
            preferenceWriteRef.current = write ?? Promise.resolve();
          }}
          onSearch={runSearch}
        />

        {shortcutWarning !== null ? (
          <p ref={shortcutBannerRef} className="shortcut-banner" data-testid="shortcut-fallback">
            {shortcutWarning}
          </p>
        ) : null}
        <QueryAnnounceBanner
          invalid={announceInvalid}
          domains={contentUpdatedDomains}
          contentUpdatedBannerRef={contentUpdatedBannerRef}
          onDismiss={dismissContentUpdated}
        />

        {expanded ? (
          <QueryResultsPane
            contextControls={intakeScope ? (filtersOpen || showIntakeFilterError ? (
              <IntakeQueryFilters state={intakeShops} scope={intakeScope} signedIn={signedInSession !== null}
                open={filtersOpen} shopControlRef={scopeShopRef} showError={showIntakeFilterError} onLayoutChange={() => setLayoutReady(false)} />
            ) : undefined) : showScopeFields ? (
              <QueryScopeFields
                keys={scopeKeys}
                values={placeholderValues}
                disabled={copying}
                onChange={(key, value) => {
                  setPlaceholderValues((current) => ({ ...current, [key]: value }));
                }}
              />
            ) : undefined}
            intake={intake ? { contextId: intakeContextIdRef.current, event: sopCandidates, manualEntry: manualSopControl, manualError: manualSopError,
              emptyScope: resultState === 'empty-scope',
              onClearFilters: intakeShops.productIds.length || intakeShops.scenarioIds.length ? () => {
                pendingScopeRevealRef.current = true;
                setFiltersOpen(true);
                if (resultPaneRef.current) resultPaneRef.current.scrollTop = 0;
                cancelScheduledResultFocus();
                focusQueryInput(false);
                void intakeShops.selectConditions({ productIds: [], scenarioIds: [] });
              } : undefined,
              onLayoutChange: handleIntakeLayoutChange,
              onEditQuestion: () => {
                cancelScheduledResultFocus();
                focusQueryInput();
              } } : undefined}
            phase={phase}
            resultPaneRef={resultPaneRef}
            statusBannerRef={statusBannerRef}
            resultContentRef={resultContentRef}
            errorMessage={errorMessage}
            results={results}
            copying={copying}
            copiedRank={copiedRank}
            helpStatus={helpStatus}
            sopEntryVisible={sopEntryVisible}
            sopEntryBusy={sopEntryBusy}
            sopEntryError={sopEntryError}
            sopEntryResume={sopEntryResume}
            onOpenSop={openAllergySop}
            reportedScriptIds={reportedScriptIds}
            reportError={reportError}
            onReportInaccuracy={(script) => {
              const last = lastProductQueryRef.current;
              const sessionKey = last?.queryId ?? `local:${searchGenerationRef.current}`;
              const report = window.customerAgent?.productSearch?.reportInaccuracy;
              const markLocal = () => {
                setReportedScriptIds((current) => {
                  const seenKeys = new Set(
                    [...current].map((scriptId) => inaccuracyReportKey({ sessionKey, scriptId })),
                  );
                  if (!shouldAcceptInaccuracyReport({
                    sessionKey,
                    scriptId: script.scriptId,
                    seenKeys,
                  })) {
                    return current;
                  }
                  const next = new Set(current);
                  next.add(script.scriptId);
                  return next;
                });
              };
              setReportError('');
              if (last && (!report || !PRODUCT_QUERY_UUID.test(last.queryId))) {
                setReportError('话术反馈未记录，请联系话术师。');
                return;
              }
              if (report && last) {
                void report({
                  sessionEpoch: last.sessionEpoch,
                  generation: last.generation,
                  queryId: last.queryId,
                  scriptId: script.scriptId,
                  rank: script.rank,
                }).then((result) => {
                  if (lastProductQueryRef.current !== last) return;
                  if (result.ok && result.recorded) markLocal();
                  else setReportError(result.ok ? '话术反馈未记录，请联系话术师。' : '话术反馈结果未确认，请联系话术师。');
                }).catch(() => {
                  if (lastProductQueryRef.current === last) setReportError('话术反馈结果未确认，请联系话术师。');
                });
                return;
              }
              markLocal();
            }}
            onRetry={queryError && queryError.recovery !== 'none' ? retry : undefined}
            retryLabel={queryError?.recovery === 'refresh-shops' ? '刷新店铺' : undefined}
            onCopy={(item, trigger) => {
              void copyScript(item, trigger);
            }}
            onCopyContact={!intake && window.customerAgent?.productHelp ? copyContact : undefined}
            onOpenHelp={!intake && window.customerAgent?.productHelp ? openHelp : undefined}
            onLeaveNoHit={!intake && window.customerAgent?.productHelp ? leaveNoHit : undefined}
          />
        ) : null}
        {showQueryResizeGrip ? (
          <QueryResizeGrip
            edge={resizeEdge}
            height={queryHeight}
            width={queryWidth}
            onPointerDown={startQueryResize}
            onPointerMove={moveQueryResize}
            onFinish={finishQueryResize}
            onKeyDown={handleQueryResizeKey}
          />
        ) : null}
      </div>
    </div>
  );
}
