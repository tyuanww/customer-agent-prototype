import { useEffect, useRef, useState, type Ref } from 'react';
import type { IntakeQueryConditions, IntakeQueryOption, IntakeQuerySelection } from '@shared/content-intake-query';
import type { useIntakeShops } from './use-intake-shops';

type IntakeFilterState = ReturnType<typeof useIntakeShops>;
export const INTAKE_FILTER_PANEL_ID = 'intake-filter-body';

function Terms({ label, options, selected, selectedLabels, disabled, onChange, onLayoutChange }: {
  label: string; options: IntakeQueryOption[]; selected: string[]; selectedLabels: string[]; disabled: boolean;
  onChange: (ids: string[]) => void; onLayoutChange: () => void;
}) {
  const [text, setText] = useState('');
  const matches = options.filter(option => option.label.includes(text.trim()) || option.id.includes(text.trim()));
  return <details className="intake-terms" onToggle={onLayoutChange}>
    <summary>
      {label} · {selected.length ? `已选 ${selected.length}` : '全部'}
      {selectedLabels.length ? <span className="intake-selected-terms">{selectedLabels.join('、')}</span> : null}
    </summary>
    <fieldset disabled={disabled}>
      <legend className="sr-only">{label}查询范围</legend>
      <input aria-label={`查找${label}`} value={text} onChange={event => { setText(event.target.value); onLayoutChange(); }} placeholder={`查找${label}`} />
      <button type="button" className="retry-btn" onClick={() => onChange([])} disabled={!selected.length}>清除{label}</button>
      <div className="intake-term-options">
        {matches.slice(0, 100).map(option => <label key={option.id} title={option.id}>
          <input type="checkbox" checked={selected.includes(option.id)}
            disabled={selected.length >= 100 && !selected.includes(option.id)}
            onChange={event => onChange(event.target.checked ? [...selected, option.id] : selected.filter(id => id !== option.id))} />
          <span>{option.label}</span>
        </label>)}
        {!matches.length ? <span>暂无匹配{label}</span> : null}
      </div>
      {matches.length > 100 ? <p>请输入名称缩小范围。</p> : null}
    </fieldset>
  </details>;
}

function conditionLabels(menu: IntakeQueryConditions) {
  return {
    products: menu.productIds.map(id => menu.products.find(option => option.id === id)?.label ?? id),
    scenarios: menu.scenarioIds.map(id => menu.scenarios.find(option => option.id === id)?.label ?? id),
  };
}

function ConditionControls({ menu, labels, prefix = '', disabled, onChange, onLayoutChange }: {
  menu: IntakeQueryConditions; labels: ReturnType<typeof conditionLabels>; prefix?: string; disabled: boolean;
  onChange: (selection: IntakeQuerySelection) => void; onLayoutChange: () => void;
}) {
  return <div className="intake-condition-controls">
    <Terms onLayoutChange={onLayoutChange} label={`${prefix}商品`} options={menu.products} selected={menu.productIds}
      selectedLabels={labels.products} disabled={disabled}
      onChange={productIds => onChange({ productIds, scenarioIds: menu.scenarioIds })} />
    <Terms onLayoutChange={onLayoutChange} label={`${prefix}场景`} options={menu.scenarios} selected={menu.scenarioIds}
      selectedLabels={labels.scenarios} disabled={disabled}
      onChange={scenarioIds => onChange({ productIds: menu.productIds, scenarioIds })} />
  </div>;
}

function shopOptionLabel(id: string, names: Map<string, string>, repeats: Map<string, number>): string {
  const name = names.get(id);
  if (!name) return id;
  return (repeats.get(name) ?? 0) > 1 ? `${name}（${id}）` : name;
}

