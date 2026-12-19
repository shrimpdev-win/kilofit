import { useWorkbench } from '../workbench';
import { useI18n } from '../lib/i18n';
import { Icon } from './Icon';
import { Select } from './Select';

export function CommandBar() {
  const w = useWorkbench();
  const { t, localizePreset } = useI18n();
  return <section className="wb-command" aria-label={t('command.region')}>
    <button className="wb-tool wb-open-nav pb-btn pb-btn--subtle" aria-label={t('command.openNav')} aria-expanded={w.openSidebar}
      onClick={() => w.setOpenSidebar(!w.openSidebar)}><Icon name="menu" /></button>
    <button className={"wb-tool wb-accent pb-btn " + (w.items.length ? "pb-btn--tint" : "pb-btn--accent")} disabled={w.busy || w.planning} aria-label={t('common.addFiles')} title={t('command.addFilesTitle')}
      onClick={() => w.pick('files')}><Icon name="plus" />
      <span className="wb-tool-full">{t('common.addFiles')}</span><span className="wb-tool-short">{t('command.addFilesShort')}</span></button>
    <button className="wb-tool pb-btn pb-btn--subtle" disabled={w.busy || w.planning} aria-label={t('common.addFolder')} title={t('command.addFolderTitle')}
      onClick={() => w.pick('folder')}><Icon name="folderadd" /><span className="wb-tool-label">{t('common.addFolder')}</span></button>
    <span className="wb-separator" />
    <Select className="wb-quick" icon="sliders" label={t('command.quickPreset')} title={t('command.quickPreset')}
      value={w.activePresetId ?? ''} disabled={w.busy || w.planning} onChange={w.applyPreset}
      options={[{ value: '', label: t('common.custom') }, ...w.presets.map(p => ({ value: p.id, label: localizePreset(p).name }))]} />
    <button className="wb-tool pb-btn pb-btn--subtle" disabled={w.busy || w.planning || !w.checked.size} aria-label={t('command.removeChecked')} title={t('command.removeCheckedTitle')}
      onClick={w.removeChecked}><Icon name="trash" size={15}/><span className="wb-tool-label">{t('command.remove')}</span></button>
    {w.items.length > 0 && <button className="wb-tool pb-btn pb-btn--subtle" disabled={w.busy || w.planning} aria-label={t('command.clearQueue')} title={t('command.clearQueueTitle')}
      onClick={w.clearQueue}><Icon name="empty" size={15}/><span className="wb-tool-label">{t('command.clearQueue')}</span></button>}
    <div className="wb-command-space" />
    <div className="wb-view pb-segment" role="group" aria-label={t('command.viewMode')}>
      <button aria-label={t('command.tableView')} title={t('command.tableView')} aria-pressed={w.view === 'table'} onClick={() => w.setView('table')}><Icon name="list" size={15} /></button>
      <button aria-label={t('command.tileView')} title={t('command.tileView')} aria-pressed={w.view === 'tiles'} onClick={() => w.setView('tiles')}><Icon name="grid" size={14} /></button>
    </div>
    <label className="wb-search">
      <Icon name="search" size={14} />
      <input id="queue-search" type="search" aria-label={t('common.search')} placeholder={t('command.searchPlaceholder')} value={w.query} onChange={e => w.setQuery(e.target.value)} />
      <kbd className="pb-kbd">Ctrl+F</kbd>
    </label>
  </section>;
}
