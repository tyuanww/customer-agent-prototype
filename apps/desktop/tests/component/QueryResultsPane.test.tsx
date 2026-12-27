import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { COPY_SUCCESS_MESSAGE } from '../../src/shared/contracts';
import { QueryResultsPane } from '../../src/renderer/features/search/QueryResultsPane';
import {
  FORBIDDEN_INACCURACY_STATUS_PHRASES,
  SCRIPT_INACCURACY_ACTION_LABEL,
  SCRIPT_INACCURACY_RECORDED_STATUS,
} from '../../src/renderer/features/search/query-view';
import type { RankedScript } from '../../src/renderer/features/search/types';
import type { IntakeQueryRow, IntakeSopCandidatesEvent } from '../../src/shared/content-intake-query';

const { getByTestId, queryByTestId, getByRole, queryByRole, getByText, queryByText } = screen;

function rankedScript(overrides: Partial<RankedScript> = {}): RankedScript {
  return {
    scriptId: 'syn-prod-001',
    rank: 1,
    domain: '产品',
    questionVariants: ['澄芽氨基酸洁面怎么用'],
    answerText: '合成话术正文',
    platform: '私域企微',
    scopeLabel: '日常清洁 · 合成演示',
    riskLevel: 'low',
    effectiveFrom: '2026-01-01',
    effectiveTo: '2099-12-31',
    score: 1,
    matchKind: 'exact',
    matchLabel: '精确问法',
    ...overrides,
  };
}

function paneProps() {
  return {
    phase: 'EMPTY', resultPaneRef: null, statusBannerRef: null, resultContentRef: null,
    errorMessage: '', results: [], copying: false, copiedRank: null, onCopy: vi.fn(),
  } satisfies ComponentProps<typeof QueryResultsPane>;
}

function renderResults(...results: RankedScript[]) {
  const props = { ...paneProps(), results, onRetry: vi.fn() };
  const { rerender } = render(<QueryResultsPane {...props} phase="RESULTS" />);
  return { props, rerender };
}

describe('FAQ manual Feishu contact guidance', () => {
  const message = '打开飞书，进入客服飞书群，联系值班话术师。';
  const emptyContactLabel = '联系话术师';
  const resultsContactLabel = '以上话术都不适用？联系话术师';
  const result: IntakeQueryRow = {
    kind: 'intake', key: 'faq-key', rank: 1, title: '合成问句', answerText: '合成话术正文',
    applicabilityNote: '', riskNote: '', releaseId: 'r1', validUntil: '2099-01-01T00:00:00Z',
  };

  function intakeProps(event: IntakeSopCandidatesEvent | null = null) {
    return {
      ...paneProps(), onOpenHelp: vi.fn(),
      intake: {
        contextId: 'fixture', event, emptyScope: false, manualEntry: <button type="button">手动打开流程</button>,
        onEditQuestion: vi.fn(), onLayoutChange: vi.fn(),
      },
    } satisfies ComponentProps<typeof QueryResultsPane>;
  }

  it('reveals the manual next step on demand and keeps editing and manual SOP available', async () => {
    const user = userEvent.setup();
    const props = intakeProps();
    render(<QueryResultsPane {...props} />);

    expect(getByText(message)).not.toBeVisible();
    expect(getByRole('button', { name: '手动打开流程' })).toBeVisible();
    const contact = getByText(emptyContactLabel, { exact: true });
    await user.click(contact);
    expect(getByText(message)).toBeVisible();
    expect(contact).toHaveFocus();
    await waitFor(() => expect(props.intake.onLayoutChange).toHaveBeenCalled());
    expect(queryByRole('link')).not.toBeInTheDocument();
    await user.click(getByRole('button', { name: '修改问句' }));
    expect(props.intake.onEditQuestion).toHaveBeenCalledOnce();
    expect(props.onOpenHelp).not.toHaveBeenCalled();
  });

  it.each<IntakeSopCandidatesEvent>([
    { contextId: 'fixture', status: 'searching' },
    { contextId: 'fixture', candidates: [{ key: 'fixture-sop', label: '合成办理流程' }] },
  ])('keeps the FAQ contact action available while SOP discovery runs or finds a process', event => {
    render(<QueryResultsPane {...intakeProps(event)} />);

    expect(getByText(emptyContactLabel, { exact: true })).toBeVisible();
    expect(getByRole('button', { name: '手动打开流程' })).toBeVisible();
  });

  it('lets agents decline all candidates without affecting copy and resets for the next query', async () => {
    const user = userEvent.setup();
    const props = intakeProps();
    const { rerender } = render(<QueryResultsPane {...props} phase="RESULTS" results={[result]} />);

    expect(getByText(message)).not.toBeVisible();
    await user.click(getByText(resultsContactLabel, { exact: true }));
    expect(getByText(message)).toBeVisible();
    await user.click(getByRole('button', { name: '复制话术' }));
    expect(props.onCopy).toHaveBeenCalledExactlyOnceWith(result, expect.any(HTMLButtonElement));
    expect(props.onOpenHelp).not.toHaveBeenCalled();

    rerender(<QueryResultsPane {...props} intake={{ ...props.intake, contextId: 'next' }} phase="RESULTS" results={[result]} />);
    expect(getByText(message)).not.toBeVisible();
  });

  it.each(['SEARCH_INPUT', 'RESULTS', 'ERROR', 'COPIED'] as const)('withholds the new contact action in %s without a current successful result', phase => {
    render(<QueryResultsPane {...intakeProps()} phase={phase}
      results={phase === 'COPIED' || phase === 'ERROR' ? [result] : []} />);

    expect(queryByText(emptyContactLabel, { exact: true })).not.toBeInTheDocument();
    expect(queryByText(resultsContactLabel, { exact: true })).not.toBeInTheDocument();
    expect(queryByText(message)).not.toBeInTheDocument();
  });

  it('keeps the old help entry in the legacy no-hit state', () => {
    render(<QueryResultsPane {...intakeProps()} intake={undefined} />);

    expect(getByRole('button', { name: '打开求助入口' })).toBeVisible();
    expect(queryByText(emptyContactLabel, { exact: true })).not.toBeInTheDocument();
  });
});

