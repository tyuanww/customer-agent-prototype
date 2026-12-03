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
import type { QueryResult, RankedScript } from '../../src/renderer/features/search/types';
import type { IntakeQueryRow, IntakeSopCandidatesEvent } from '../../src/shared/content-intake-query';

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

function renderResults(input: {
  results?: RankedScript[];
  copiedRank?: 1 | 2 | 3 | null;
  onCopy?: (script: QueryResult, trigger: HTMLElement | null) => void;
} = {}) {
  const onCopy = input.onCopy ?? vi.fn();
  render(
    <QueryResultsPane
      phase="RESULTS"
      resultPaneRef={null}
      statusBannerRef={null}
      resultContentRef={null}
      errorMessage=""
      results={input.results ?? [rankedScript()]}
      copying={false}
      copiedRank={input.copiedRank ?? null}
      onRetry={() => {}}
      onCopy={onCopy}
    />,
  );
  return { onCopy };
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
      phase: 'EMPTY', resultPaneRef: null, statusBannerRef: null, resultContentRef: null,
      intake: {
        contextId: 'fixture', event, manualEntry: <button type="button">手动打开流程</button>,
        onEditQuestion: vi.fn(), onLayoutChange: vi.fn(),
      },
      errorMessage: '', results: [], copying: false, copiedRank: null, onCopy: vi.fn(), onOpenHelp: vi.fn(),
    } satisfies ComponentProps<typeof QueryResultsPane>;
  }

  it('reveals the manual next step on demand and keeps editing and manual SOP available', async () => {
    const user = userEvent.setup();
    const props = intakeProps();
    render(<QueryResultsPane {...props} />);

    expect(screen.getByText(message)).not.toBeVisible();
    expect(screen.getByRole('button', { name: '手动打开流程' })).toBeVisible();
    const contact = screen.getByText(emptyContactLabel, { exact: true });
    await user.click(contact);
    expect(screen.getByText(message)).toBeVisible();
    expect(contact).toHaveFocus();
    await waitFor(() => expect(props.intake.onLayoutChange).toHaveBeenCalled());
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '修改问句' }));
    expect(props.intake.onEditQuestion).toHaveBeenCalledOnce();
    expect(props.onOpenHelp).not.toHaveBeenCalled();
  });

  it.each<IntakeSopCandidatesEvent>([
    { contextId: 'fixture', status: 'searching' },
    { contextId: 'fixture', candidates: [{ key: 'fixture-sop', label: '合成办理流程' }] },
  ])('keeps the FAQ contact action available while SOP discovery runs or finds a process', event => {
    render(<QueryResultsPane {...intakeProps(event)} />);

    expect(screen.getByText(emptyContactLabel, { exact: true })).toBeVisible();
    expect(screen.getByRole('button', { name: '手动打开流程' })).toBeVisible();
  });

  it('lets agents decline all candidates without affecting copy and resets for the next query', async () => {
    const user = userEvent.setup();
    const props = intakeProps();
    const { rerender } = render(<QueryResultsPane {...props} phase="RESULTS" results={[result]} />);

    expect(screen.getByText(message)).not.toBeVisible();
    await user.click(screen.getByText(resultsContactLabel, { exact: true }));
    expect(screen.getByText(message)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '复制话术' }));
    expect(props.onCopy).toHaveBeenCalledExactlyOnceWith(result, expect.any(HTMLButtonElement));
    expect(props.onOpenHelp).not.toHaveBeenCalled();

    rerender(<QueryResultsPane {...props} intake={{ ...props.intake, contextId: 'next' }} phase="RESULTS" results={[result]} />);
    expect(screen.getByText(message)).not.toBeVisible();
  });

  it.each(['SEARCH_INPUT', 'RESULTS', 'ERROR', 'COPIED'] as const)('withholds the new contact action in %s without a current successful result', phase => {
    render(<QueryResultsPane {...intakeProps()} phase={phase}
      results={phase === 'COPIED' || phase === 'ERROR' ? [result] : []} />);

    expect(screen.queryByText(emptyContactLabel, { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText(resultsContactLabel, { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it('keeps the old help entry in the legacy no-hit state', () => {
    render(<QueryResultsPane {...intakeProps()} intake={undefined} />);

    expect(screen.getByRole('button', { name: '打开求助入口' })).toBeVisible();
    expect(screen.queryByText(emptyContactLabel, { exact: true })).not.toBeInTheDocument();
  });
});

describe('QueryResultsPane script inaccuracy report', () => {
  it('does not show the inaccuracy control on empty results', () => {
    render(
      <QueryResultsPane
        phase="EMPTY"
        resultPaneRef={null}
        statusBannerRef={null}
        resultContentRef={null}
        errorMessage=""
        results={[]}
        copying={false}
        copiedRank={null}
        onRetry={() => {}}
        onCopy={vi.fn()}
        onCopyContact={() => {}}
        onOpenHelp={() => {}}
        onLeaveNoHit={() => {}}
      />,
    );

    expect(screen.getByTestId('no-hit')).toBeInTheDocument();
    expect(screen.queryByTestId('report-inaccuracy-button-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('copy-button-1')).not.toBeInTheDocument();
  });

  it('shows a hairline report control on result cards, including high-risk scripts', () => {
    renderResults({
      results: [
        rankedScript({ rank: 1, scriptId: 'syn-after-002', riskLevel: 'high' }),
        rankedScript({ rank: 2, scriptId: 'syn-prod-001', riskLevel: 'low' }),
      ],
    });

    const leadReport = screen.getByTestId('report-inaccuracy-button-1');
    expect(leadReport).toHaveTextContent(SCRIPT_INACCURACY_ACTION_LABEL);
    expect(leadReport).toHaveClass('retry-btn');
    expect(leadReport).not.toHaveClass('copy-btn');
    expect(screen.getByTestId('report-inaccuracy-button-2')).toHaveClass('retry-btn');
    expect(screen.getByTestId('risk-1')).toHaveTextContent('高风险');
    expect(screen.getByTestId('copy-button-1')).toHaveClass('copy-btn');
    expect(screen.getByTestId('copy-button-1')).toHaveTextContent('复制话术');
    expect(screen.queryByTestId('report-status-1')).not.toBeInTheDocument();
  });

  it('records a local inaccuracy report without claiming it was processed or sent', async () => {
    const user = userEvent.setup();
    const { onCopy } = renderResults({
      results: [rankedScript({ rank: 1, scriptId: 'syn-after-002', riskLevel: 'high' })],
    });

    await user.click(screen.getByTestId('report-inaccuracy-button-1'));

    expect(screen.getByTestId('report-status-1')).toHaveTextContent(SCRIPT_INACCURACY_RECORDED_STATUS);
    expect(screen.getByTestId('report-inaccuracy-button-1')).toBeDisabled();
    expect(onCopy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('toast')).not.toBeInTheDocument();
    for (const phrase of FORBIDDEN_INACCURACY_STATUS_PHRASES) {
      expect(screen.getByTestId('result-content').textContent).not.toContain(phrase);
    }
  });

  it('keeps copy success as 已复制 after an inaccuracy report', async () => {
    const user = userEvent.setup();
    const onCopy = vi.fn();
    const script = rankedScript();
    const { rerender } = render(
      <QueryResultsPane
        phase="RESULTS"
        resultPaneRef={null}
        statusBannerRef={null}
        resultContentRef={null}
        errorMessage=""
        results={[script]}
        copying={false}
        copiedRank={null}
        onRetry={() => {}}
        onCopy={onCopy}
      />,
    );

    await user.click(screen.getByTestId('report-inaccuracy-button-1'));
    expect(screen.getByTestId('report-status-1')).toHaveTextContent(SCRIPT_INACCURACY_RECORDED_STATUS);
    await user.click(screen.getByTestId('copy-button-1'));
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledWith(script, expect.any(HTMLButtonElement));

    rerender(
      <QueryResultsPane
        phase="COPIED"
        resultPaneRef={null}
        statusBannerRef={null}
        resultContentRef={null}
        errorMessage=""
        results={[script]}
        copying
        copiedRank={1}
        onRetry={() => {}}
        onCopy={onCopy}
      />,
    );

    expect(screen.getByTestId('toast')).toHaveTextContent(COPY_SUCCESS_MESSAGE);
    expect(screen.getByTestId('copy-button-1')).toHaveTextContent(COPY_SUCCESS_MESSAGE);
    expect(screen.getByTestId('report-status-1')).toHaveTextContent(SCRIPT_INACCURACY_RECORDED_STATUS);
    for (const phrase of FORBIDDEN_INACCURACY_STATUS_PHRASES) {
      expect(screen.getByTestId('result-content').textContent).not.toContain(phrase);
    }
  });
});
