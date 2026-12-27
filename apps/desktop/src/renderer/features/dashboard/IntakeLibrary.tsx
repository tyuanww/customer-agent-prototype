import { createElement, useCallback, useEffect, useRef, useState, type ComponentType, type KeyboardEvent } from 'react';
import { Button, Checkbox, Drawer, Input, Select, Table, Tag, Tooltip, type ButtonProps, type TableColumnsType, type TableProps } from 'antd';
import type { IntakeCatalogCommand, IntakeCatalogRow, IntakeCatalogReply } from '@shared/content-intake-catalog';
import type { IntakeQueryContext, IntakeQueryOption, IntakeQuerySelection } from '@shared/content-intake-query';
import { describeShops } from '../../lib/intake-shop-labels';
import { formatIntakeDay, formatSeatClock, timeoutUntil } from './intake-time';
import './intake-management.css';
import './workbench-v9.css';
import './content-library.css';
import { WorkbenchEmpty, WorkbenchFailed, WorkbenchLoading } from './WorkbenchState';

const RISK_LEVEL_LABEL = {
  low: '风险低', medium: '风险中', high: '风险高',
  风险低: '风险低', 风险中: '风险中', 风险高: '风险高',
} as const;

function riskCopy(note: string): string | null {
  const trimmed = note.trim();
  if (!trimmed) return null;
  if (Object.hasOwn(RISK_LEVEL_LABEL, trimmed)) return RISK_LEVEL_LABEL[trimmed as keyof typeof RISK_LEVEL_LABEL];
  return `风险提示：${trimmed}`;
}

function LibraryButton(props: ButtonProps) {
  return <Button {...props} autoInsertSpace={false} />;
}

/** rc-table copies aria-label onto the table. antd's prop type omits it. */
function ScriptTable<RecordType extends object>(props: TableProps<RecordType> & { 'aria-label': string }) {
  return createElement(Table as ComponentType<typeof props>, props);
}

const domains: readonly { id: IntakeCatalogRow['domain']; label: string }[] = [
  { id: 'product', label: '产品' }, { id: 'campaign', label: '活动' },
  { id: 'presale', label: '售前' }, { id: 'aftersale', label: '售后' }, { id: 'sop', label: 'SOP' },
];

function Conditions({ label, options, selected, disabled, change }: {
  label: string; options: IntakeQueryOption[]; selected: string[]; disabled: boolean; change: (ids: string[]) => void;
}) {
  const [search, setSearch] = useState('');
  const matches = options.filter(option => option.label.includes(search.trim()) || option.id.includes(search.trim()));
  return <section className="content-filter-group"><h3>{label}<span className="cond-value">{selected.length ? `已选 ${selected.length}` : '全部'}</span></h3>
    <fieldset disabled={disabled}><legend className="sr-only">目录{label}条件</legend>
      <label>查找{label}<Input aria-label={`目录查找${label}`} value={search} onChange={e => setSearch(e.target.value)} /></label>
      <LibraryButton disabled={!selected.length} onClick={() => change([])}>清除{label}条件</LibraryButton>
      <div className="intake-contributors">{matches.slice(0,100).map(option => <Checkbox key={option.id} title={option.id}
        checked={selected.includes(option.id)} disabled={selected.length >= 100 && !selected.includes(option.id)}
        onChange={e => change(e.target.checked ? [...selected,option.id] : selected.filter(id => id !== option.id))}>{option.label}</Checkbox>)}</div>
      {!matches.length && <p>暂无匹配{label}。</p>}{matches.length > 100 && <p>请输入名称缩小范围。</p>}
    </fieldset>
  </section>;
}

const LOGGED_OUT = '请先在查询窗口登录。';
const UNAVAILABLE = '可用资料暂不可读取，请重试。';
const SESSION_CONFIRM = '登录状态需要确认，请刷新可用资料。';
const SHOP_OPTIONS_PER_VIEW = 256 / 32;

type CatalogState =
  | { status: 'loading'; context: IntakeQueryContext | null }
  | { status: 'error'; message: string; context: IntakeQueryContext | null }
  | { status: 'forbidden'; context: null }
  | { status: 'selection'; context: IntakeQueryContext }
  | { status: 'ready'; context: IntakeQueryContext; rows: IntakeCatalogRow[]; validUntil: string; deadline: number };