describe('QueryResultsPane script inaccuracy report', () => {
  function expectReportRecorded() {
    expect(getByTestId('report-status-1')).toHaveTextContent(SCRIPT_INACCURACY_RECORDED_STATUS);
  }

  function expectNoProcessingClaim() {
    for (const phrase of FORBIDDEN_INACCURACY_STATUS_PHRASES) {
      expect(getByTestId('result-content').textContent).not.toContain(phrase);
    }
  }

  it('does not show the inaccuracy control on empty results', () => {
    render(<QueryResultsPane {...paneProps()} onRetry={vi.fn()} onCopyContact={vi.fn()}
      onOpenHelp={vi.fn()} onLeaveNoHit={vi.fn()} />);

    expect(getByTestId('no-hit')).toBeInTheDocument();
    expect(queryByTestId('report-inaccuracy-button-1')).not.toBeInTheDocument();
    expect(queryByTestId('copy-button-1')).not.toBeInTheDocument();
  });

  it('shows a hairline report control on result cards, including high-risk scripts', () => {
    renderResults(rankedScript({ scriptId: 'syn-after-002', riskLevel: 'high' }), rankedScript({ rank: 2 }));

    const leadReport = getByTestId('report-inaccuracy-button-1');
    expect(leadReport).toHaveTextContent(SCRIPT_INACCURACY_ACTION_LABEL);
    expect(leadReport).toHaveClass('retry-btn');
    expect(leadReport).not.toHaveClass('copy-btn');
    expect(getByTestId('report-inaccuracy-button-2')).toHaveClass('retry-btn');
    expect(getByTestId('risk-1')).toHaveTextContent('高风险');
    expect(getByTestId('copy-button-1')).toHaveClass('copy-btn');
    expect(getByTestId('copy-button-1')).toHaveTextContent('复制话术');
    expect(queryByTestId('report-status-1')).not.toBeInTheDocument();
  });

  it('records a local inaccuracy report without claiming it was processed or sent', async () => {
    const user = userEvent.setup();
    const { props } = renderResults(rankedScript({ scriptId: 'syn-after-002', riskLevel: 'high' }));

    await user.click(getByTestId('report-inaccuracy-button-1'));

    expectReportRecorded();
    expect(getByTestId('report-inaccuracy-button-1')).toBeDisabled();
    expect(props.onCopy).not.toHaveBeenCalled();
    expect(queryByTestId('toast')).not.toBeInTheDocument();
    expectNoProcessingClaim();
  });

  it('keeps copy success as 已复制 after an inaccuracy report', async () => {
    const user = userEvent.setup();
    const script = rankedScript();
    const { props, rerender } = renderResults(script);

    await user.click(getByTestId('report-inaccuracy-button-1'));
    expectReportRecorded();
    await user.click(getByTestId('copy-button-1'));
    expect(props.onCopy).toHaveBeenCalledExactlyOnceWith(script, expect.any(HTMLButtonElement));

    rerender(<QueryResultsPane {...props} phase="COPIED" copying copiedRank={1} />);

    expect(getByTestId('toast')).toHaveTextContent(COPY_SUCCESS_MESSAGE);
    expect(getByTestId('copy-button-1')).toHaveTextContent(COPY_SUCCESS_MESSAGE);
    expectReportRecorded();
    expectNoProcessingClaim();
  });
});
