import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import type { QueueItem, QueueSort } from '../lib/types';
import { dimensions, formatBytes } from '../lib/presets';
import { useWorkbench } from '../workbench';
import { Icon } from './Icon';
import { estimateBasis, estimatedOutputBytes } from './queueTotals';
import { estimateErrorText } from '../useQueue';
import { describeReason, useI18n, type MessageKey } from '../lib/i18n';

const outcomes: Record<QueueItem['outcome'],MessageKey> = {
  queued:'queue.statusQueued', working:'queue.statusWorking', written:'queue.statusWritten', keptOriginal:'queue.statusKeptOriginal',
  skipped:'queue.statusSkipped', failed:'queue.statusFailed', canceled:'queue.statusCanceled',
};
const predictionKeys: Record<string, MessageKey> = {
  keepOriginal:'predict.keepOriginal', skipGrowth:'predict.skipGrowth', targetUnmet:'predict.targetUnmet',
  holdCrop:'predict.holdCrop', needFormat:'predict.needFormat',
};
const written = (i: QueueItem) => i.outcome === 'written' || i.outcome === 'keptOriginal';
const dim = (width: number,height: number) => `${width}×${height}`;
function revealRow(viewport: HTMLDivElement | null, top: number, height: number) {
  if (!viewport) return;
  if (top < viewport.scrollTop) viewport.scrollTop = top;
  else if (top + height > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = top + height - viewport.clientHeight;
}
const saving = (before: number, after: number | null) => before && after !== null ? `${after > before ? '+' : after < before ? '−' : ''}${Math.abs((after / before - 1) * 100).toFixed(0)}%` : '–';

/** The backend answers 503 while a batch uses its memory budget, so placeholders get another chance when the batch ends. */
function Thumbnail({url, busy}:{url?:string; busy:boolean}) {
  // `attempt` counts every request of this image; each round makes at most three.
  const [{attempt, failed}, setState] = useState({attempt:0, failed:false});
  const timer = useRef<number | undefined>(undefined);
  const wasBusy = useRef(busy);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (wasBusy.current && !busy) setState(old => old.failed ? {attempt:old.attempt + 1, failed:false} : old);
    wasBusy.current = busy;
  }, [busy]);
  if (!url || failed) return <span className="wb-thumbnail wb-thumbnail-empty"><Icon name="image" size={14} /></span>;
  const src = attempt ? url + (url.includes('?') ? '&' : '?') + 'retry=' + attempt : url;
  return <img loading="lazy" decoding="async" alt="" src={src} className="wb-thumbnail" draggable="false" onError={() => {
    if (timer.current !== undefined) return;
    if (attempt % 3 === 2 || /^(blob|data):/i.test(url)) { setState({attempt, failed:true}); return; }
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setState({attempt:attempt + 1, failed:false});
    }, attempt % 3 === 0 ? 300 : 900);
  }} />;
}

