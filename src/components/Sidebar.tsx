import { useEffect, useRef, useState } from 'react';
import { useWorkbench } from '../workbench';
import { Icon, type IconName } from './Icon';
import { useI18n, type MessageKey } from '../lib/i18n';

const filters: ReadonlyArray<readonly ['all' | 'wait' | 'done' | 'warn' | 'fail', MessageKey, IconName]> = [
  ['all', 'sidebar.filterAll', 'grid'], ['wait', 'sidebar.filterWait', 'clock'], ['done', 'sidebar.filterDone', 'check'],
  ['warn', 'sidebar.filterWarn', 'warn'], ['fail', 'sidebar.filterFail', 'x'],
];
/** Format dot colours come from tokens (`--pb-color-format-*`) so every palette and theme can tune them. */
const formatColor = (format: string) => `var(--pb-color-format-${format}, var(--pb-color-text-secondary))`;

export function Sidebar() {
  const w = useWorkbench();
  const { t, localizePreset } = useI18n();
  const [menu, setMenu] = useState<{id:string; top:number; left:number} | null>(null);
  const flyout = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const lastFocusRequest = useRef(w.focusAfterDelete);
  useEffect(() => {
    const request = w.focusAfterDelete;
    if (!request || request === lastFocusRequest.current || !nav.current) return;
    if (!w.openSidebar && getComputedStyle(nav.current).display === 'none') {
      w.setOpenSidebar(true);
      return;
    }
    // Let closing dialogs finish restoring their invokers before moving focus.
    const frame = window.requestAnimationFrame(() => {
      lastFocusRequest.current = request;
      const neighbor = Array.from(nav.current?.querySelectorAll<HTMLButtonElement>('[data-preset-id]') ?? [])
        .find(button => button.dataset.presetId === request.id);
      (neighbor ?? newButton.current)?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [w.focusAfterDelete, w.openSidebar, w.setOpenSidebar]);
  const closeMenu = () => { setMenu(null); trigger.current?.focus(); };
  /** Opens the ⋯ flyout under `anchor`; focus returns to `returnTo` when it closes. */
  const openMenu = (id: string, anchor: HTMLElement, returnTo: HTMLButtonElement) => {
    trigger.current = returnTo;
    const rect = anchor.getBoundingClientRect();
    setMenu(menu?.id === id ? null : {id, top:Math.max(4,Math.min(rect.bottom, window.innerHeight - 210)),left:Math.max(4, rect.right - 146)});
  };
  useEffect(() => {
    if (menu) flyout.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [menu]);
  useEffect(() => {
    if (!menu && !w.openSidebar) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      if (menu && !flyout.current?.contains(target) && !target.closest('[data-preset-menu]')) setMenu(null);
      if (w.openSidebar && !nav.current?.contains(target) && !target.closest('.wb-open-nav, dialog, [role=dialog]')) w.setOpenSidebar(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.stopPropagation();
      if (menu) closeMenu();
      else { w.setOpenSidebar(false); document.querySelector<HTMLButtonElement>('.wb-open-nav')?.focus(); }
    };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape, true);
    };
  }, [menu, w.openSidebar, w.setOpenSidebar]);

  const formats = Object.entries(w.page?.counts.byFormat ?? {});
  const position = w.presets.findIndex(p => p.id === menu?.id);
  const edited = w.presets[position] ? localizePreset(w.presets[position]) : undefined;
  const menuOptions: Array<{action:'edit'|'duplicate'|'up'|'down'|'reset'|'delete';label:string;icon:IconName;disabled?:boolean}> = [
    {action:'edit',label:t('common.edit'),icon:'edit'}, {action:'duplicate',label:t('common.duplicate'),icon:'dup'},
    {action:'up',label:t('sidebar.moveUp'),icon:'up',disabled:position <= 0}, {action:'down',label:t('sidebar.moveDown'),icon:'down',disabled:position >= w.presets.length - 1},
    ...(edited?.builtinId ? [{action:'reset' as const,label:t('sidebar.resetDefault'),icon:'retry' as const}] : []),
    {action:'delete',label:t('common.delete'),icon:'trash'}
  ];
  const locked = w.busy || w.storageReadOnly;
  const lockedTitle = w.storageReadOnly ? t('app.readOnlyLocked') : undefined;
  return <nav ref={nav} className={`wb-sidebar ${w.openSidebar ? 'is-open' : ''}`} aria-label={t('sidebar.region')}>
    <div className="wb-side-heading"><h2 className="pb-overline">{t('sidebar.worklist')}</h2></div>
    {filters.map(([key, labelKey, icon]) => <button className="wb-nav-link" data-filter={key} key={key}
      aria-pressed={w.statusFilter === key} onClick={() => {w.setStatusFilter(key); w.setOpenSidebar(false);}}>
      <Icon name={icon} size={15} /><span>{t(labelKey)}</span><span className="wb-count">{w.page?.counts[key] ?? 0}</span>
    </button>)}
    <hr />
    <div className="wb-side-heading">
      <h2 className="pb-overline">{t('sidebar.presets')}</h2>
      <button className="wb-restore" disabled={locked || !w.canRestoreBuiltins} title={lockedTitle ?? t('sidebar.restoreBuiltinsTitle')} onClick={() => w.presetAction('restore')}>{t('sidebar.restoreBuiltins')}</button>
      <button ref={newButton} className="wb-square pb-icon-btn pb-icon-btn--sm" aria-label={t('common.newPreset')} title={lockedTitle ?? t('common.newPreset')} disabled={locked} onClick={() => w.presetAction('new')}><Icon name="plus" size={14} /></button>
    </div>
    {w.presets.map(localizePreset).map(p => <div className={`wb-preset ${p.id === w.activePresetId ? 'is-active' : ''}`} key={p.id}>
      <button className="wb-preset-main" data-preset-id={p.id} aria-pressed={p.id === w.activePresetId} disabled={w.busy}
        aria-keyshortcuts={locked ? undefined : 'F2 Shift+F10'}
        title={p.description || p.name} onClick={() => { w.applyPreset(p.id); w.setOpenSidebar(false); }}
        onKeyDown={event => {
          if (locked || event.altKey || event.ctrlKey || event.metaKey) return;
          if (event.key === 'F2' && !event.shiftKey) {
            event.preventDefault();
            w.presetAction('edit', p.id);
          } else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
            event.preventDefault();
            const more = event.currentTarget.parentElement?.querySelector<HTMLElement>('[data-preset-menu]') ?? event.currentTarget;
            openMenu(p.id, more, event.currentTarget);
          }
        }}>
        <span aria-hidden="true" className="wb-tag-dot" style={{backgroundColor: p.colorTag}} />
        <span className="wb-truncate">{p.name}</span>{p.modified && p.builtinId && <small>{t('sidebar.modified')}</small>}
      </button>
      <button className="wb-square wb-preset-action pb-icon-btn pb-icon-btn--sm" tabIndex={-1} aria-label={t('sidebar.editPreset', {name: p.name})} title={lockedTitle ?? t('common.edit') + ' (F2)'} disabled={locked}
        onClick={() => w.presetAction('edit', p.id)}><Icon name="edit" size={12} /></button>
      <button className="wb-square wb-preset-action pb-icon-btn pb-icon-btn--sm" tabIndex={-1} aria-label={t('sidebar.presetMenu', {name: p.name})} aria-expanded={menu?.id === p.id} data-preset-menu title={lockedTitle ?? t('sidebar.more') + ' (Shift+F10)'} disabled={locked}
        onClick={event => openMenu(p.id, event.currentTarget, event.currentTarget)}><Icon name="more" size={15} /></button>
    </div>)}
    {menu && edited && <div className="wb-flyout wb-preset-flyout pb-menu" ref={flyout} role="group" aria-label={t('sidebar.presetActions', {name: edited.name})} style={{top:menu.top,left:menu.left}}>
      {menuOptions.map(o => <button type="button" className="pb-menu-item" disabled={o.disabled || locked} key={o.action} onClick={() => { closeMenu(); w.presetAction(o.action, menu.id); }}>
        <Icon name={o.icon} size={14} />{o.label}
      </button>)}
    </div>}
    {formats.length > 0 && <>
    <hr />
    <div className="wb-side-heading"><h2 className="pb-overline">{t('sidebar.formats')}</h2>{w.formatFilter && <button className="wb-restore" onClick={() => w.setFormatFilter('')}>{t('sidebar.clearSelection')}</button>}</div>
    {formats.map(([format, count]) => <button className="wb-nav-link" key={format} aria-pressed={w.formatFilter === format}
      onClick={() => { w.setFormatFilter(w.formatFilter === format ? '' : format); w.setOpenSidebar(false); }}>
      <i aria-hidden="true" className="wb-format-dot" style={{backgroundColor:formatColor(format)}} />
      <span>{format === 'webp' ? 'WebP' : format.toUpperCase()}</span><span className="wb-count">{count}</span>
    </button>)}
    </>}
  </nav>;
}