export function describeIntakeQueryScope(state: IntakeFilterState) {
  const names = new Map(state.shopNamesValidUntil && Date.parse(state.shopNamesValidUntil) > Date.now()
    ? state.shopNames.map(name => [name.id, name.label]) : []);
  const repeats = new Map<string, number>();
  for (const name of names.values()) repeats.set(name, (repeats.get(name) ?? 0) + 1);
  const shopLabels = new Map(state.shops.map(id => [id, shopOptionLabel(id, names, repeats)]));
  const shop = state.shopId ? shopLabels.get(state.shopId) ?? state.shopId : '';
  const faq = conditionLabels(state);
  const sop = state.workflow?.filters ? conditionLabels(state.workflow.filters) : null;
  const describe = (labels: ReturnType<typeof conditionLabels>, prefix = '') => [
    labels.products.length ? `${prefix}商品 ${labels.products.join('、')}` : `${prefix}商品全部`,
    labels.scenarios.length ? `${prefix}场景 ${labels.scenarios.join('、')}` : `${prefix}场景全部`,
  ];
  const description = [
    shop || (state.busy ? '读取店铺中' : '未选店铺'),
    ...(state.workflow?.faqAvailable === false ? [] : describe(faq, state.workflow ? 'FAQ ' : '')),
    ...(sop ? describe(sop, 'SOP ') : []),
  ].join(' · ');
  const context = shop ? { shop, filterCount: faq.products.length + faq.scenarios.length
    + (sop ? sop.products.length + sop.scenarios.length : 0) } : null;
  return { shopLabels, usingShopIds: state.shops.some(id => !names.has(id)), context, description, faq, sop };
}

export function IntakeQueryFilters({ state, scope, signedIn, open, shopControlRef, showError, onLayoutChange }: {
  state: IntakeFilterState; scope: ReturnType<typeof describeIntakeQueryScope>;
  signedIn: boolean; open: boolean; shopControlRef?: Ref<HTMLDivElement>; showError: boolean; onLayoutChange: () => void;
}) {
  const disabled = state.busy || !signedIn;
  const layoutRef = useRef(onLayoutChange);
  layoutRef.current = onLayoutChange;
  useEffect(() => { layoutRef.current(); }, [state.error]);
  const error = showError && state.error ? <p role="alert" className="validation-error">{state.error.message}</p> : null;
  return <div className="intake-query-filters" data-testid="intake-query-filters" data-open={open ? 'true' : 'false'}>
    {open ? <div className="intake-filter-body" id={INTAKE_FILTER_PANEL_ID}>
      <div className="intake-shop-control" ref={shopControlRef}>
        <label htmlFor="intake-shop">当前店铺</label>
        <select id="intake-shop" value={state.shopId ?? ''} disabled={disabled}
          onChange={event => { void state.load(event.target.value); }}>
          <option value="" disabled>{state.busy ? '读取中…' : state.shops.length ? '请选择店铺' : '暂无可用店铺'}</option>
          {state.shops.map(shop => <option key={shop} value={shop}>{scope.shopLabels.get(shop) ?? shop}</option>)}
        </select>
        <button type="button" className="retry-btn" disabled={disabled} onClick={() => { void state.load(); }}>刷新店铺</button>
      </div>
      {scope.context ? <p className="intake-selected-shop">{scope.context.shop}</p> : null}
      {scope.usingShopIds ? <p role="status">当前显示店铺编号。</p> : null}
      {state.workflow?.faqAvailable === false ? (
        state.shopId ? <p role="status">当前店铺暂无可用 FAQ 查询范围。</p> : null
      ) : <ConditionControls menu={state} labels={scope.faq} prefix={state.workflow ? 'FAQ ' : ''}
        disabled={disabled || !state.shopId} onLayoutChange={onLayoutChange}
        onChange={selection => { void state.selectConditions(selection); }} />}
      {state.workflow?.filters && scope.sop ? (
        <ConditionControls menu={state.workflow.filters} labels={scope.sop} prefix="SOP "
          disabled={disabled} onLayoutChange={onLayoutChange}
          onChange={selection => { void state.selectConditions({ ...selection, purpose: 'sop' }); }} />
      ) : state.workflow && state.shopId ? <p role="status">当前店铺暂无可用 SOP 查询范围。</p> : null}
      {state.workflow?.faqAvailable !== false ? <p role="status">未选条件时查询全部授权话术。请点击查询。</p> : null}
      {error}
    </div> : error}
  </div>;
}