function catalogState(reply: IntakeCatalogReply): CatalogState {
  if (!reply.ok) {
    if (reply.code === 'UNAUTHORIZED') return { status: 'forbidden', context: null };
    const context = reply.view?.signedIn && !reply.view.validUntil && reply.view.context.shops.length
      ? reply.view.context : null;
    return { status: 'error', message: reply.message, context };
  }
  const { signedIn, busy, context, rows, validUntil } = reply.view;
  if (!signedIn) return { status: 'forbidden', context: null };
  if (busy) return { status: 'loading', context };
  if (!context.shopId || !validUntil) return { status: 'selection', context };
  const remaining = Date.parse(validUntil) - Date.now();
  if (!(remaining > 0)) return { status: 'error', message: SESSION_CONFIRM, context };
  return { status: 'ready', context, rows, validUntil, deadline: performance.now() + remaining };
}

export function IntakeLibrary({ active, includeSop = true, seatNotice = false }: { active: boolean; includeSop?: boolean; seatNotice?: boolean }) {
  const [catalog, setCatalog] = useState<CatalogState>({ status: 'loading', context: null });
  const flight = useRef<symbol | null>(null);
  const started = useRef(false);
  const [domain, setDomain] = useState<IntakeCatalogRow['domain']>('product');
  const [question, setQuestion] = useState('');
  const [filters, setFilters] = useState<IntakeQuerySelection | null>(null);
  useEffect(() => {
    if (!includeSop && domain === 'sop') setDomain('product');
  }, [domain, includeSop]);

  const begin = useCallback(async (command?: IntakeCatalogCommand) => {
    if (flight.current && command && command.action !== 'cancel') return;
    const request = Symbol();
    flight.current = request;
    setCatalog(previous => ({ status: 'loading', context: command ? previous.context : null }));
    try {
      const api = window.dashboardIntakeCatalog;
      if (!api) {
        setCatalog({ status: 'error', message: UNAVAILABLE, context: null });
        return;
      }
      let reply = command ? await api.command(command) : await api.current();
      if (flight.current !== request) return;
      if (command?.action === 'select-conditions' && reply.ok && reply.view.signedIn) {
        reply = await api.command({ action: 'refresh' });
      }
      if (flight.current === request) setCatalog(catalogState(reply));
    } catch {
      if (flight.current === request) setCatalog({ status: 'error', message: UNAVAILABLE, context: null });
    } finally {
      if (flight.current === request) flight.current = null;
    }
  }, []);

  useEffect(() => {
    const off = window.dashboardIntakeCatalog?.onInvalidated(() => {
      setFilters(null);
      if (started.current) void begin();
    });
    return () => {
      flight.current = null;
      off?.();
    };
  }, [begin]);
  useEffect(() => {
    if (!active || started.current) return;
    let live = true;
    queueMicrotask(() => {
      if (!live) return;
      started.current = true;
      void begin({ action: 'refresh' });
    });
    return () => { live = false; };
  }, [active, begin]);

  const { context } = catalog;
  const namesUntil = context?.shopNamesValidUntil;
  useEffect(() => {
    if (!namesUntil) return;
    return timeoutUntil(() => {
      setCatalog(current => current.status !== 'forbidden' && current.context?.shopNamesValidUntil === namesUntil
        ? { ...current, context: { ...current.context, shopNames: [], shopNamesValidUntil: null } }
        : current);
    }, Date.parse(namesUntil));
  }, [namesUntil]);
  useEffect(() => {
    if (catalog.status !== 'ready') return;
    const target = Math.min(Date.parse(catalog.validUntil), Date.now() + catalog.deadline - performance.now());
    return timeoutUntil(() => {
      setCatalog(current => current === catalog ? { status: 'error', message: SESSION_CONFIRM, context: current.context } : current);
    }, target);
  }, [catalog]);

  if (!active) return null;
  const disabled = catalog.status === 'loading';
  const showToolbar = catalog.status !== 'forbidden' && (catalog.status !== 'error' || context !== null);
  const refresh = () => void begin({ action: 'refresh' });
  const fresh = catalog.status === 'ready' && Date.now() < Date.parse(catalog.validUntil) && performance.now() < catalog.deadline;
  const shops = context && describeShops(context);
  const rows = fresh ? catalog.rows : [];
  const needle=question.trim();
  const shownDomain = includeSop || domain !== 'sop' ? domain : 'product';
  const visible=rows.filter(row => row.domain===shownDomain && (!needle || row.title.includes(needle) || row.answerText.includes(needle)));
  const tabs = includeSop ? domains : domains.filter(item => item.id !== 'sop');
  const filterCount = (context?.productIds.length ?? 0) + (context?.scenarioIds.length ?? 0);
  const domainKey=(event:KeyboardEvent<HTMLElement>,index:number) => {
    const next=event.key==='ArrowRight' ? (index+1)%tabs.length : event.key==='ArrowLeft' ? (index+tabs.length-1)%tabs.length : event.key==='Home' ? 0 : event.key==='End' ? tabs.length-1 : null;
    if(next===null)return;event.preventDefault();setDomain(tabs[next].id);document.getElementById(`intake-domain-${tabs[next].id}`)?.focus();
  };
  const entryState=(row:IntakeCatalogRow):{label:string;dot:string} => {
    const now=Date.now(),from=Date.parse(row.effectiveFrom),to=row.effectiveTo?Date.parse(row.effectiveTo):NaN;
    if(Number.isFinite(to)&&now>to)return {label:'已失效',dot:''};
    if(Number.isFinite(from)&&now<from)return {label:'待生效',dot:' wait'};
    return {label:'生效中',dot:' ok'};
  };
  const refreshIcon=<svg className="ico" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 8.5A8 8 0 0 0 5.8 7"/><path d="M5.5 3.5V7H9"/><path d="M4.5 15.5A8 8 0 0 0 18.2 17"/><path d="M18.5 20.5V17H15"/></svg>;
  const scriptColumns: TableColumnsType<IntakeCatalogRow> = [
    { title: '话术名称', dataIndex: 'title', width: 180, render: (_title: string, row) => <>{row.title}{row.category ? <span className="tag">{row.category}</span> : null}</> },
    { title: '话术内容', dataIndex: 'answerText', render: (_answer: string, row) => {
      const risk = riskCopy(row.riskNote);
      return <>
        <span className="intake-answer">{row.answerText}</span>
        {(row.applicabilityNote || risk) && <span className="cell-sub">{row.applicabilityNote ? <>适用说明：{row.applicabilityNote}</> : null}{row.applicabilityNote && risk ? '；' : null}{risk}</span>}
      </>;
    } },
    { title: '状态', key: 'state', width: 110, render: (_value: unknown, row) => { const state = entryState(row); return <span className="state"><i className={`dot${state.dot}`} />{state.label}</span>; } },
    { title: '生效时间', key: 'effective', width: 130, render: (_value: unknown, row) => <span title={`条目版本 ${row.scriptVersion}`}>{formatIntakeDay(row.effectiveFrom)}
      <span className="desk-sr">生效 {formatSeatClock(row.effectiveFrom)}{row.effectiveTo ? `，失效 ${formatSeatClock(row.effectiveTo)}` : ''}，条目版本 {row.scriptVersion}</span></span> },
  ];
  return <section className="dash-module intake-management intake-library wb9" aria-label="可用话术目录">
      <h1 className="desk-sr">已发布话术</h1>
      {seatNotice ? <p data-testid="seat-library-notice">你现在可以查话术。需要看数据或管内容，请联系客服主管。</p> : null}
      {showToolbar && <div className="toolbar">
        <div className="left">
          {context?.shops.length ? <label className="lbl">目标店铺<Select aria-label="目录店铺"
            virtual={context.shops.length > SHOP_OPTIONS_PER_VIEW} disabled={disabled}
            value={context.shopId ?? undefined} placeholder="请选择店铺" style={{ width: 220 }}
            options={context.shops.map(id => ({ value: id, label: shops?.shopLabels.get(id) ?? id }))}
            onChange={shopId => void begin({ action: 'select-shop', shopId })} /></label> : null}
          {fresh && <label className="lbl">搜索<Input style={{width:220}} placeholder="搜索标题或内容" aria-label="问题搜索" value={question} allowClear onChange={e => setQuestion(e.target.value)} /></label>}
        </div>
        <div className="right">
          {context?.shopId && <LibraryButton disabled={disabled} onClick={() => setFilters({ productIds: context.productIds, scenarioIds: context.scenarioIds })}>高级筛选{filterCount ? `（${filterCount}）` : ''}</LibraryButton>}
          {disabled ? <LibraryButton onClick={() => void begin({ action: 'cancel' })}>停止目录读取</LibraryButton>
            : catalog.status !== 'error' && <LibraryButton aria-label="刷新可用资料" onClick={refresh}>{refreshIcon}</LibraryButton>}
        </div>
      </div>}
      {shops?.usingShopIds && <p role="status" className="hint">当前显示店铺编号。</p>}
      {context && filterCount > 0 && <div className="content-active-filters" aria-label="已用筛选">
        {context.productIds.map(id => <Tag key={`product-${id}`}>商品：{context.products.find(item => item.id === id)?.label ?? id}</Tag>)}
        {context.scenarioIds.map(id => <Tag key={`scenario-${id}`}>场景：{context.scenarios.find(item => item.id === id)?.label ?? id}</Tag>)}
        <LibraryButton type="text" disabled={disabled} onClick={() => void begin({ action: 'select-conditions', productIds: [], scenarioIds: [] })}>清除筛选</LibraryButton>
      </div>}
      <Drawer title="高级筛选" open={filters !== null} onClose={() => setFilters(null)} destroyOnHidden
        footer={<div className="content-filter-actions"><LibraryButton onClick={() => setFilters(null)}>取消</LibraryButton><LibraryButton type="primary" disabled={disabled || !filters} onClick={() => {
          if (!filters) return;
          void begin({ action: 'select-conditions', ...filters });
          setFilters(null);
        }}>应用筛选</LibraryButton></div>}>
        {filters && context && <><Conditions label="商品" options={context.products} selected={filters.productIds} disabled={disabled}
          change={productIds => setFilters(current => current && { ...current, productIds })} />
          <Conditions label="场景" options={context.scenarios} selected={filters.scenarioIds} disabled={disabled}
            change={scenarioIds => setFilters(current => current && { ...current, scenarioIds })} /></>}
      </Drawer>
      {catalog.status === 'error' ? <WorkbenchFailed message={catalog.message} onRetry={refresh} />
        : catalog.status === 'loading' ? <WorkbenchLoading rows={6} label="正在读取可用资料" />
        : catalog.status === 'forbidden' ? <WorkbenchEmpty>{LOGGED_OUT}</WorkbenchEmpty>
        : catalog.status === 'selection' ? <WorkbenchEmpty>{catalog.context.shopId
          ? '当前没有可展示的有效资料，请刷新可用资料。'
          : catalog.context.shops.length ? '选择店铺后，可用话术会出现在这里。' : '暂无可用店铺，请联系主管核对权限。'}</WorkbenchEmpty>
        : null}
      {fresh && <>
      <div className="tabbar sub"><div className="tabs" role="tablist" aria-label="话术类型">
        {tabs.map((item,index) => <LibraryButton type="text" role="tab" key={item.id} id={`intake-domain-${item.id}`}
          aria-selected={shownDomain===item.id} aria-controls="intake-domain-panel" tabIndex={shownDomain===item.id?0:-1}
          className="tab" onClick={() => setDomain(item.id)} onKeyDown={e=>domainKey(e,index)}>{item.label}</LibraryButton>)}
      </div></div>
      <section id="intake-domain-panel" role="tabpanel" aria-labelledby={`intake-domain-${shownDomain}`}>
        <ScriptTable<IntakeCatalogRow>
          aria-label="可用话术" pagination={false} tableLayout="fixed" rowKey="id" rowClassName={() => 'item'}
          dataSource={visible} columns={scriptColumns}
          locale={{ emptyText: <p className="content-empty">{needle || filterCount ? '没有匹配内容，请调整搜索或筛选。' : '此分类还没有可用话术，资料审核发布后会出现在这里。'}</p> }} />
      </section>
      <footer className="content-library-status" role="status">
        <span>当前显示 {visible.length} 条</span>
        <Tooltip title="这是本次读取的有效期，到期后可刷新；每条话术的有效期请查看内容明细。">
          <span>读取有效至 {formatSeatClock(catalog.validUntil)}</span>
        </Tooltip>
      </footer>
      </>}
  </section>;
}