export function QueueTable() {
  const w = useWorkbench();
  const { t, locale } = useI18n();
  const { visibleItems: rows, estimates, selectedId, checked, sort, view } = w;
  const estimateErrors = w.estimateErrors ?? {};
  const scroll = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const headerCheck = useRef<HTMLInputElement>(null);
  // The first visible row. Scrolling within a row changes nothing that is rendered.
  const [band, setBand] = useState(0);
  const [size, setSize] = useState({width:620,height:680});
  const allIncluded = rows.length > 0 && rows.every(i => checked.has(i.id));
  useLayoutEffect(() => {
    if (headerCheck.current) headerCheck.current.indeterminate = !allIncluded && rows.some(i => checked.has(i.id));
  }, [allIncluded, checked, rows]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth || 620, height = el.clientHeight || 680;
      setSize(old => old.width === width && old.height === height ? old : {width,height});
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [view]);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; setBand(0); }, [w.query,w.statusFilter,w.formatFilter,view,sort.by,sort.dir]);
  const tiles = view === 'tiles';
  const cols = tiles ? Math.max(1, Math.floor((size.width - 8) / 154)) : 1;
  const rowHeight = tiles ? 154 : 34; // the table rows get it as --wb-row-height
  const lastBand = Math.ceil(rows.length / cols);
  const startBand = Math.max(0, Math.min(lastBand, band - 4));
  const endBand = Math.min(lastBand, band + Math.ceil(size.height / rowHeight) + 5);
  const renderRows = rows.slice(startBand * cols, endBand * cols);
  const selectedIndex = rows.findIndex(i => i.id === selectedId);
  useLayoutEffect(() => {
    if (w.compareOpen && selectedIndex >= 0) revealRow(scroll.current, Math.floor(selectedIndex / cols) * rowHeight, rowHeight);
  }, [w.compareOpen, selectedIndex, cols, rowHeight]);
  const activeCell = selectedIndex >= startBand * cols && selectedIndex < endBand * cols ? 'queue-row-' + selectedId : undefined;
  const selectionLocked = w.busy || w.planning;
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!rows.length || (event.target instanceof Element && event.target.closest('input,button,textarea,a[href],[contenteditable=true]'))) return;
    if (event.key === 'Delete' && checked.size && !selectionLocked) {
      event.preventDefault();
      if (!event.repeat) void w.removeChecked();
      return;
    }
    if (event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey && selectedIndex >= 0) {
      event.preventDefault();
      w.openCompare(rows[selectedIndex].id);
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      if (selectedId && !selectionLocked) w.toggle(selectedId);
      return;
    }
    const steps: Record<string,number> = {ArrowDown:cols, ArrowUp:-cols, Home:-rows.length, End:rows.length};
    if (tiles) { steps.ArrowLeft = -1; steps.ArrowRight = 1; }
    if (!(event.key in steps)) return;
    event.preventDefault();
    const index = Math.max(0,Math.min(rows.length-1, selectedIndex + steps[event.key]));
    revealRow(scroll.current, Math.floor(index / cols) * rowHeight, rowHeight);
    w.select(rows[index].id);
  };
  function header(key: QueueSort['by'], label: string, cls: string) {
    return <div role="columnheader" className={cls} aria-sort={sort.by !== key ? 'none' : sort.dir === 'asc' ? 'ascending' : 'descending'}>
      <button onClick={() => w.setSort({by:key,dir:sort.by === key && sort.dir === 'asc' ? 'desc':'asc'})}>{label}
        {sort.by === key && <Icon name={sort.dir === 'asc' ? 'up' : 'down'} size={10} />}</button>
    </div>;
  }
  const { actual, measured, failed, input, output } = w.totals;
  return <>
    <div className="wb-queue-heading"><h2>{t('queue.region')}</h2><span>{t('queue.count', {n: rows.length.toLocaleString(locale)})}</span></div>
    <div ref={grid} role="grid" className="wb-grid" aria-label={tiles ? t('queue.tiles') : t('queue.table')} aria-rowcount={rows.length + (tiles ? 0 : 1)}
      aria-activedescendant={activeCell} tabIndex={0} onKeyDown={onKey}>
      {!tiles && <div role="row" className="wb-table-head" aria-rowindex={1}>
        <div role="columnheader"><input ref={headerCheck} type="checkbox" aria-label={t('queue.checkAll')} checked={allIncluded} disabled={selectionLocked || !rows.length} onChange={w.toggleVisible} /></div>
        {header('name',t('queue.colFileName'),'wb-name-cell')}{header('pixels',t('queue.colResolution'),'wb-dimension-cell')}{header('bytes',t('queue.colSize'),'wb-bytes-cell')}
        <div role="columnheader" className="wb-saving-cell">{t('queue.colSaving')}</div>{header('status',t('queue.colStatus'),'wb-outcome-cell')}
      </div>}
      <div role="rowgroup" ref={scroll} className="wb-grid-scroll" onScroll={event => setBand(Math.floor(event.currentTarget.scrollTop / rowHeight))}>
        {!rows.length && <div role="row" className="wb-no-matches"><div role="gridcell">{t('queue.noMatches')} <button onClick={() => {w.setQuery('');w.setStatusFilter('all');w.setFormatFilter('');}}>{t('queue.clearFilter')}</button></div></div>}
        {rows.length > 0 && <div role="presentation" className={tiles ? 'wb-vlist is-tiles' : 'wb-vlist'} style={{height:lastBand * rowHeight, '--wb-row-height':rowHeight + 'px'} as CSSProperties}>
          {renderRows.map((item, n) => {
            const index = startBand * cols + n;
            const est = estimates[item.id];
            const previous = w.isPreviousResult(item);
            const result = written(item) && !previous;
            const pending = previous || item.outcome === 'queued';
            const outBytes = result ? item.outputBytes : pending ? estimatedOutputBytes(item, est) : null;
            const sz = result && item.outputWidth && item.outputHeight ? {width:item.outputWidth,height:item.outputHeight}
              : pending && est ? est : dimensions(item.width,item.height,w.rules);
            const cells: (node: ReactNode, cls: string) => ReactNode = (node, cls) => <div role="gridcell" className={cls}>{node}</div>;
            const check = <input type="checkbox" checked={checked.has(item.id)} disabled={selectionLocked} tabIndex={selectedId === item.id ? 0 : -1}
              aria-label={t('queue.include', {name: item.displayName})} onClick={e => e.stopPropagation()} onFocus={() => w.select(item.id)} onChange={() => w.toggle(item.id)} />;
            const failure = pending && !est ? estimateErrors[item.id] : undefined;
            const failureText = failure && estimateErrorText(failure, t);
            const predictionText = est && predictionKeys[est.predicted] ? t(predictionKeys[est.predicted]) : undefined;
            const isWarn = item.outcome === 'queued' && (!!failure || (est && !['write','keepOriginal'].includes(est.predicted)));
            const failedRow = item.outcome === 'failed' || item.outcome === 'skipped';
            const minTried = failedRow ? w.minTriedById[item.id] : undefined;
            const detail = [describeReason(item.reason, t), minTried == null ? '' : t('inspector.minTried', {size: formatBytes(minTried)})].filter(Boolean).join(' · ');
            const status = previous
              ? <span className="wb-outcome" title={t('queue.savedWithOld')}><i /><span aria-hidden="true">{t('queue.statusStale')}</span><span className="sr">{t('queue.savedWithOld')}</span></span>
              : <span className={`wb-outcome state-${isWarn ? 'skipped' : item.outcome}`} title={detail || failureText || predictionText || undefined}>
                {item.outcome === 'failed' ? <Icon name="warn" size={12} /> : <i />}<span className="wb-truncate">{isWarn ? t('queue.statusWarn') : t(outcomes[item.outcome])}</span>
                {failedRow && detail && <span className="sr"> {detail}</span>}</span>;
            const estimated = failureText
              // The cell shows only an icon and a short word; the full reason lives in the tooltip and the accessible text.
              ? <span className="wb-estimate-error" title={failureText}><Icon name="warn" size={12} />
                <span className="wb-estimate-label" aria-hidden="true">{t('queue.statusFailed')}</span>
                <span className="sr">{t('queue.estimateFailedReason', {reason: failureText})}</span></span>
              : outBytes === null ? '–' : formatBytes(outBytes);
            const delta = <span className={outBytes === null || outBytes === item.bytes ? undefined : outBytes < item.bytes ? 'wb-reduction' : 'wb-growth'}>{saving(item.bytes,outBytes)}</span>;
            return <div key={item.id} id={'queue-row-'+item.id} role="row" aria-rowindex={index + (tiles ? 1 : 2)} aria-selected={selectedId === item.id}
              className={(tiles ? 'wb-tile' : 'wb-table-row') + (item.outcome === 'failed' && !previous ? ' is-failed' : '')} style={{top:Math.floor(index/cols)*rowHeight, ...(tiles ? {left:`${(index % cols) * 100 / cols}%`,width:`${100 / cols}%`} : {})}}
              onDoubleClick={event => {
                if (!(event.target as HTMLElement).closest("input, button")) w.openCompare(item.id);
              }}
              onClick={() => { w.select(item.id); grid.current?.focus({preventScroll:true}); }}>
              {tiles ? cells(<><span className="wb-tile-check">{check}</span><Thumbnail key={item.thumb?.url} url={item.thumb?.url} busy={w.busy}/><b className="wb-truncate">{item.displayName}</b><span className="wb-mono">{dim(sz.width,sz.height)} · {estimated}</span>{status}</>, 'wb-tile-cell') : <>
                {cells(check, 'wb-check-cell')}
                {cells(<><Thumbnail key={item.thumb?.url} url={item.thumb?.url} busy={w.busy}/><span className="wb-truncate" title={item.relativeDir ? item.relativeDir + '/' + item.displayName : item.displayName}>{item.displayName}</span></>, 'wb-name-cell')}
                {cells(<><small>{dim(item.width,item.height)} → </small><b>{dim(sz.width,sz.height)}</b></>, 'wb-dimension-cell wb-mono')}
                {cells(<><small>{formatBytes(item.bytes)} → </small>{failureText ? estimated : <b>{estimated}</b>}</>, 'wb-bytes-cell wb-mono')}
                {cells(delta,'wb-saving-cell wb-mono')}{cells(status,'wb-outcome-cell')}
              </>}
            </div>;
          })}
        </div>}
      </div>
    </div>
    <div className="wb-queue-foot">
      <span>{actual ? t('queue.actualSaved', {saved: actual.written + actual.keptOriginal, total: actual.total}) : estimateBasis(measured, checked.size, failed, t)}</span>
      <span className="wb-foot-bytes wb-mono">{formatBytes(input)} → {input || actual ? formatBytes(output) : '–'}</span>
      <strong className={output > input ? 'wb-mono wb-growth' : 'wb-mono'}>{saving(input,output)}</strong>
    </div>
  </>;
}
