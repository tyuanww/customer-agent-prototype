import { useCallback, useEffect, useRef, useState } from 'react';
import { emptyIntakeQueryContext, type IntakeQueryConditionRequest, type IntakeQueryView } from '@shared/content-intake-query';
import { intakeScopeFailure, type QueryError } from './query-view-model';

/** Menu intent state only. Main must authorize even IDs returned by this hook. */
export function useIntakeShops(enabled: boolean, signedIn: boolean, epoch: number, reset: (expiredError?: QueryError) => void) {
  const [context, setContext] = useState<IntakeQueryView>(emptyIntakeQueryContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<QueryError | null>(null);
  const sequence = useRef(0);
  // Notice changes update view-reset behavior without restarting discovery.
  const resetRef = useRef(reset); resetRef.current = reset;
  const load = useCallback(async (shopId?: string) => {
    const api = window.customerAgent?.intakeQuery;
    if (!enabled || !signedIn || !api) return;
    const request = ++sequence.current;
    resetRef.current(); setBusy(true); setError(null); setContext(emptyIntakeQueryContext());
    try {
      const value = await (shopId ? api.selectShop({ shopId }) : api.access());
      if (request !== sequence.current) return;
      if (value.ok) setContext(value);
      else setError(intakeScopeFailure(value));
    } catch {
      if (request === sequence.current) setError({ message: '店铺读取失败，请刷新店铺。', recovery: 'refresh-shops' });
    }
    finally { if (request === sequence.current) { resetRef.current(); setBusy(false); } }
  }, [enabled, signedIn]);
  const selectConditions = useCallback(async (intent: IntakeQueryConditionRequest) => {
    const api = window.customerAgent?.intakeQuery;
    if (!enabled || !signedIn || !api) return;
    const request = ++sequence.current;
    resetRef.current(); setBusy(true); setError(null);
    // Reflect the checkbox intent immediately; search stays disabled until Main accepts it.
    const selection = { productIds: intent.productIds, scenarioIds: intent.scenarioIds };
    setContext(current => {
      if (!('purpose' in intent)) return { ...current, ...selection };
      return current.workflow?.filters
        ? { ...current, workflow: { ...current.workflow, filters: { ...current.workflow.filters, ...selection } } }
        : current;
    });
    try {
      const value = await api.selectConditions(intent);
      if (request !== sequence.current) return;
      if (value.ok) setContext(value);
      else { setContext(emptyIntakeQueryContext()); setError(intakeScopeFailure(value)); }
    } catch {
      if (request === sequence.current) {
        setContext(emptyIntakeQueryContext());
        setError({ message: '查询范围更新失败，请刷新店铺。', recovery: 'refresh-shops' });
      }
    } finally { if (request === sequence.current) { resetRef.current(); setBusy(false); } }
  }, [enabled, signedIn]);
  useEffect(() => {
    if (!context.validUntil) return;
    const timer = setTimeout(() => {
      const expiration: QueryError = { message: '查询范围资格已到期，请刷新店铺。', recovery: 'refresh-shops' };
      sequence.current++;
      resetRef.current(expiration);
      setContext(emptyIntakeQueryContext());
      setBusy(false);
      setError(expiration);
    }, Math.max(0, Math.min(2_147_483_647, Date.parse(context.validUntil) - Date.now())));
    return () => clearTimeout(timer);
  }, [context.validUntil]);
  useEffect(() => {
    if (!context.shopNamesValidUntil) return;
    const timer = setTimeout(() => setContext(current => ({ ...current, shopNames: [], shopNamesValidUntil: null })),
      Math.max(0, Math.min(2_147_483_647, Date.parse(context.shopNamesValidUntil)-Date.now())));
    return () => clearTimeout(timer);
  }, [context.shopNamesValidUntil]);
  const invalidate = useCallback(() => { sequence.current++; }, []);
  useEffect(() => {
    invalidate(); setContext(emptyIntakeQueryContext()); setError(null); setBusy(false);
    if (enabled && signedIn) void load();
    return invalidate;
  }, [enabled, signedIn, epoch, load, invalidate]);
  return { ...context, busy, error, load, selectConditions };
}
